/* eslint-disable @typescript-eslint/no-explicit-any */
// ===========================================================================
// Ferramentas da IA de Reservas. Todas seguras para falar com leads e hóspedes:
// nenhuma devolve Wi-Fi, senha, código de acesso, endereço exato ou dados de
// terceiros. A antiga property_private_info NÃO existe aqui de propósito.
// ===========================================================================
import { createAdminClient } from "@/lib/supabase/admin";
import { getGuide, listGuides, resolveGuestByPhone, searchKb } from "@/lib/db/queries/guides";
import { pageLink, SITE_URL, siteAvailability } from "./knowledge";
import { todayISO } from "./behavior";

export const HANDOFF_REASONS = [
  "valor", "reserva", "comprovante", "acesso", "problema", "reclamacao", "excecao", "pedido", "duvida", "venda",
  "proposta", "condicoes", "visita", "rentabilidade", "documentacao", "outro",
] as const;
export type HandoffReason = (typeof HANDOFF_REASONS)[number];

export interface Profile {
  tipo?: "lead" | "diz_ter_reserva" | "hospede_confirmado" | "hospedado" | "pos_estadia" | "comprador" | "outro";
  origem?: "direto" | "indicacao" | "instagram" | "site_mila" | "airbnb" | "booking" | "google" | "outro";
  indicado_por?: string;
  nome?: string;
  email?: string;
  checkin?: string;
  checkout?: string;
  adultos?: number;
  criancas?: number;
  pet?: boolean;
  imoveis_interesse?: string[];
  aguardando_comprovante?: boolean;
  nao_contatar?: boolean;
  observacao?: string;
  site_sessao?: string;
  fotos_enviadas?: string[];
  handoff?: { motivo: HandoffReason; resumo: string; em: string };
  retomada_em?: string;
  // ── Vendas (BANT) ──
  /** uso_proprio | segunda_residencia | investimento | misto */
  objetivo?: string;
  faixa_valor?: string;
  /** a_vista | financiamento | permuta | a_definir */
  forma_pagamento?: string;
  /** Quem decide junto (cônjuge, sócio...) ou "sozinho". */
  decisor?: string;
  prazo?: string;
  conhece_regiao?: boolean;
  quer_visita?: boolean;
}

export type Persona = "reservas" | "vendas";

export interface ToolCtx {
  companyId: string;
  conversationId: string;
  contactPhone: string;
  profile: Profile;
  /** Preenchido quando a IA chama transferir_para_equipe. */
  handoff?: { motivo: HandoffReason; resumo: string };
  /** Fotos para enviar antes do texto (ferramenta enviar_fotos). */
  media?: { url: string; caption: string }[];
  dryRun?: boolean;
  persona?: Persona;
}

type Handler = (args: Record<string, any>, ctx: ToolCtx) => Promise<unknown>;

const digits = (s?: string | null) => (s ?? "").replace(/\D/g, "");

const consultarDisponibilidade: Handler = async (a) => {
  const today = todayISO();
  if (typeof a.checkin !== "string" || typeof a.checkout !== "string") return { erro: "informe checkin e checkout (YYYY-MM-DD)" };
  if (a.checkin < today) return { erro: "a data de entrada já passou; confirme as datas com a pessoa" };
  const r = await siteAvailability({
    checkin: a.checkin,
    checkout: a.checkout,
    hospedes: Number.isInteger(a.hospedes) && a.hospedes > 0 ? a.hospedes : undefined,
    imoveis: Array.isArray(a.imoveis) ? a.imoveis.map(String) : undefined,
  });
  if ("erro" in r && r.erro) return { erro: r.erro, aviso: "Diga que vai confirmar a agenda com a equipe e passe para a equipe (motivo duvida)." };
  const ok = r as Exclude<typeof r, { erro: string }>;
  return {
    checkin: ok.checkin,
    checkout: ok.checkout,
    noites: ok.noites,
    aviso: ok.aviso,
    lembrete: "A agenda é sincronizada com Airbnb e Booking e pode ter algumas horas de atraso: a reserva só vale depois de confirmada pela equipe. Não fale de preço.",
    resultado: ok.itens.map((i) => ({
      imovel: i.nome,
      situacao:
        i.status === "livre" ? "livre nessas datas" : i.status === "ocupado" ? "ocupado nessas datas" : "agenda não conectada: a equipe confirma",
      link: pageLink(i.slug),
      alternativas: i.alternativas,
    })),
  };
};

const SLUGS = ["cobertura-mar-bella", "cobertura-rota-206", "duplex-kanui-116", "villa-green", "tamona-18", "tamona-07", "cotinguiba-08"];

