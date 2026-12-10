/* eslint-disable @typescript-eslint/no-explicit-any */
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { checkAvailability, getReservationById } from "@/lib/db/queries/reservations";
import { findGuestByEmailOrPhone } from "@/lib/db/queries/guests";
import { getQuote } from "@/lib/db/queries/pricing";
import { computePaymentStatusForReservation } from "@/lib/db/queries/payments";
import { userCanAccessLine } from "@/lib/whatsapp/auth";
import { logActivity } from "@/lib/audit/log";
import * as asaas from "@/lib/asaas/client";
import { calculateReservationTotals, CHANNEL_VALUES } from "@/lib/validations/reservation";
import { TASK_TYPES, PRIORITIES, TASK_TYPE_LABELS } from "@/lib/validations/task";
import { VALID_STATUS_TRANSITIONS } from "@/lib/utils/constants";
import { POST as createGuestRoute } from "@/app/api/guests/route";
import { POST as createReservationRoute } from "@/app/api/reservations/route";
import { POST as transitionRoute } from "@/app/api/reservations/[id]/transition/route";
import { POST as chargeRoute } from "@/app/api/reservations/[id]/charge/route";
import { POST as createTaskRoute } from "@/app/api/tasks/route";
import { POST as aiControlRoute } from "@/app/api/whatsapp/conversations/[id]/ai/route";
import { POST as createReengageRoute } from "@/app/api/whatsapp/reengage/campaigns/route";
import { POST as generateReengageRoute } from "@/app/api/whatsapp/reengage/campaigns/[id]/generate/route";
import { callRoute } from "../internal";
import { brl, resolveReservationId, resolveUnit, todayBR } from "../resolve";
import { defineTool, ToolError, type ToolContext } from "./types";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use AAAA-MM-DD");

const confirmar = z
  .boolean()
  .optional()
  .describe("Omitido/false: só mostra a prévia, nada é alterado. true: executa — use só depois que o usuário aprovar a prévia.");

const STATUS_PT: Record<string, string> = {
  inquiry: "consulta",
  pending: "pendente",
  confirmed: "confirmada",
  checked_in: "hospedado (check-in feito)",
  checked_out: "finalizada (check-out feito)",
  canceled: "cancelada",
  no_show: "não compareceu",
};

/** Resposta padrão da prévia: o modelo mostra ao usuário e só então repete com confirmar=true. */
function preview(resumo: string, detalhes: Record<string, unknown>) {
  return {
    previa: true,
    nada_foi_alterado: true,
    resumo,
    ...detalhes,
    proximo_passo: "Mostre esta prévia ao usuário. Se ele aprovar, chame a mesma ferramenta com os mesmos argumentos e confirmar: true.",
  };
}

function requireOperationalRole(ctx: ToolContext) {
  if (!["admin", "manager", "staff"].includes(ctx.user.role)) throw new ToolError("Seu perfil no PMS não tem permissão para esta ação.");
}

function requireManager(ctx: ToolContext) {
  if (!["admin", "manager"].includes(ctx.user.role)) throw new ToolError("Ação disponível só para administradores e gerentes.");
}

/** 2026-12-27 → 27/12/2026 (textos de prévia legíveis). */
function br(d: string): string {
  const [y, m, day] = d.split("-");
  return `${day}/${m}/${y}`;
}

function reais(v: number | null | undefined): string {
  return (v ?? 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}

function cleanPhone(p?: string | null): string | null {
  if (!p) return null;
  const digits = p.replace(/[^\d+]/g, "").replace(/(?!^)\+/g, "");
  return digits.length >= 8 ? digits : null;
}

function nightsBetween(a: string, b: string): number {
  return Math.max(0, Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000));
}

/* ───────────────────────────── criar reserva ───────────────────────────── */

