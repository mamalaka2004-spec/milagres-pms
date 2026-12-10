/* eslint-disable @typescript-eslint/no-explicit-any */
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { getDashboardData } from "@/lib/db/queries/dashboard";
import { getReservations, getReservationById, checkAvailability } from "@/lib/db/queries/reservations";
import { getGuests, getGuestById } from "@/lib/db/queries/guests";
import { getFinanceSummary } from "@/lib/db/queries/finance";
import { getCalendarData } from "@/lib/db/queries/calendar";
import { listTasks } from "@/lib/db/queries/tasks";
import { searchKb } from "@/lib/db/queries/guides";
import { userCanAccessLine } from "@/lib/whatsapp/auth";
import { RESERVATION_STATUS_VALUES, CHANNEL_VALUES } from "@/lib/validations/reservation";
import { addDays, brl, loadUnits, resolveReservationId, resolveUnit, todayBR, type Unit } from "../resolve";
import { defineTool, ToolError, type ToolContext } from "./types";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use AAAA-MM-DD");

function nightsBetween(a: string, b: string): number {
  return Math.max(0, Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000));
}

function overlapNights(start: string, end: string, from: string, to: string): number {
  const s = start > from ? start : from;
  const e = end < to ? end : to;
  return nightsBetween(s, e);
}

function blockKind(b: { external_source: string | null; external_summary: string | null; reason?: string | null }): string {
  const src = b.external_source;
  if (src === "airbnb" || src === "booking") {
    // iCal do Airbnb: "Reserved" = reserva; "Airbnb (Not available)" = bloqueio do anfitrião
    // ou noites vendidas em outro canal. Booking usa "CLOSED - Not available" para tudo.
    return /reserv|booked/i.test(b.external_summary || "") ? `reserva_${src}` : `indisponivel_${src}`;
  }
  return "bloqueio_manual";
}

/** property_id → nome curto (guia), para trocar o título do anúncio pelo nome que a equipe usa. */
async function unitNames(companyId: string): Promise<Map<string, string>> {
  const units = await loadUnits(companyId, { includeInactive: true });
  return new Map(units.map((u) => [u.property_id, u.nome]));
}

/* ───────────────────────────── resumo ───────────────────────────── */

const resumoHoje = defineTool({
  name: "resumo_hoje",
  title: "Resumo de hoje",
  description:
    "Visão do dia na operação: ocupação agora, check-ins e check-outs de hoje, receita do mês (reservas do PMS), saldo a receber e tarefas de limpeza do dia e atrasadas.",
  input: z.object({}),
  write: false,
  handler: async (_a, ctx) => {
    const today = todayBR();
    const [d, tasksToday, overdue] = await Promise.all([
      getDashboardData(ctx.companyId),
      listTasks(ctx.companyId, { from: today, to: today, status: "all" }),
      listTasks(ctx.companyId, { overdue_before: today }),
    ]);
    return {
      hoje: today,
      ocupacao: {
        percentual: Math.round(d.stats.occupancy_rate * 100),
        unidades_ocupadas: d.stats.occupied_units,
        unidades_ativas: d.stats.active_units,
      },
      receita_mes_brl: brl(d.stats.monthly_revenue_cents),
      saldo_a_receber_brl: brl(d.stats.pending_amount_cents),
      reservas_pendentes: d.stats.pending_count,
      checkins_hoje: d.today_checkins.map((c) => ({
        codigo: c.booking_code,
        hospede: c.guest_name,
        imovel: c.property_name,
        noites: c.nights,
        status: c.status,
        vip: c.is_vip,
      })),
      checkouts_hoje: d.today_checkouts.map((c) => ({
        codigo: c.booking_code,
        hospede: c.guest_name,
        imovel: c.property_name,
        limpeza: c.cleaning_status,
      })),
      tarefas_hoje: tasksToday.map(taskOut),
      tarefas_atrasadas: overdue.map(taskOut),
      observacao:
        "Reservas feitas direto no Airbnb/Booking entram no PMS como bloqueios de calendário; para ocupação real por imóvel use ocupacao_receita.",
    };
  },
});