const enviarFotos: Handler = async (a, ctx) => {
  const slug = String(a.imovel ?? "");
  if (!SLUGS.includes(slug)) return { erro: "imóvel desconhecido; use um slug da lista" };
  const ja = ctx.profile.fotos_enviadas ?? [];
  if (ja.includes(slug)) return { aviso: "Você já mandou fotos desta hospedagem nesta conversa. Não reenvie; mande o link da página se a pessoa quiser ver mais." };
  if ((ctx.media?.length ?? 0) >= 3) return { aviso: "Já há fotos nesta resposta. Mande as outras só se a pessoa pedir." };
  const n = Math.min(3, Math.max(1, Number(a.quantidade) || 3));
  const modo = ctx.persona === "vendas" ? "&modo=vendas" : "";
  const res = await fetch(`${SITE_URL}/api/agente/fotos?slug=${slug}&n=${n}${modo}`, { signal: AbortSignal.timeout(6000) });
  if (!res.ok) return { erro: "não consegui pegar as fotos agora; mande o link da página" };
  const d = (await res.json()) as { nome: string; fotos: { url: string; alt: string }[]; video: string; pagina: string };
  ctx.media = [
    ...(ctx.media ?? []),
    ...d.fotos.map((f, i) => ({ url: f.url, caption: i === 0 ? `*${d.nome}*\n${f.alt}` : f.alt })),
  ];
  ctx.profile.fotos_enviadas = [...ja, slug];
  return {
    ok: true,
    enviadas: d.fotos.length,
    video_tour: d.video,
    pagina: d.pagina,
    aviso: "As fotos chegam antes da sua mensagem. No texto, comente em uma frase e mande o vídeo tour e a página (os links acima). Não descreva foto por foto.",
  };
};

const registrarPerfil: Handler = async (a, ctx) => {
  const allowed: (keyof Profile)[] = [
    "tipo", "origem", "indicado_por", "nome", "email", "checkin", "checkout", "adultos", "criancas", "pet",
    "imoveis_interesse", "aguardando_comprovante", "nao_contatar", "observacao",
    "objetivo", "faixa_valor", "forma_pagamento", "decisor", "prazo", "conhece_regiao", "quer_visita",
  ];
  for (const k of allowed) {
    if (a[k] === undefined || a[k] === null || a[k] === "") continue;
    const v = typeof a[k] === "string" ? String(a[k]).slice(0, 300) : a[k];
    (ctx.profile as any)[k] = v;
  }
  return { ok: true, aviso: "Perfil atualizado. Não comente isso com a pessoa." };
};

const consultarConversaSite: Handler = async (a, ctx) => {
  const db = createAdminClient();
  let session: any = null;
  const code = typeof a.codigo === "string" ? a.codigo.trim().toLowerCase().replace(/[^0-9a-f]/g, "") : "";
  if (code.length >= 6) {
    const { data } = await (db.from("site_chat_sessions") as any)
      .select("*")
      .gte("last_at", new Date(Date.now() - 60 * 86_400_000).toISOString())
      .order("last_at", { ascending: false })
      .limit(300);
    session = (data ?? []).find((s: any) => String(s.id).replace(/-/g, "").startsWith(code)) ?? null;
  }
  if (!session) {
    const last8 = digits(ctx.contactPhone).slice(-8);
    if (last8.length === 8) {
      const { data } = await (db.from("site_chat_sessions") as any)
        .select("*")
        .ilike("lead_phone", `%${last8}`)
        .order("last_at", { ascending: false })
        .limit(1);
      session = data?.[0] ?? null;
    }
  }
  if (!session) return { encontrada: false, aviso: "Não achei a conversa do site. Siga normalmente, sem dizer que procurou." };
  const { data: msgs } = await (db.from("site_chat_messages") as any)
    .select("role, content, created_at")
    .eq("session_id", session.id)
    .order("id", { ascending: true })
    .limit(60);
  ctx.profile.site_sessao = session.id;
  if (!ctx.profile.origem) ctx.profile.origem = "site_mila";
  return {
    encontrada: true,
    quando: session.created_at,
    veio_de: [session.source, session.medium].filter(Boolean).join(" / ") || "site",
    nome: session.lead_name,
    email: session.lead_email,
    conversa: (msgs ?? []).slice(-30).map((m: any) => `${m.role === "user" ? "Visitante" : m.role === "assistant" ? "Mila (site)" : "Clique"}: ${String(m.content).slice(0, 400)}`),
    aviso: "Use isso para não repetir perguntas. Não cite detalhes técnicos de como você achou a conversa.",
  };
};