const criarReserva = defineTool({
  name: "criar_reserva",
  title: "Criar reserva",
  description:
    "Cria uma reserva no PMS. Sem valores informados, o preço vem do motor de preços do PMS (diárias por regra/temporada + limpeza + hóspede extra). Para reservas que vieram do Airbnb/Booking, informe o canal e os valores reais. Verifica disponibilidade, capacidade e estadia mínima, e cadastra o hóspede se ainda não existir. Primeiro chame sem 'confirmar' para ver a prévia.",
  input: z.object({
    imovel: z.string().min(2).describe("Nome, apelido ou código do imóvel"),
    check_in: date,
    check_out: date,
    adultos: z.number().int().min(1).max(30),
    criancas: z.number().int().min(0).max(20).optional(),
    hospede_nome: z.string().min(2).max(200),
    hospede_telefone: z.string().max(30).optional().describe("Com DDI/DDD, ex.: +55 82 99999-9999"),
    hospede_email: z.string().email().optional(),
    canal: z.enum(CHANNEL_VALUES).optional().describe("Padrão: direct (reserva direta)"),
    status: z.enum(["inquiry", "pending", "confirmed"]).optional().describe("Padrão: pending"),
    valor_diarias: z.number().min(0).optional().describe("Total das diárias em reais (substitui o cálculo do PMS)"),
    taxa_limpeza: z.number().min(0).optional().describe("Em reais (substitui a do imóvel)"),
    taxa_hospede_extra: z.number().min(0).optional().describe("Total em reais (substitui o cálculo do PMS)"),
    desconto: z.number().min(0).optional().describe("Em reais"),
    taxa_plataforma: z.number().min(0).optional().describe("Comissão da OTA em reais (afeta só o líquido)"),
    codigo_canal: z.string().max(100).optional().describe("Código da reserva no Airbnb/Booking"),
    pedidos_especiais: z.string().max(2000).optional(),
    notas_internas: z.string().max(2000).optional(),
    confirmar,
  }),
  write: true,
  handler: async (a, ctx) => {
    requireOperationalRole(ctx);
    if (a.check_out <= a.check_in) throw new ToolError("check_out precisa ser depois de check_in.");
    if (a.check_in < todayBR() && (a.status ?? "pending") !== "confirmed") {
      // datas passadas são permitidas (lançamento retroativo), só avisamos na prévia
    }
    const unit = await resolveUnit(ctx.companyId, a.imovel);
    const db = createAdminClient() as any;
    const { data: prop } = await db
      .from("properties")
      .select("id, max_guests, min_nights, max_nights, base_price_cents, cleaning_fee_cents, extra_guest_fee_cents, extra_guest_after, status")
      .eq("id", unit.property_id)
      .maybeSingle();
    if (!prop) throw new ToolError("Imóvel não encontrado.");

    const criancas = a.criancas ?? 0;
    const hospedes = a.adultos + criancas;
    const nights = nightsBetween(a.check_in, a.check_out);
    const problems: string[] = [];
    if (hospedes > prop.max_guests) problems.push(`Capacidade máxima: ${prop.max_guests} hóspedes.`);
    if (prop.status !== "active") problems.push(`Imóvel está ${prop.status}.`);

    const avail = await checkAvailability({ property_id: unit.property_id, check_in_date: a.check_in, check_out_date: a.check_out });
    if (!avail.available) {
      const c = [
        ...(avail.conflicting_reservations as any[]).map((r) => `reserva ${r.booking_code} (${r.check_in_date} a ${r.check_out_date})`),
        ...(avail.conflicting_blocks as any[]).map((b) => `bloqueio ${b.start_date} a ${b.end_date}`),
      ];
      problems.push(`Datas ocupadas: ${c.join("; ")}.`);
    }

    let quote = null as Awaited<ReturnType<typeof getQuote>>;
    try {
      quote = await getQuote(ctx.companyId, unit.property_id, a.check_in, a.check_out);
    } catch {
      quote = null;
    }
    const minNights = Math.max(prop.min_nights || 1, quote?.min_nights_required ?? 0);
    if (nights < minNights) problems.push(`Estadia mínima de ${minNights} noites para este período.`);
    if (prop.max_nights > 0 && nights > prop.max_nights) problems.push(`Estadia máxima de ${prop.max_nights} noites.`);

    const base_cents = a.valor_diarias != null ? Math.round(a.valor_diarias * 100) : quote?.total_cents ?? prop.base_price_cents * nights;
    const cleaning_cents = a.taxa_limpeza != null ? Math.round(a.taxa_limpeza * 100) : prop.cleaning_fee_cents;
    const extra_cents =
      a.taxa_hospede_extra != null
        ? Math.round(a.taxa_hospede_extra * 100)
        : prop.extra_guest_after > 0 && hospedes > prop.extra_guest_after
          ? prop.extra_guest_fee_cents * (hospedes - prop.extra_guest_after) * nights
          : 0;
    const discount_cents = Math.round((a.desconto ?? 0) * 100);
    const platform_cents = Math.round((a.taxa_plataforma ?? 0) * 100);
    const totals = calculateReservationTotals({
      base_amount_cents: base_cents,
      cleaning_fee_cents: cleaning_cents,
      extra_guest_fee_cents: extra_cents,
      discount_cents,
      platform_fee_cents: platform_cents,
      tax_cents: 0,
    });
    if (totals.total_cents < 0) problems.push("Desconto maior que o total.");

    const phone = cleanPhone(a.hospede_telefone);
    const existing = await findGuestByEmailOrPhone(ctx.companyId, a.hospede_email?.toLowerCase() || null, phone);
    const status = a.status ?? "pending";

    const resumoValores = {
      noites: nights,
      diarias_brl: brl(base_cents),
      origem_diarias: a.valor_diarias != null ? "informado" : quote ? "motor de preços do PMS" : "preço base do imóvel",
      limpeza_brl: brl(cleaning_cents),
      hospede_extra_brl: brl(extra_cents),
      desconto_brl: brl(discount_cents),
      total_brl: brl(totals.total_cents),
      taxa_plataforma_brl: brl(platform_cents),
      liquido_brl: brl(totals.net_amount_cents),
    };

    if (problems.length) {
      throw new ToolError(`Não dá para criar esta reserva: ${problems.join(" ")}`);
    }

    const canal = a.canal ?? "direct";
    if (!a.confirmar) {
      return preview(
        `Criar reserva ${STATUS_PT[status]} no ${unit.nome}, ${br(a.check_in)} a ${br(a.check_out)} (${nights} noites), ${hospedes} hóspede(s), para ${a.hospede_nome}. Total ${reais(resumoValores.total_brl)}.`,
        {
          imovel: unit.nome,
          canal,
          status: STATUS_PT[status],
          hospede: existing
            ? { nome: existing.full_name, telefone: existing.phone, email: existing.email, ja_cadastrado: true }
            : { nome: a.hospede_nome, telefone: phone, email: a.hospede_email ?? null, ja_cadastrado: false },
          valores: resumoValores,
          ...(a.check_in < todayBR() ? { aviso: "Check-in em data passada (lançamento retroativo)." } : {}),
        }
      );
    }

    const guestId: string = existing
      ? existing.id
      : (
          await callRoute<any>(createGuestRoute, {
            path: "/api/guests",
            body: { full_name: a.hospede_nome, phone: phone ?? undefined, email: a.hospede_email ?? "" },
          })
        ).id;

    const created = await callRoute<any>(createReservationRoute, {
      path: "/api/reservations",
      body: {
        property_id: unit.property_id,
        guest_id: guestId,
        channel: canal,
        channel_ref: a.codigo_canal,
        check_in_date: a.check_in,
        check_out_date: a.check_out,
        num_guests: hospedes,
        num_adults: a.adultos,
        num_children: criancas,
        status,
        payment_status: "unpaid",
        base_amount: base_cents / 100,
        cleaning_fee: cleaning_cents / 100,
        extra_guest_fee: extra_cents / 100,
        discount: discount_cents / 100,
        platform_fee: platform_cents / 100,
        tax: 0,
        special_requests: a.pedidos_especiais,
        internal_notes: [a.notas_internas, `Criada via ${ctx.clientName || "conector de IA"}`].filter(Boolean).join("\n"),
      },
    });
    return {
      feito: true,
      codigo: created.booking_code,
      imovel: unit.nome,
      status: STATUS_PT[created.status] ?? created.status,
      check_in: created.check_in_date,
      check_out: created.check_out_date,
      total_brl: brl(created.total_cents),
    };
  },
});