/* ───────────────────────────── imóveis ───────────────────────────── */

function unitOut(u: Unit) {
  return {
    nome: u.nome,
    anuncio: u.anuncio,
    codigo: u.codigo,
    unidade: u.unit_code,
    status: u.status,
    max_hospedes: u.max_hospedes,
    quartos: u.quartos,
    banheiros: u.banheiros,
    minimo_noites: u.min_noites,
    airbnb: u.airbnb_url,
    booking: u.booking_url,
    foto: u.foto,
  };
}

const listarImoveis = defineTool({
  name: "listar_imoveis",
  title: "Listar imóveis",
  description:
    "Lista os imóveis da Milagres Hospedagens cadastrados no PMS com nome curto (ex.: Kanui 201, Villa Green, Tamoná 18), título do anúncio, código, capacidade e links do Airbnb/Booking. Use para descobrir o nome/código certo antes de outras ferramentas.",
  input: z.object({
    incluir_inativos: z.boolean().optional().describe("Inclui imóveis inativos/em manutenção (padrão: não)"),
  }),
  write: false,
  handler: async (a, ctx) => (await loadUnits(ctx.companyId, { includeInactive: !!a.incluir_inativos })).map(unitOut),
});

/* ───────────────────────────── disponibilidade ───────────────────────────── */

const disponibilidade = defineTool({
  name: "disponibilidade",
  title: "Consultar disponibilidade",
  description:
    "Verifica se um imóvel (ou todos os imóveis ativos, se 'imovel' ficar vazio) está livre num período, considerando reservas do PMS e o calendário sincronizado do Airbnb/Booking. Datas no formato AAAA-MM-DD; check-out é o dia da saída.",
  input: z.object({
    check_in: date.describe("Data de entrada (AAAA-MM-DD)"),
    check_out: date.describe("Data de saída (AAAA-MM-DD)"),
    imovel: z.string().optional().describe("Nome, apelido ou código do imóvel (ex.: 'Mar Bella', 'Villa Green', 'MIL-AB-459698'). Vazio = todos."),
    hospedes: z.number().int().min(1).max(30).optional().describe("Quantidade de hóspedes, para filtrar pela capacidade"),
  }),
  write: false,
  handler: async (a, ctx) => {
    if (a.check_out <= a.check_in) throw new ToolError("check_out precisa ser depois de check_in.");
    const units = a.imovel ? [await resolveUnit(ctx.companyId, a.imovel)] : await loadUnits(ctx.companyId);
    const noites = nightsBetween(a.check_in, a.check_out);
    const results = await Promise.all(
      units.map(async (u) => {
        const r = await checkAvailability({ property_id: u.property_id, check_in_date: a.check_in, check_out_date: a.check_out });
        const conflicts = (r.conflicting_reservations as any[]).map((x) => ({
          tipo: "reserva_pms",
          codigo: x.booking_code,
          de: x.check_in_date,
          ate: x.check_out_date,
          status: x.status,
        }));
        const blocks = (r.conflicting_blocks as any[]).map((b) => ({
          tipo: blockKind(b),
          de: b.start_date,
          ate: b.end_date,
          origem: b.external_source || "manual",
        }));
        const capacidadeOk = a.hospedes ? a.hospedes <= u.max_hospedes : true;
        return {
          imovel: u.nome,
          codigo: u.codigo,
          foto: u.foto,
          max_hospedes: u.max_hospedes,
          quartos: u.quartos,
          airbnb: u.airbnb_url,
          disponivel: r.available && capacidadeOk && u.status === "active",
          ...(capacidadeOk ? {} : { motivo: `Capacidade máxima ${u.max_hospedes} hóspedes` }),
          ...(u.status !== "active" ? { motivo: `Imóvel ${u.status}` } : {}),
          minimo_noites: u.min_noites,
          ...(noites < u.min_noites ? { aviso: `Período tem ${noites} noite(s); mínimo do imóvel é ${u.min_noites}` } : {}),
          conflitos: [...conflicts, ...blocks],
        };
      })
    );
    return {
      periodo: { check_in: a.check_in, check_out: a.check_out, noites },
      livres: results.filter((r) => r.disponivel).map((r) => r.imovel),
      imoveis: results,
    };
  },
});