const minhaReserva: Handler = async (_a, ctx) => {
  const guest = await resolveGuestByPhone(ctx.companyId, ctx.contactPhone);
  if (!guest) return { encontrada: false, aviso: "Nenhuma reserva neste número no sistema. Se a pessoa diz que reservou, peça o print ou PDF da reserva e registre tipo diz_ter_reserva com aguardando_comprovante = true." };
  if (guest === "ambiguous") return { encontrada: false, aviso: "Não foi possível identificar com segurança. Peça o print ou PDF da reserva." };
  const db = createAdminClient();
  const { data } = await (db.from("reservations") as any)
    .select("booking_code, check_in_date, check_out_date, status, num_guests, property:properties(name, check_in_time, check_out_time)")
    .eq("company_id", ctx.companyId)
    .eq("guest_id", guest.id)
    .is("deleted_at", null)
    .gte("check_out_date", new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10))
    .order("check_in_date", { ascending: true })
    .limit(5);
  const rows = (data ?? []) as any[];
  if (!rows.length) return { encontrada: false, hospede: guest.full_name, aviso: "Sem reservas atuais ou futuras. Se a pessoa diz que reservou, peça o print ou PDF e registre tipo diz_ter_reserva com aguardando_comprovante = true." };
  const today = todayISO();
  return {
    encontrada: true,
    hospede: guest.full_name,
    reservas: rows.map((r) => ({
      codigo: r.booking_code,
      imovel: r.property?.name,
      entrada: r.check_in_date,
      saida: r.check_out_date,
      situacao:
        r.status === "checked_in" || (r.status === "confirmed" && r.check_in_date <= today && r.check_out_date >= today)
          ? "hospedado agora"
          : r.status === "confirmed"
            ? "confirmada"
            : r.status === "checked_out" || r.check_out_date < today
              ? "estadia encerrada"
              : r.status === "cancelled"
                ? "cancelada"
                : "aguardando confirmação da equipe",
      check_in_horario: r.property?.check_in_time,
      check_out_horario: r.property?.check_out_time,
    })),
    lembrete: "Nunca informe Wi-Fi, senhas, códigos, portaria ou endereço exato: a equipe envia diretamente.",
  };
};

const guiaDaHospedagem: Handler = async (a, ctx) => {
  if (!a.unidade) {
    const all = await listGuides(ctx.companyId);
    return all.map((g: any) => ({ unidade: g.unit_code, nome: g.name }));
  }
  const g: any = await getGuide(ctx.companyId, { unit_code: String(a.unidade), name: String(a.unidade) });
  if (!g) return { erro: "unidade não encontrada" };
  // Só campos públicos. Sem política de cancelamento (a equipe informa) e sem nada de acesso.
  return {
    nome: g.name,
    condominio: g.condo,
    capacidade: g.max_guests,
    suites: g.suites,
    camas: g.beds,
    banheiros: g.bathrooms,
    descricao: g.short_description || g.description,
    comodidades: g.amenities ?? [],
    regras_da_casa: g.house_rules ?? [],
    check_in: g.check_in_time,
    check_out: g.check_out_time,
  };
};

const baseDaRegiao: Handler = async (a, ctx) => {
  const rows = await searchKb(ctx.companyId, {
    query: typeof a.busca === "string" ? a.busca : undefined,
    category: typeof a.categoria === "string" ? a.categoria : undefined,
    includeConfirmed: false,
    limit: 8,
  });
  return rows
    .filter((r: any) => !/wi-?fi|senha|c[oó]digo|portaria/i.test(`${r.title} ${r.content}`))
    .map((r: any) => ({ titulo: r.title, conteudo: r.content, itens: r.data ?? undefined }));
};

const transferirParaEquipe: Handler = async (a, ctx) => {
  const motivo = (HANDOFF_REASONS as readonly string[]).includes(a.motivo) ? (a.motivo as HandoffReason) : "outro";
  ctx.handoff = { motivo, resumo: String(a.resumo ?? "").slice(0, 600) };
  return { ok: true, aviso: "Equipe avisada. Termine sua resposta dizendo, em uma frase, o que a equipe vai fazer. Não diga que é automático." };
};

const HANDLERS: Record<string, Handler> = {
  consultar_disponibilidade: consultarDisponibilidade,
  registrar_perfil: registrarPerfil,
  enviar_fotos: enviarFotos,
  consultar_conversa_site: consultarConversaSite,
  minha_reserva: minhaReserva,
  guia_da_hospedagem: guiaDaHospedagem,
  base_da_regiao: baseDaRegiao,
  transferir_para_equipe: transferirParaEquipe,
};