/* ───────────────────────────── mudar status ───────────────────────────── */

const mudarStatusReserva = defineTool({
  name: "mudar_status_reserva",
  title: "Mudar status da reserva",
  description:
    "Avança o status de uma reserva seguindo o fluxo do PMS: consulta → pendente → confirmada → hospedado → finalizada, ou cancelada / não compareceu. Confirmar agenda o preparo de entrada; check-out agenda a limpeza; cancelar remove tarefas automáticas e avisa a equipe.",
  input: z.object({
    codigo: z.string().min(3).describe("Código da reserva (MIL-AAAA-NNNN)"),
    novo_status: z.enum(["pending", "confirmed", "checked_in", "checked_out", "canceled", "no_show"]),
    motivo: z.string().max(500).optional().describe("Motivo do cancelamento"),
    confirmar,
  }),
  write: true,
  destructive: true,
  handler: async (a, ctx) => {
    requireOperationalRole(ctx);
    const id = await resolveReservationId(ctx.companyId, a.codigo);
    const r = await getReservationById(id);
    const allowed = VALID_STATUS_TRANSITIONS[r.status] ?? [];
    if (!allowed.includes(a.novo_status)) {
      throw new ToolError(
        `A reserva está ${STATUS_PT[r.status]}; daqui só pode ir para: ${allowed.map((s) => STATUS_PT[s]).join(", ") || "nenhum outro status"}.`
      );
    }
    if (a.novo_status === "canceled" && !a.motivo) throw new ToolError("Informe o motivo do cancelamento.");
    if (!a.confirmar) {
      return preview(`Mudar ${r.booking_code} (${r.guest?.full_name ?? "sem hóspede"}, ${r.property?.name ?? ""}) de ${STATUS_PT[r.status]} para ${STATUS_PT[a.novo_status]}.`, {
        reserva: r.booking_code,
        de: STATUS_PT[r.status],
        para: STATUS_PT[a.novo_status],
        ...(a.novo_status === "canceled" ? { atencao: "Cancelamento não pode ser desfeito pelo PMS." } : {}),
      });
    }
    const updated = await callRoute<any>(transitionRoute, {
      path: `/api/reservations/${id}/transition`,
      params: { id },
      body: { status: a.novo_status, cancellation_reason: a.motivo },
    });
    return { feito: true, reserva: r.booking_code, status: STATUS_PT[updated.status] ?? updated.status };
  },
});