/* ───────────────────────────── reservas ───────────────────────────── */

const buscarReservas = defineTool({
  name: "buscar_reservas",
  title: "Buscar reservas",
  description:
    "Busca reservas do PMS por status, canal, imóvel, período (reservas que se sobrepõem ao intervalo) ou texto (código MIL-… ou nome do hóspede). Reservas feitas direto no Airbnb/Booking só aparecem aqui se foram lançadas no PMS — o calendário das OTAs fica em 'calendario'.",
  input: z.object({
    status: z.enum(RESERVATION_STATUS_VALUES).optional(),
    canal: z.enum(CHANNEL_VALUES).optional(),
    imovel: z.string().optional().describe("Nome, apelido ou código do imóvel"),
    de: date.optional().describe("Início do intervalo (AAAA-MM-DD)"),
    ate: date.optional().describe("Fim do intervalo (AAAA-MM-DD)"),
    busca: z.string().max(80).optional().describe("Código da reserva ou nome do hóspede"),
    limite: z.number().int().min(1).max(100).optional().describe("Máximo de resultados (padrão 30)"),
  }),
  write: false,
  handler: async (a, ctx) => {
    const property_id = a.imovel ? (await resolveUnit(ctx.companyId, a.imovel)).property_id : undefined;
    const names = await unitNames(ctx.companyId);
    const list = await getReservations(ctx.companyId, {
      status: a.status,
      channel: a.canal,
      property_id,
      from_date: a.de,
      to_date: a.ate,
      search: a.busca,
    });
    const limit = a.limite ?? 30;
    return {
      total: list.length,
      reservas: list.slice(0, limit).map((r) => ({
        codigo: r.booking_code,
        hospede: r.guest?.full_name ?? null,
        imovel: (r.property && names.get(r.property.id)) || r.property?.name || null,
        canal: r.channel,
        check_in: r.check_in_date,
        check_out: r.check_out_date,
        noites: r.nights,
        hospedes: r.num_guests,
        status: r.status,
        pagamento: r.payment_status,
        total_brl: brl(r.total_cents),
      })),
    };
  },
});

const verReserva = defineTool({
  name: "ver_reserva",
  title: "Ver reserva",
  description: "Detalhes de uma reserva pelo código (ex.: MIL-2026-0001): hóspede, imóvel, datas, valores, pagamentos e observações.",
  input: z.object({ codigo: z.string().min(3).describe("Código da reserva (MIL-AAAA-NNNN) ou id") }),
  write: false,
  handler: async (a, ctx) => {
    const id = await resolveReservationId(ctx.companyId, a.codigo);
    const [r, names] = await Promise.all([getReservationById(id), unitNames(ctx.companyId)]);
    const paid = r.payments.filter((p) => p.status === "completed" || p.status === "paid").reduce((s, p) => s + p.amount_cents, 0);
    return {
      codigo: r.booking_code,
      status: r.status,
      pagamento: r.payment_status,
      canal: r.channel,
      referencia_canal: r.channel_ref,
      imovel: r.property ? { nome: names.get(r.property.id) || r.property.name, codigo: r.property.code, foto: r.property.cover_image_url ?? null } : null,
      hospede: r.guest
        ? { nome: r.guest.full_name, telefone: r.guest.phone, email: r.guest.email, vip: r.guest.is_vip, estadias: r.guest.total_stays }
        : null,
      acompanhantes: r.reservation_guests.filter((g) => !g.is_primary).map((g) => g.full_name),
      check_in: r.check_in_date,
      check_out: r.check_out_date,
      noites: r.nights,
      hospedes: { total: r.num_guests, adultos: r.num_adults, criancas: r.num_children },
      valores_brl: {
        diarias: brl(r.base_amount_cents),
        limpeza: brl(r.cleaning_fee_cents),
        hospede_extra: brl(r.extra_guest_fee_cents),
        desconto: brl(r.discount_cents),
        taxa_plataforma: brl(r.platform_fee_cents),
        total: brl(r.total_cents),
        liquido: brl(r.net_amount_cents),
        pago: brl(paid),
        em_aberto: brl(Math.max(0, r.total_cents - paid)),
      },
      pagamentos: r.payments.map((p) => ({
        valor_brl: brl(p.amount_cents),
        forma: p.billing_type || p.method,
        status: p.status,
        vencimento: p.due_date,
        pago_em: p.paid_at,
        link: p.invoice_url,
      })),
      pedidos_especiais: r.special_requests,
      notas_internas: r.internal_notes,
      motivo_cancelamento: r.cancellation_reason,
    };
  },
});