export async function runTool(name: string, rawArgs: string, ctx: ToolCtx): Promise<unknown> {
  const h = HANDLERS[name];
  if (!h || !toolAllowed(name, ctx.persona)) return { erro: "ferramenta desconhecida" };
  let args: Record<string, any> = {};
  try {
    args = JSON.parse(rawArgs || "{}");
  } catch {
    return { erro: "argumentos inválidos" };
  }
  try {
    return await h(args, ctx);
  } catch (e) {
    console.error(`[reservas-ai] ferramenta ${name} falhou:`, e);
    return { erro: "falha ao consultar agora; diga que a equipe confirma" };
  }
}

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []) => ({
  type: "function" as const,
  function: { name, description, parameters: { type: "object", properties, required, additionalProperties: false } },
});

export const TOOL_DEFS = [
  fn(
    "consultar_disponibilidade",
    "Consulta a agenda real (Airbnb e Booking sincronizados) e diz se as hospedagens estão livres nas datas, com o link da página de cada uma e datas alternativas. Use sempre que a pessoa disser datas.",
    {
      checkin: { type: "string", description: "Entrada, YYYY-MM-DD" },
      checkout: { type: "string", description: "Saída, YYYY-MM-DD" },
      hospedes: { type: "integer", description: "Total de hóspedes, se a pessoa disse" },
      imoveis: { type: "array", items: { type: "string" }, description: "Slugs (cobertura-mar-bella, cobertura-rota-206, duplex-kanui-116, villa-green, tamona-18, tamona-07, cotinguiba-08). Vazio = todas que comportam o grupo." },
    },
    ["checkin", "checkout"]
  ),
  fn(
    "enviar_fotos",
    "Envia 2 ou 3 fotos de uma hospedagem dentro da conversa, antes da sua mensagem, e devolve o link do vídeo tour e da página. Use quando a pessoa mostrar interesse numa hospedagem específica ou pedir fotos; uma vez por hospedagem.",
    {
      imovel: { type: "string", enum: ["cobertura-mar-bella", "cobertura-rota-206", "duplex-kanui-116", "villa-green", "tamona-18", "tamona-07", "cotinguiba-08"] },
      quantidade: { type: "integer", description: "1 a 3 fotos (padrão 3)" },
    },
    ["imovel"]
  ),
  fn(
    "registrar_perfil",
    "Guarda o que você descobriu sobre a pessoa (quem é, de onde veio, nome, datas, grupo, interesse). Registre só o que a pessoa disse ou as ferramentas mostraram.",
    {
      tipo: { type: "string", enum: ["lead", "diz_ter_reserva", "hospede_confirmado", "hospedado", "pos_estadia", "outro"] },
      origem: { type: "string", enum: ["direto", "indicacao", "instagram", "site_mila", "airbnb", "booking", "google", "outro"] },
      indicado_por: { type: "string" },
      nome: { type: "string" },
      email: { type: "string" },
      checkin: { type: "string", description: "YYYY-MM-DD" },
      checkout: { type: "string", description: "YYYY-MM-DD" },
      adultos: { type: "integer" },
      criancas: { type: "integer" },
      pet: { type: "boolean" },
      imoveis_interesse: { type: "array", items: { type: "string" } },
      aguardando_comprovante: { type: "boolean", description: "true quando você pediu o print ou PDF da reserva" },
      nao_contatar: { type: "boolean", description: "true se a pessoa pediu para não receber mensagens" },
      observacao: { type: "string" },
    }
  ),
  fn(
    "consultar_conversa_site",
    "Lê a conversa que a pessoa teve com a Mila no site (pelo código da conversa citado na mensagem ou pelo telefone). Use quando a pessoa disser que veio do site ou falar da Mila.",
    { codigo: { type: "string", description: "Código da conversa, se aparecer na mensagem" } }
  ),
  fn(
    "minha_reserva",
    "Busca as reservas do próprio número que está conversando (situação, imóvel, datas, horários). Use quando a pessoa disser que já reservou ou que está hospedada. Não traz dados de acesso.",
    {}
  ),
  fn(
    "guia_da_hospedagem",
    "Informações públicas de uma hospedagem cadastrada no sistema (comodidades, regras da casa, horários). Sem dados de acesso. Sem parâmetro, lista as unidades.",
    { unidade: { type: "string", description: "Código ou nome da unidade" } }
  ),
  fn(
    "base_da_regiao",
    "Busca na base da região do sistema (praias, mercados, restaurantes, passeios, como chegar, emergência).",
    { busca: { type: "string" }, categoria: { type: "string" } }
  ),
  fn(
    "transferir_para_equipe",
    "Passa a conversa para a equipe de pessoas e pausa a IA. Use para valor, fechar ou alterar reserva, comprovante recebido, dados de acesso, problema, reclamação, exceção, pedido para falar com alguém ou dúvida que a base não responde.",
    {
      motivo: { type: "string", enum: [...HANDOFF_REASONS] },
      resumo: { type: "string", description: "Resumo para a equipe: quem é, o que quer, datas, pessoas, imóveis." },
    },
    ["motivo", "resumo"]
  ),
];