/* ───────────────────────────── bloqueios ───────────────────────────── */

const BLOCK_REASONS = ["owner_use", "maintenance", "cleaning", "seasonal", "other"] as const;

const bloquearDatas = defineTool({
  name: "bloquear_datas",
  title: "Bloquear datas",
  description:
    "Bloqueia um período de um imóvel no calendário do PMS (uso do proprietário, manutenção, limpeza…). O bloqueio vale no PMS, no site e na Mila; o Airbnb/Booking não é bloqueado automaticamente. 'fim' é o dia em que o imóvel volta a ficar livre (como um check-out).",
  input: z.object({
    imovel: z.string().min(2),
    inicio: date,
    fim: date.describe("Dia em que volta a ficar livre (exclusivo)"),
    motivo: z.enum(BLOCK_REASONS).optional().describe("owner_use, maintenance, cleaning, seasonal ou other (padrão)"),
    observacao: z.string().max(500).optional(),
    confirmar,
  }),
  write: true,
  handler: async (a, ctx) => {
    requireOperationalRole(ctx);
    if (a.fim <= a.inicio) throw new ToolError("'fim' precisa ser depois de 'inicio'.");
    const unit = await resolveUnit(ctx.companyId, a.imovel);
    const avail = await checkAvailability({ property_id: unit.property_id, check_in_date: a.inicio, check_out_date: a.fim });
    const reservas = (avail.conflicting_reservations as any[]).map((r) => `${r.booking_code} (${r.check_in_date} a ${r.check_out_date})`);
    if (reservas.length) throw new ToolError(`Há reservas nesse período: ${reservas.join("; ")}. Cancele ou ajuste antes de bloquear.`);
    const blocks = (avail.conflicting_blocks as any[]).map((b) => `${b.start_date} a ${b.end_date}`);
    if (!a.confirmar) {
      return preview(`Bloquear ${unit.nome} de ${br(a.inicio)} até ${br(a.fim)} (${nightsBetween(a.inicio, a.fim)} noites), motivo ${a.motivo ?? "other"}.`, {
        imovel: unit.nome,
        ...(blocks.length ? { aviso: `Já existem bloqueios sobrepostos: ${blocks.join("; ")}` } : {}),
      });
    }
    const db = createAdminClient() as any;
    const { data, error } = await db
      .from("blocked_dates")
      .insert({
        property_id: unit.property_id,
        start_date: a.inicio,
        end_date: a.fim,
        reason: a.motivo ?? "other",
        notes: [a.observacao, `via ${ctx.clientName || "conector de IA"}`].filter(Boolean).join(" · "),
        created_by: ctx.user.id,
      })
      .select("id")
      .single();
    if (error) throw error;
    await logActivity({
      user: ctx.user,
      action: "calendar.block",
      entityType: "property",
      entityId: unit.property_id,
      details: { label: unit.nome, de: a.inicio, ate: a.fim, motivo: a.motivo ?? "other", via: "mcp" },
    });
    return { feito: true, bloqueio_id: data.id, imovel: unit.nome, de: a.inicio, ate: a.fim };
  },
});