/* ───────────────────────────── hóspedes ───────────────────────────── */

const buscarHospede = defineTool({
  name: "buscar_hospede",
  title: "Buscar hóspede",
  description: "Procura hóspedes por nome, telefone ou e-mail. Com um único resultado, traz também o histórico de estadias.",
  input: z.object({
    busca: z.string().min(2).max(80).describe("Nome, telefone ou e-mail"),
    limite: z.number().int().min(1).max(50).optional(),
  }),
  write: false,
  handler: async (a, ctx) => {
    const list = await getGuests(ctx.companyId, { search: a.busca });
    const limit = a.limite ?? 15;
    const out = list.slice(0, limit).map((g) => ({
      id: g.id,
      nome: g.full_name,
      telefone: g.phone,
      email: g.email,
      cidade: [g.city, g.state, g.country].filter(Boolean).join(" / ") || null,
      idioma: g.language,
      vip: g.is_vip,
      estadias: g.total_stays,
      total_gasto_brl: brl(g.total_spent_cents),
      tags: g.tags,
      notas: g.notes,
    }));
    if (out.length === 1) {
      const g = await getGuestById(out[0].id);
      return {
        hospede: out[0],
        reservas: (g.reservations || [])
          .sort((x, y) => y.check_in_date.localeCompare(x.check_in_date))
          .map((r) => ({
            codigo: r.booking_code,
            imovel: r.property?.name ?? null,
            check_in: r.check_in_date,
            check_out: r.check_out_date,
            status: r.status,
            total_brl: brl(r.total_cents),
          })),
      };
    }
    return { total: list.length, hospedes: out };
  },
});

/* ───────────────────────────── calendário e ocupação ───────────────────────────── */

const calendario = defineTool({
  name: "calendario",
  title: "Calendário por imóvel",
  description:
    "Reservas do PMS e bloqueios do calendário (Airbnb, Booking e manuais) por imóvel num período. Padrão: hoje + 30 dias. Use para ver quem está/vai estar em cada casa e as janelas livres.",
  input: z.object({
    de: date.optional(),
    ate: date.optional(),
    imovel: z.string().optional().describe("Filtra um imóvel (nome, apelido ou código)"),
  }),
  write: false,
  handler: async (a, ctx) => {
    const from = a.de || todayBR();
    const to = a.ate || addDays(from, 30);
    if (to < from) throw new ToolError("'ate' precisa ser depois de 'de'.");
    if (nightsBetween(from, to) > 400) throw new ToolError("Período máximo de 400 dias.");
    const only = a.imovel ? await resolveUnit(ctx.companyId, a.imovel) : null;
    const [data, units] = await Promise.all([getCalendarData(ctx.companyId, from, to), loadUnits(ctx.companyId, { includeInactive: true })]);
    const byId = new Map(units.map((u) => [u.property_id, u]));
    const nameOf = new Map(units.map((u) => [u.property_id, u.nome]));
    const props = data.properties.filter((p) =>
      only ? p.id === only.property_id : byId.get(p.id)?.status === "active"
    );
    return {
      periodo: { de: from, ate: to },
      imoveis: props.map((p) => ({
        imovel: nameOf.get(p.id) || p.name,
        codigo: p.code,
        foto: byId.get(p.id)?.foto ?? null,
        ocupacoes: [
          ...data.reservations
            .filter((r) => r.property_id === p.id && !["canceled", "no_show"].includes(r.status))
            .map((r) => ({ tipo: "reserva_pms", de: r.check_in_date, ate: r.check_out_date, codigo: r.booking_code, hospede: r.guest_name, status: r.status, canal: r.channel })),
          ...data.blocks
            .filter((b) => b.property_id === p.id)
            .map((b) => ({ tipo: blockKind(b), de: b.start_date, ate: b.end_date, descricao: b.external_summary || b.reason })),
        ].sort((x, y) => x.de.localeCompare(y.de)),
      })),
    };
  },
});