const SALE_SLUGS = ["tamona-07", "tamona-18", "cotinguiba-08", "duplex-kanui-116", "villa-green", "cobertura-mar-bella", "cobertura-rota-206"];

/** Ferramentas da Mila de Vendas (linha de Vendas): sem agenda, reserva nem guia de hóspede. */
export const TOOL_DEFS_VENDAS = [
  fn(
    "enviar_fotos",
    "Envia 2 ou 3 fotos de um imóvel à venda dentro da conversa, antes da sua mensagem, e devolve o link do vídeo tour e da página de vendas. Use quando a pessoa mostrar interesse num imóvel específico ou pedir fotos; uma vez por imóvel.",
    {
      imovel: { type: "string", enum: SALE_SLUGS },
      quantidade: { type: "integer", description: "1 a 3 fotos (padrão 3)" },
    },
    ["imovel"]
  ),
  fn(
    "registrar_perfil",
    "Guarda o que você descobriu sobre o comprador (BANT: objetivo, faixa de valor, forma de pagamento, quem decide, prazo) e o interesse. Registre só o que a pessoa disse ou as ferramentas mostraram. Não comente com a pessoa.",
    {
      tipo: { type: "string", enum: ["comprador", "lead", "outro"], description: "comprador = quer comprar/investir" },
      origem: { type: "string", enum: ["direto", "indicacao", "instagram", "site_mila", "google", "outro"] },
      indicado_por: { type: "string" },
      nome: { type: "string" },
      email: { type: "string" },
      objetivo: { type: "string", enum: ["uso_proprio", "segunda_residencia", "investimento", "misto"] },
      faixa_valor: { type: "string", description: "Como a pessoa disse, ex.: até R$ 1,5 milhão" },
      forma_pagamento: { type: "string", enum: ["a_vista", "financiamento", "permuta", "a_definir"] },
      decisor: { type: "string", description: "sozinho, ou com quem decide junto (cônjuge, sócio, família)" },
      prazo: { type: "string", description: "Quando pretende comprar, como a pessoa disse" },
      conhece_regiao: { type: "boolean" },
      quer_visita: { type: "boolean" },
      imoveis_interesse: { type: "array", items: { type: "string" } },
      nao_contatar: { type: "boolean", description: "true se a pessoa pediu para não receber mensagens" },
      observacao: { type: "string" },
    }
  ),
  fn(
    "consultar_conversa_site",
    "Lê a conversa que a pessoa teve com a Mila no site (pelo código da conversa citado na mensagem ou pelo telefone). Use quando a pessoa disser que veio do site, falar da Mila ou a mensagem trouxer \"Código da conversa\".",
    { codigo: { type: "string", description: "Código da conversa, se aparecer na mensagem" } }
  ),
  fn(
    "transferir_para_equipe",
    "Passa a conversa para o time comercial e pausa a IA. Use quando a pessoa quiser avançar: proposta, condições de pagamento, visita, histórico de ocupação/rentabilidade, documentação, falar com alguém, ou dúvida que a base não responde.",
    {
      motivo: { type: "string", enum: ["venda", "proposta", "condicoes", "visita", "rentabilidade", "documentacao", "pedido", "duvida", "outro"] },
      resumo: {
        type: "string",
        description: "Resumo para o time: nome, objetivo, faixa de valor e forma de pagamento, quem decide, prazo, imóveis de interesse e o que a pessoa pediu.",
      },
    },
    ["motivo", "resumo"]
  ),
];

export const toolDefsFor = (persona?: Persona) => (persona === "vendas" ? TOOL_DEFS_VENDAS : TOOL_DEFS);
const VENDAS_TOOLS = new Set(["enviar_fotos", "registrar_perfil", "consultar_conversa_site", "transferir_para_equipe"]);
export const toolAllowed = (name: string, persona?: Persona) => persona !== "vendas" || VENDAS_TOOLS.has(name);