const removerBloqueio = defineTool({
  name: "remover_bloqueio",
  title: "Remover bloqueio manual",
  description:
    "Remove um bloqueio manual do calendário do PMS (os vindos do Airbnb/Booking voltam na próxima sincronização e não podem ser removidos aqui). Informe imóvel e datas do bloqueio, ou o id.",
  input: z.object({
    imovel: z.string().min(2),
    inicio: date.optional().describe("Data de início do bloqueio"),
    bloqueio_id: z.string().uuid().optional(),
    confirmar,
  }),
  write: true,
  destructive: true,
  handler: async (a, ctx) => {
    requireOperationalRole(ctx);
    const unit = await resolveUnit(ctx.companyId, a.imovel);
    const db = createAdminClient() as any;
    let q = db
      .from("blocked_dates")
      .select("id, start_date, end_date, reason, notes, external_source")
      .eq("property_id", unit.property_id)
      .is("external_source", null);
    if (a.bloqueio_id) q = q.eq("id", a.bloqueio_id);
    else if (a.inicio) q = q.eq("start_date", a.inicio);
    else q = q.gte("end_date", todayBR());
    const { data } = await q.order("start_date").limit(20);
    const rows = (data ?? []) as any[];
    if (rows.length === 0) throw new ToolError(`Nenhum bloqueio manual encontrado no ${unit.nome} com esses dados.`);
    if (rows.length > 1) {
      return {
        precisa_escolher: true,
        bloqueios: rows.map((b) => ({ id: b.id, de: b.start_date, ate: b.end_date, motivo: b.reason, obs: b.notes })),
      };
    }
    const b = rows[0];
    if (!a.confirmar) return preview(`Remover o bloqueio do ${unit.nome} de ${br(b.start_date)} a ${br(b.end_date)} (${b.reason}).`, { bloqueio_id: b.id });
    const { error } = await db.from("blocked_dates").delete().eq("id", b.id).eq("property_id", unit.property_id).is("external_source", null);
    if (error) throw error;
    await logActivity({
      user: ctx.user,
      action: "calendar.unblock",
      entityType: "property",
      entityId: unit.property_id,
      details: { label: unit.nome, de: b.start_date, ate: b.end_date, via: "mcp" },
    });
    return { feito: true, imovel: unit.nome, de: b.start_date, ate: b.end_date };
  },
});