const ocupacaoReceita = defineTool({
  name: "ocupacao_receita",
  title: "Ocupação e receita",
  description:
    "Ocupação por imóvel num período (noites com reserva no PMS, noites reservadas nas OTAs pelo calendário e noites indisponíveis) e receita das reservas lançadas no PMS (bruta, líquida, por canal e por imóvel). Padrão: mês atual.",
  input: z.object({
    de: date.optional().describe("Início (padrão: 1º dia do mês atual)"),
    ate: date.optional().describe("Fim, exclusivo (padrão: 1º dia do mês seguinte)"),
  }),
  write: false,
  handler: async (a, ctx) => {
    if (ctx.user.role === "staff") throw new ToolError("Ocupação e receita estão disponíveis só para administradores e gerentes.");
    const t = todayBR();
    const from = a.de || `${t.slice(0, 7)}-01`;
    const to = a.ate || (() => {
      const [y, m] = from.split("-").map(Number);
      return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    })();
    if (to <= from) throw new ToolError("'ate' precisa ser depois de 'de'.");
    const totalNights = nightsBetween(from, to);
    if (totalNights > 400) throw new ToolError("Período máximo de 400 dias.");

    const [cal, units, fin] = await Promise.all([
      getCalendarData(ctx.companyId, from, addDays(to, -1)),
      loadUnits(ctx.companyId),
      getFinanceSummary(ctx.companyId, from, addDays(to, -1)),
    ]);
    const porImovel = units.map((u) => {
      let pms = 0;
      let ota = 0;
      let bloq = 0;
      for (const r of cal.reservations) {
        if (r.property_id !== u.property_id || ["canceled", "no_show", "inquiry"].includes(r.status)) continue;
        pms += overlapNights(r.check_in_date, r.check_out_date, from, to);
      }
      for (const b of cal.blocks) {
        if (b.property_id !== u.property_id) continue;
        const n = overlapNights(b.start_date, b.end_date, from, to);
        if (blockKind(b).startsWith("reserva_")) ota += n;
        else bloq += n;
      }
      const ocupadas = Math.min(totalNights, pms + ota);
      return {
        imovel: u.nome,
        noites_periodo: totalNights,
        noites_reserva_pms: pms,
        noites_reserva_ota: ota,
        noites_indisponiveis: bloq,
        ocupacao_percentual: totalNights ? Math.round((ocupadas / totalNights) * 100) : 0,
      };
    });
    return {
      periodo: { de: from, ate: to, noites: totalNights },
      ocupacao_por_imovel: porImovel,
      receita_pms: {
        bruta_brl: brl(fin.gross_revenue_cents),
        liquida_brl: brl(fin.net_cents),
        reservas: fin.reservations_count,
        por_canal: fin.by_channel.map((c) => ({ canal: c.channel, reservas: c.count, valor_brl: brl(c.amount_cents) })),
        por_imovel: fin.by_property.map((p) => ({ imovel: p.name, reservas: p.count, valor_brl: brl(p.amount_cents) })),
      },
      observacao:
        "Receita considera só reservas lançadas no PMS. Reservas do Airbnb/Booking aparecem na ocupação pelo calendário, sem valores. 'Indisponíveis' são noites fechadas no Airbnb/Booking que não aparecem como reserva (bloqueio do anfitrião ou venda por outro canal) e bloqueios manuais — não entram no percentual.",
    };
  },
});