/* ───────────────────────────── tarefas ───────────────────────────── */

const criarTarefa = defineTool({
  name: "criar_tarefa",
  title: "Criar tarefa de limpeza/operação",
  description: `Cria uma tarefa de housekeeping para um imóvel (${TASK_TYPES.map((t) => `${t} = ${TASK_TYPE_LABELS[t]}`).join("; ")}). O checklist padrão do tipo entra automaticamente.`,
  input: z.object({
    imovel: z.string().min(2),
    tipo: z.enum(TASK_TYPES).optional().describe("Padrão: checkout_clean"),
    data: date,
    hora: z.string().regex(/^\d{2}:\d{2}$/).optional().describe("HH:MM"),
    prioridade: z.enum(PRIORITIES).optional(),
    reserva: z.string().optional().describe("Código da reserva relacionada"),
    observacoes: z.string().max(1000).optional(),
    confirmar,
  }),
  write: true,
  handler: async (a, ctx) => {
    requireOperationalRole(ctx);
    const unit = await resolveUnit(ctx.companyId, a.imovel);
    const reservation_id = a.reserva ? await resolveReservationId(ctx.companyId, a.reserva) : undefined;
    const tipo = a.tipo ?? "checkout_clean";
    if (!a.confirmar) {
      return preview(`Criar tarefa "${TASK_TYPE_LABELS[tipo]}" no ${unit.nome} para ${br(a.data)}${a.hora ? ` às ${a.hora}` : ""}, prioridade ${a.prioridade ?? "normal"}.`, {
        imovel: unit.nome,
        reserva: a.reserva ?? null,
      });
    }
    const t = await callRoute<any>(createTaskRoute, {
      path: "/api/tasks",
      body: {
        property_id: unit.property_id,
        reservation_id,
        type: tipo,
        priority: a.prioridade ?? "normal",
        status: "pending",
        due_date: a.data,
        due_time: a.hora ?? "",
        notes: a.observacoes,
      },
    });
    return { feito: true, tarefa_id: t.id, imovel: unit.nome, tipo: TASK_TYPE_LABELS[tipo], data: a.data };
  },
});

/* ───────────────────────────── IA na conversa ───────────────────────────── */

const controlarIa = defineTool({
  name: "controlar_ia_conversa",
  title: "Pausar ou retomar a Mila numa conversa",
  description:
    "Pausa a Mila numa conversa de WhatsApp (por algumas horas ou até alguém reativar), reativa, ou cancela o follow-up automático. Use o id vindo de 'conversas'.",
  input: z.object({
    conversa_id: z.string().uuid(),
    acao: z.enum(["pausar", "retomar", "cancelar_followup"]),
    horas: z.number().int().min(1).max(168).optional().describe("Só para pausar: retoma sozinha depois de N horas. Vazio = só a equipe reativa."),
    confirmar,
  }),
  write: true,
  handler: async (a, ctx) => {
    const db = createAdminClient() as any;
    const { data: c } = await db
      .from("whatsapp_conversations")
      .select("id, company_id, line_id, contact_name, contact_phone, ai_active, ai_pause_mode")
      .eq("id", a.conversa_id)
      .maybeSingle();
    if (!c || c.company_id !== ctx.companyId) throw new ToolError("Conversa não encontrada.");
    if (!(await userCanAccessLine(ctx.user, c.line_id))) throw new ToolError("Você não tem acesso a essa linha de WhatsApp no PMS.");
    const quem = c.contact_name || c.contact_phone;
    const texto =
      a.acao === "pausar"
        ? `Pausar a Mila na conversa com ${quem}${a.horas ? ` por ${a.horas} h` : " até alguém reativar"}.`
        : a.acao === "retomar"
          ? `Reativar a Mila na conversa com ${quem}.`
          : `Cancelar o follow-up automático da conversa com ${quem}.`;
    if (!a.confirmar) return preview(texto, { estado_atual: c.ai_active ? "ativa" : c.ai_pause_mode ? `pausada (${c.ai_pause_mode})` : "desligada" });
    const body = a.acao === "pausar" ? { action: "pause", hours: a.horas ?? null } : a.acao === "retomar" ? { action: "resume" } : { action: "cancel_followup" };
    const r = await callRoute<any>(aiControlRoute, { path: `/api/whatsapp/conversations/${c.id}/ai`, params: { id: c.id }, body });
    return { feito: true, conversa: quem, ia: r.ai_active ? "ativa" : r.ai_pause_mode ? `pausada (${r.ai_pause_mode})` : "desligada", retoma_em: r.ai_resume_at ?? null };
  },
});

/* ───────────────────────────── reengajamento ───────────────────────────── */

const reengajamento = defineTool({
  name: "reengajamento_periodo",
  title: "Montar reengajamento por período",
  description:
    "Cria uma campanha de reengajamento no PMS (ex.: Réveillon/Janeiro, Carnaval, Páscoa) e gera o primeiro lote de mensagens sugeridas pela Mila. NADA é enviado: cada mensagem fica para a equipe revisar e aprovar em Reengajar no PMS. Públicos: hospedes_periodo (quem se hospedou nos meses escolhidos), hospedes_reveillon (quem passou o Réveillon), consultas (quem perguntou e não fechou).",
  input: z.object({
    nome: z.string().min(2).max(80).describe("Ex.: Réveillon 2026/27"),
    inicio: date.describe("Início do período que queremos vender"),
    fim: date.describe("Fim do período que queremos vender"),
    publicos: z.array(z.enum(["hospedes_periodo", "hospedes_reveillon", "consultas"])).min(1),
    reveillon: z.boolean().optional().describe("Inclui o bônus de Réveillon nas mensagens"),
    meses: z.array(z.number().int().min(1).max(12)).max(12).optional().describe("Meses de hospedagem/consulta que contam (ex.: [12, 1])"),
    palavras: z.string().max(300).optional().describe("Palavras-chave nas conversas, separadas por vírgula (ex.: réveillon, ano novo)"),
    excluir_dias: z.number().int().min(0).max(365).optional().describe("Pula quem conversou nos últimos N dias (padrão 45)"),
    limite: z.number().int().min(1).max(500).optional().describe("Máximo de pessoas (padrão 150)"),
    confirmar,
  }),
  write: true,
  handler: async (a, ctx) => {
    requireManager(ctx);
    if (a.fim < a.inicio) throw new ToolError("'fim' precisa ser depois de 'inicio'.");
    if (!a.confirmar) {
      return preview(`Criar a campanha "${a.nome}" (${br(a.inicio)} a ${br(a.fim)}) para ${a.publicos.join(", ")} e gerar o primeiro lote de mensagens sugeridas. Nada será enviado sem aprovação no PMS.`, {
        limite: a.limite ?? 150,
        excluir_quem_falou_nos_ultimos_dias: a.excluir_dias ?? 45,
      });
    }
    const camp = await callRoute<any>(createReengageRoute, {
      path: "/api/whatsapp/reengage/campaigns",
      body: {
        nome: a.nome,
        alvo_inicio: a.inicio,
        alvo_fim: a.fim,
        reveillon: a.reveillon ?? false,
        publicos: a.publicos,
        meses: a.meses ?? [],
        palavras: a.palavras ?? null,
        excluir_dias: a.excluir_dias ?? 45,
        limite: a.limite ?? 150,
      },
    });
    let lote: any = null;
    try {
      lote = await callRoute<any>(generateReengageRoute, { path: `/api/whatsapp/reengage/campaigns/${camp.id}/generate`, params: { id: camp.id } });
    } catch (err) {
      lote = { erro: err instanceof Error ? err.message : "Falha ao gerar o lote" };
    }
    return {
      feito: true,
      campanha: camp.nome,
      campanha_id: camp.id,
      primeiro_lote: lote,
      proximo_passo: "As mensagens estão como sugestão em Reengajar no PMS; a equipe revisa, edita e aprova antes de qualquer envio. O PMS gera os próximos lotes pela tela.",
    };
  },
});