/* ───────────────────────────── tarefas ───────────────────────────── */

function taskOut(t: any) {
  return {
    id: t.id,
    tipo: t.type,
    status: t.status,
    prioridade: t.priority,
    imovel: t.property?.name ?? null,
    data: t.due_date,
    hora: t.due_time,
    reserva: t.reservation?.booking_code ?? null,
    hospede: t.reservation?.guest?.full_name ?? null,
    responsavel: t.assignee?.full_name ?? null,
    notas: t.notes,
  };
}

const tarefas = defineTool({
  name: "tarefas",
  title: "Tarefas de limpeza e operação",
  description: "Tarefas de housekeeping (limpeza de saída, preparo de entrada, inspeção…) de uma data ou período, mais as atrasadas. Padrão: hoje.",
  input: z.object({
    de: date.optional(),
    ate: date.optional(),
    imovel: z.string().optional(),
    incluir_concluidas: z.boolean().optional(),
  }),
  write: false,
  handler: async (a, ctx) => {
    const from = a.de || todayBR();
    const to = a.ate || from;
    const property_id = a.imovel ? (await resolveUnit(ctx.companyId, a.imovel)).property_id : undefined;
    const scope = ctx.user.role === "staff" ? { assigned_or_unassigned: ctx.user.id } : {};
    const [list, overdue] = await Promise.all([
      listTasks(ctx.companyId, { from, to, property_id, status: a.incluir_concluidas ? "all" : undefined, ...scope }),
      listTasks(ctx.companyId, { overdue_before: todayBR(), property_id, ...scope }),
    ]);
    const visible = a.incluir_concluidas ? list : list.filter((t) => t.status !== "completed" && t.status !== "skipped");
    return { periodo: { de: from, ate: to }, tarefas: visible.map(taskOut), atrasadas: overdue.map(taskOut) };
  },
});

/* ───────────────────────────── conversas (Mila) ───────────────────────────── */

async function accessibleLines(ctx: ToolContext) {
  const db = createAdminClient() as any;
  const { data } = await db.from("whatsapp_lines").select("id, label, purpose, phone").eq("company_id", ctx.companyId).eq("is_active", true);
  const lines = (data ?? []) as Array<{ id: string; label: string; purpose: string; phone: string }>;
  const allowed = await Promise.all(lines.map((l) => userCanAccessLine(ctx.user, l.id)));
  return lines.filter((_, i) => allowed[i]);
}