/* ───────────────────────────── cobrança ───────────────────────────── */

const linkPagamento = defineTool({
  name: "gerar_link_pagamento",
  title: "Gerar cobrança no Asaas",
  description:
    "Gera uma cobrança no Asaas (Pix, boleto ou cartão) para o saldo em aberto de uma reserva, ou para um valor informado, e devolve o link de pagamento. A cobrança fica registrada na reserva como pendente.",
  input: z.object({
    codigo: z.string().min(3).describe("Código da reserva"),
    forma: z.enum(["PIX", "BOLETO", "CREDIT_CARD", "UNDEFINED"]).optional().describe("UNDEFINED = o hóspede escolhe. Padrão: PIX"),
    valor: z.number().positive().optional().describe("Em reais. Padrão: saldo em aberto"),
    vencimento: date.optional(),
    confirmar,
  }),
  write: true,
  openWorld: true,
  handler: async (a, ctx) => {
    requireManager(ctx);
    if (!asaas.isConfigured()) throw new ToolError("O Asaas ainda não está configurado no PMS.");
    const id = await resolveReservationId(ctx.companyId, a.codigo);
    const r = await getReservationById(id);
    const { paid_cents } = await computePaymentStatusForReservation(id);
    const aberto = Math.max(0, r.total_cents - paid_cents);
    const valor = a.valor != null ? Math.round(a.valor * 100) : aberto;
    if (valor <= 0) throw new ToolError("Não há saldo em aberto nessa reserva.");
    const ambiente = (process.env.ASAAS_BASE_URL || "").includes("sandbox") || !process.env.ASAAS_BASE_URL ? "sandbox (teste)" : "produção";
    if (!a.confirmar) {
      return preview(`Gerar cobrança ${a.forma ?? "PIX"} de ${reais(valor / 100)} para ${r.guest?.full_name ?? "o hóspede"} (reserva ${r.booking_code}).`, {
        saldo_em_aberto_brl: brl(aberto),
        ambiente_asaas: ambiente,
      });
    }
    const p = await callRoute<any>(chargeRoute, {
      path: `/api/reservations/${id}/charge`,
      params: { id },
      body: { billing_type: a.forma ?? "PIX", amount: a.valor, due_date: a.vencimento },
    });
    return {
      feito: true,
      reserva: r.booking_code,
      valor_brl: brl(p.amount_cents ?? valor),
      link: p.invoice_url ?? null,
      pix_copia_e_cola: p.pix_payload ?? null,
      vencimento: p.due_date ?? null,
    };
  },
});

export const WRITE_TOOLS = [criarReserva, mudarStatusReserva, bloquearDatas, removerBloqueio, criarTarefa, controlarIa, reengajamento, linkPagamento];