const conversas = defineTool({
  name: "conversas",
  title: "Conversas da Mila (site e WhatsApp)",
  description:
    "Lista conversas recentes: chat do site (Mila, com origem da visita, se virou lead, se foi para o WhatsApp) e WhatsApp de Reservas/Vendas (estado da IA: ativa, pausada, resumo). Filtre por canal e dias.",
  input: z.object({
    canal: z.enum(["todos", "site", "whatsapp_reservas", "whatsapp_vendas"]).optional().describe("Padrão: todos"),
    dias: z.number().int().min(1).max(90).optional().describe("Últimos N dias (padrão 7)"),
    so_leads: z.boolean().optional().describe("Só chats do site em que a pessoa deixou nome/telefone/e-mail"),
    busca: z.string().max(80).optional().describe("Nome ou telefone do contato"),
    limite: z.number().int().min(1).max(100).optional().describe("Máximo por canal (padrão 25)"),
  }),
  write: false,
  handler: async (a, ctx) => {
    const canal = a.canal || "todos";
    const since = new Date(Date.now() - (a.dias ?? 7) * 86_400_000).toISOString();
    const limit = a.limite ?? 25;
    const db = createAdminClient() as any;
    const term = (a.busca || "").replace(/[%,()*_:]/g, "").trim();
    const out: Record<string, unknown> = { desde: since.slice(0, 10) };

    if (canal === "todos" || canal === "site") {
      let q = db
        .from("site_chat_sessions")
        .select("id, created_at, last_at, msg_count, source, medium, campaign, referrer, device, city, country, lead_name, lead_phone, lead_email, handoff, wa_clicked, avail_checked, vendas, last_page")
        .gte("last_at", since)
        .order("last_at", { ascending: false })
        .limit(limit);
      if (a.so_leads) q = q.or("lead_name.not.is.null,lead_phone.not.is.null,lead_email.not.is.null");
      if (term) q = q.or(`lead_name.ilike.%${term}%,lead_phone.ilike.%${term}%`);
      const { data } = await q;
      out.site = ((data ?? []) as any[]).map((s) => ({
        id: s.id,
        canal: "site",
        modo: s.vendas ? "vendas" : "locacao",
        inicio: s.created_at,
        ultima: s.last_at,
        mensagens: s.msg_count,
        origem: [s.source, s.medium, s.campaign].filter(Boolean).join(" / ") || s.referrer || "direto",
        local: [s.city, s.country].filter(Boolean).join(", ") || null,
        dispositivo: s.device,
        lead: s.lead_name || s.lead_phone || s.lead_email ? { nome: s.lead_name, telefone: s.lead_phone, email: s.lead_email } : null,
        consultou_disponibilidade: s.avail_checked,
        foi_para_whatsapp: s.wa_clicked || s.handoff,
        ultima_pagina: s.last_page,
      }));
    }

    if (canal !== "site") {
      const lines = await accessibleLines(ctx);
      const wanted = lines.filter((l) =>
        canal === "todos" ? true : canal === "whatsapp_reservas" ? l.purpose === "booking" : l.purpose === "sales"
      );
      for (const l of wanted) {
        let q = db
          .from("whatsapp_conversations")
          .select("id, contact_name, contact_phone, status, ai_active, ai_pause_mode, ai_paused_reason, ai_resume_at, ai_summary, last_message_text, last_message_at, unread_count, important, reservation_id")
          .eq("line_id", l.id)
          .gte("last_message_at", since)
          .order("last_message_at", { ascending: false })
          .limit(limit);
        if (term) q = q.or(`contact_name.ilike.%${term}%,contact_phone.ilike.%${term}%`);
        const { data } = await q;
        out[l.purpose === "sales" ? "whatsapp_vendas" : "whatsapp_reservas"] = ((data ?? []) as any[]).map((c) => ({
          id: c.id,
          canal: l.purpose === "sales" ? "whatsapp_vendas" : "whatsapp_reservas",
          contato: c.contact_name,
          telefone: c.contact_phone,
          status: c.status,
          ia: c.ai_active ? "ativa" : c.ai_pause_mode ? `pausada (${c.ai_pause_mode})` : "desligada",
          ia_retoma_em: c.ai_resume_at,
          motivo_pausa: c.ai_paused_reason,
          nao_lidas: c.unread_count,
          importante: c.important,
          ultima_mensagem: (c.last_message_text || "").slice(0, 160),
          ultima_em: c.last_message_at,
          resumo: c.ai_summary,
        }));
      }
      if (canal !== "todos" && wanted.length === 0) out.aviso = "Você não tem acesso a essa linha de WhatsApp no PMS.";
    }
    return out;
  },
});

const verConversa = defineTool({
  name: "ver_conversa",
  title: "Ler conversa",
  description: "Mostra as mensagens de uma conversa (id vindo de 'conversas'), do site ou do WhatsApp, das mais antigas para as mais recentes.",
  input: z.object({
    id: z.string().uuid().describe("Id da conversa"),
    canal: z.enum(["site", "whatsapp"]),
    limite: z.number().int().min(1).max(200).optional().describe("Últimas N mensagens (padrão 60)"),
  }),
  write: false,
  handler: async (a, ctx) => {
    const db = createAdminClient() as any;
    const limit = a.limite ?? 60;
    if (a.canal === "site") {
      const { data: s } = await db.from("site_chat_sessions").select("id, lead_name, lead_phone, lead_email, source, vendas").eq("id", a.id).maybeSingle();
      if (!s) throw new ToolError("Conversa do site não encontrada.");
      const { data } = await db
        .from("site_chat_messages")
        .select("created_at, role, content, page")
        .eq("session_id", a.id)
        .order("created_at", { ascending: false })
        .limit(limit);
      return {
        conversa: { id: s.id, canal: "site", modo: s.vendas ? "vendas" : "locacao", lead: { nome: s.lead_name, telefone: s.lead_phone, email: s.lead_email }, origem: s.source },
        mensagens: ((data ?? []) as any[]).reverse().map((m) => ({ em: m.created_at, de: m.role === "user" ? "visitante" : "mila", texto: m.content })),
      };
    }
    const { data: c } = await db
      .from("whatsapp_conversations")
      .select("id, company_id, line_id, contact_name, contact_phone, ai_active, ai_pause_mode, ai_summary")
      .eq("id", a.id)
      .maybeSingle();
    if (!c || c.company_id !== ctx.companyId) throw new ToolError("Conversa não encontrada.");
    if (!(await userCanAccessLine(ctx.user, c.line_id))) throw new ToolError("Você não tem acesso a essa linha de WhatsApp no PMS.");
    const { data } = await db
      .from("whatsapp_messages")
      .select("created_at, direction, sender, text, message_type, file_name")
      .eq("conversation_id", a.id)
      .order("created_at", { ascending: false })
      .limit(limit);
    return {
      conversa: { id: c.id, canal: "whatsapp", contato: c.contact_name, telefone: c.contact_phone, ia: c.ai_active ? "ativa" : c.ai_pause_mode ? `pausada (${c.ai_pause_mode})` : "desligada", resumo: c.ai_summary },
      mensagens: ((data ?? []) as any[]).reverse().map((m) => ({
        em: m.created_at,
        de: m.direction === "inbound" ? "contato" : m.sender === "ai" ? "mila" : "equipe",
        texto: m.text ?? (m.message_type !== "text" ? `[${m.message_type}${m.file_name ? `: ${m.file_name}` : ""}]` : ""),
      })),
    };
  },
});

/* ───────────────────────────── base de conhecimento ───────────────────────────── */

const baseConhecimento = defineTool({
  name: "base_conhecimento",
  title: "Base de conhecimento",
  description:
    "Busca na base de conhecimento pública da Milagres (como chegar, praias, restaurantes, passeios, regras, FAQ). Senhas, Wi-Fi e códigos de acesso não fazem parte do conector.",
  input: z.object({
    busca: z.string().max(80).optional(),
    categoria: z
      .enum(["como_chegar", "checkin", "enxoval", "locomocao", "mercados", "acougues", "restaurantes", "cafe_da_manha", "vida_noturna", "praias", "passeios", "beleza_spa", "imperdiveis", "emergencia", "faq"])
      .optional(),
    limite: z.number().int().min(1).max(50).optional(),
  }),
  write: false,
  handler: async (a, ctx) => {
    const rows = await searchKb(ctx.companyId, { query: a.busca, category: a.categoria, includeConfirmed: false, limit: a.limite ?? 12 });
    return rows.map((r) => ({ categoria: r.category, titulo: r.title, conteudo: r.content, itens: r.data ?? undefined }));
  },
});

export const READ_TOOLS = [
  resumoHoje,
  listarImoveis,
  disponibilidade,
  buscarReservas,
  verReserva,
  buscarHospede,
  calendario,
  ocupacaoReceita,
  tarefas,
  conversas,
  verConversa,
  baseConhecimento,
];
