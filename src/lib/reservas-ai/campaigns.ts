/* eslint-disable @typescript-eslint/no-explicit-any */
// ===========================================================================
// Campanhas de reengajamento com parâmetros (Réveillon, Janeiro, Carnaval, Páscoa…).
// A equipe cria a campanha no PMS (período que quer vender + públicos), e a Mila:
//   1. busca o público (função reengage_campaign_candidates no banco);
//   2. confere a agenda de todas as hospedagens no período;
//   3. escreve UMA mensagem por pessoa, que cai em "Para revisar".
// O envio é o mesmo do Reengajar: só depois de aprovado, com as regras anti-banimento.
// ===========================================================================
import { createAdminClient } from "@/lib/supabase/admin";
import { todayISO, TZ } from "./behavior";
import { SITE_URL } from "./knowledge";
import { DEFAULT_MODEL, describe, humanize, type HistMsg, isContent } from "./runtime";
import { getOpenAI } from "@/lib/ai/client";
import { PROPS } from "./reengage";
import { langFromPhone, langHint } from "./language";

/** Bônus de Réveillon aprovado pelo Marcelo (dez/2026). */
export const REVEILLON_BONUS = "quem reservar a virada ganha o café da manhã do dia seguinte à chegada (o check-in é às 15h).";

const db = () => createAdminClient();
const iso = (d: Date) => d.toISOString();

export type Campaign = {
  id: string;
  company_id: string;
  nome: string;
  alvo_inicio: string;
  alvo_fim: string;
  reveillon: boolean;
  publicos: string[];
  meses: number[];
  palavras: string | null;
  excluir_dias: number;
  limite: number;
};

/** Modelos prontos para criar uma campanha (as datas são do próximo período). */
export function campaignPresets(today = todayISO()) {
  const y = Number(today.slice(0, 4));
  const next = (mmdd: string) => (`${y}-${mmdd}` >= today ? y : y + 1);
  const ny = next("12-26"); // Réveillon deste ano (ou do próximo, se já passou)
  const jy = next("01-31") === y && today <= `${y}-01-31` ? y : y + 1;
  const fy = today <= `${y}-02-28` ? y : y + 1;
  const easter = easterDate(fy);
  const carnival = addDays(easter, -47); // terça de Carnaval
  const PAL = {
    reveillon: "r[ée]veillon|ano novo|virada|31/12|natal",
    janeiro: "janeiro|r[ée]veillon|ano novo|f[ée]rias",
    fevereiro: "fevereiro|carnaval|f[ée]rias",
    carnaval: "carnaval|fevereiro|folia",
    pascoa: "p[áa]scoa|semana santa|feriado|abril|mar[çc]o",
  };
  return [
    { id: "reveillon-janeiro", nome: `Réveillon e Janeiro ${ny + 1}`, alvo_inicio: `${ny}-12-26`, alvo_fim: `${ny + 1}-01-31`, reveillon: true, meses: [12, 1], palavras: `${PAL.reveillon}|janeiro|f[ée]rias` },
    { id: "reveillon", nome: `Réveillon ${ny}/${ny + 1}`, alvo_inicio: `${ny}-12-26`, alvo_fim: `${ny + 1}-01-03`, reveillon: true, meses: [12, 1], palavras: PAL.reveillon },
    { id: "janeiro", nome: `Janeiro ${jy}`, alvo_inicio: `${jy}-01-02`, alvo_fim: `${jy}-01-31`, reveillon: false, meses: [1, 12], palavras: PAL.janeiro },
    { id: "fevereiro", nome: `Fevereiro ${fy}`, alvo_inicio: `${fy}-02-01`, alvo_fim: `${fy}-02-28`, reveillon: false, meses: [2], palavras: PAL.fevereiro },
    { id: "carnaval", nome: `Carnaval ${fy}`, alvo_inicio: addDays(carnival, -4), alvo_fim: addDays(carnival, 1), reveillon: false, meses: [2, 3], palavras: PAL.carnaval },
    { id: "pascoa", nome: `Páscoa ${fy}`, alvo_inicio: addDays(easter, -3), alvo_fim: addDays(easter, 1), reveillon: false, meses: [3, 4], palavras: PAL.pascoa },
  ];
}

function addDays(d: string, n: number) {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher). */
function easterDate(y: number) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

const br = (d: string) => d.split("-").reverse().slice(0, 2).join("/");
const MESES = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];

/** Casa do contato (unit_hint dos contatos importados) → slug do site. */
const UNIT: Record<string, string> = {
  "kanui-201": "cobertura-mar-bella",
  "kanui-206": "cobertura-rota-206",
  "kanui-116": "duplex-kanui-116",
  "duplex-kanui-116": "duplex-kanui-116",
  "cobertura-mar-bella": "cobertura-mar-bella",
  "cobertura-rota-206": "cobertura-rota-206",
  "villa-green": "villa-green",
  "tamona-18": "tamona-18",
  "tamona-07": "tamona-07",
  "cotinguiba-08": "cotinguiba-08",
};

/** Estadia do contato ("Daniela 08/01 A 15/01 Kanui116") em texto para a Mila, sem inventar o ano. */
function stayText(label: string | null, unit: string | null) {
  const m = label?.match(/(\d{1,2})\/(\d{1,2})\s*[Aa]\s*(\d{1,2})\/(\d{1,2})/);
  const slug = unit ? UNIT[unit] : undefined;
  const casa = slug ? PROPS[slug] : null;
  if (!m) return { slug, texto: casa ? `Já se hospedou na ${casa}.` : "Já se hospedou com a gente." };
  const [, d1, m1, d2, m2] = m.map(Number);
  const virada = (m1 === 12 && m2 === 1) || /r[ée]veillon/i.test(label ?? "");
  const quando = virada ? "no Réveillon (passou a virada com a gente)" : m1 === m2 ? `em ${MESES[m1 - 1]}` : `entre ${MESES[m1 - 1]} e ${MESES[m2 - 1]}`;
  return {
    slug,
    texto: `Já se hospedou ${casa ? `na ${casa} ` : ""}${quando}, de ${String(d1).padStart(2, "0")}/${String(m1).padStart(2, "0")} a ${String(d2).padStart(2, "0")}/${String(m2).padStart(2, "0")} (o ano não está registrado: nunca diga o ano nem "ano passado").`,
  };
}

/** Janelas livres (2+ noites) de cada hospedagem no período da campanha, pela agenda do site. */
const agendaCache = new Map<string, { at: number; text: string; byHouse: Record<string, string>; escassez: string }>();
export async function campaignAgenda(c: Pick<Campaign, "alvo_inicio" | "alvo_fim" | "reveillon">) {
  const key = `${c.alvo_inicio}|${c.alvo_fim}`;
  const hit = agendaCache.get(key);
  if (hit && Date.now() - hit.at < 10 * 60_000) return hit;
  const today = todayISO();
  const from = c.alvo_inicio > today ? c.alvo_inicio : today;
  const days = Math.max(1, Math.min(120, Math.round((new Date(`${c.alvo_fim}T12:00:00Z`).getTime() - new Date(`${from}T12:00:00Z`).getTime()) / 86_400_000) + 1));
  const byHouse: Record<string, string> = {};
  await Promise.all(
    Object.keys(PROPS).map(async (slug) => {
      try {
        const r = await fetch(`${SITE_URL}/api/availability?slug=${slug}&from=${from}&days=${days}`, { cache: "no-store", signal: AbortSignal.timeout(12000) });
        const j = await r.json();
        if (!j.hasFeeds || !j.ok) {
          byHouse[slug] = "agenda não conectada (a equipe confirma)";
          return;
        }
        const busy = new Set<string>(j.busy ?? []);
        const runs: [string, string][] = [];
        let start: string | null = null;
        for (let i = 0; i <= days; i++) {
          const d = addDays(from, i);
          const free = i < days && d <= c.alvo_fim && !busy.has(d);
          if (free && !start) start = d;
          if (!free && start) {
            if ((new Date(`${d}T12:00:00Z`).getTime() - new Date(`${start}T12:00:00Z`).getTime()) / 86_400_000 >= 2) runs.push([start, d]);
            start = null;
          }
        }
        const parts = runs.slice(0, 4).map(([a, b]) => `${br(a)} a ${br(b)}`);
        let txt = parts.length ? `livre ${parts.join(", ")}${runs.length > 4 ? " e mais datas" : ""}` : "sem datas livres no período";
        if (c.reveillon) {
          const y = Number(c.alvo_inicio.slice(0, 4));
          const nye = `${y}-12-31`;
          if (nye >= from && nye <= c.alvo_fim) txt += busy.has(nye) ? "; a virada (31/12) já está ocupada" : "; a virada (31/12) ainda está livre";
        }
        byHouse[slug] = txt;
      } catch {
        byHouse[slug] = "não consegui consultar a agenda";
      }
    }),
  );
  const fechadas = Object.values(byHouse).filter((t) => t.includes("virada (31/12) já está ocupada")).length;
  const viradaLivres = Object.keys(byHouse).filter((s) => byHouse[s].includes("virada (31/12) ainda está livre"));
  const escassez = c.reveillon && fechadas > 0 ? `Fato real para usar como urgência: ${fechadas} das ${Object.keys(PROPS).length} casas já estão fechadas para a virada; livres para a virada: ${viradaLivres.map((s) => PROPS[s].replace(/ \(.*\)$/, "")).join(", ") || "nenhuma"}.` : "";
  const text = Object.keys(PROPS)
    .map((s) => `- ${PROPS[s]}: ${byHouse[s]}`)
    .join("\n");
  const out = { at: Date.now(), text, byHouse, escassez };
  agendaCache.set(key, out);
  return out;
}

const CAMPAIGN_PROMPT = `Você escreve mensagens de WhatsApp para chamar de volta hóspedes e contatos da Milagres Hospedagens (7 hospedagens por temporada em São Miguel dos Milagres e Porto de Pedras, Alagoas, na Rota Ecológica dos Milagres). A equipe revisa e aprova antes de qualquer envio.
Responda só com JSON: {"oportunidade": true|false, "motivo": "1 frase", "temperatura": "quente"|"morna"|"fria", "imoveis": ["slugs"], "idioma": "pt"|"es"|"en"|"...", "mensagem": "...", "lembrete": "..."}

Quando NÃO há oportunidade (oportunidade=false, mensagem e lembrete vazios): a conversa mostra que a pessoa já reservou para esse período, é fornecedor, prestador, proprietário, síndico, portaria ou parceiro, pediu para não receber mensagens, desistiu, reclamou de algo sério que não foi resolvido, ou a conversa não tem nada a ver com hospedagem. Hóspede antigo sem conversa registrada: há oportunidade, a não ser que o nome pareça de empresa ou anotação.

A mensagem (quando há oportunidade) tem 3 partes, em no máximo 3 frases e 330 caracteres, leve de ler no celular:
1. Comece com "Oi, <primeiro nome>!" (ou o equivalente no idioma), diga "aqui é a Mila, da Milagres Hospedagens" e faça uma lembrança curta e humana da estadia (casa e mês, nunca o ano) ou do que a pessoa perguntou.
2. UM fato forte, sem empilhar: para quem passou a virada com a gente ou perguntou do Réveillon, a virada (a casa livre "por enquanto", quantas já fecharam e, se couber, o bônus em poucas palavras); para os demais, as datas livres "por enquanto" da casa dela no período (ou de no máximo duas outras, se a dela estiver cheia). Só fatos que vierem abaixo.
3. Termine com UMA pergunta-gatilho de esforço zero, oferecendo mandar algo por ali mesmo: as fotos, o vídeo tour, as datas livres ou o link da casa (varie). Ex.: "Quer que eu te mande umas fotos e o vídeo da casa por aqui?". Não diga que alguém vai ligar ou chamar.

O lembrete (enviado 2 dias depois, só se a pessoa não responder, junto com uma foto da casa principal): 1 ou 2 frases, até 220 caracteres, leve e sem cobrança. Diga que está deixando uma foto da casa para matar a saudade (ou para conhecer) e que é só responder se quiser ver o vídeo ou as datas. Sem "última chance", sem repetir a primeira mensagem.

Regras:
- Nunca fale preço, valor, desconto, cupom, promoção ou "condição especial". Não invente urgência, eventos ou novidades. Não diga que é assistente virtual, IA ou robô.
- Idioma: siga a linha de idioma que vier. Mensagem e lembrete no mesmo idioma; em "idioma" devolva o código usado.
- Escreva como gente: sem travessão (— ou –), sem "Claro!", "Com certeza!", "Ótima notícia", "Não perca", "Lembramos com carinho". Nunca use a palavra "campanha". Siga o jeito de abrir sugerido, com suas palavras, para as mensagens não saírem todas iguais. Sem links. No máximo 1 emoji em cada.
- Fale "o Duplex 116" (masculino), "a Cobertura Mar Bella", "a Casa Tamoná 07", "a Villa Green" (sem o que vem entre parênteses). Não liste todas as casas livres.
Slugs válidos: cobertura-mar-bella, cobertura-rota-206, duplex-kanui-116, villa-green, tamona-18, tamona-07, cotinguiba-08.`;

async function llmJson(system: string, user: string, maxTokens = 900): Promise<any> {
  const body: any = {
    model: DEFAULT_MODEL,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    response_format: { type: "json_object" },
    reasoning_effort: "low",
    max_completion_tokens: maxTokens,
  };
  let res: any;
  try {
    res = await getOpenAI().chat.completions.create(body);
  } catch {
    delete body.response_format;
    res = await getOpenAI().chat.completions.create(body);
  }
  const raw: string = res.choices?.[0]?.message?.content ?? "{}";
  try {
    return JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  } catch {
    return {};
  }
}

async function transcriptOf(convId: string) {
  const { data: rows } = await (db().from("whatsapp_messages") as any)
    .select("direction, sender, text, message_type, file_name, metadata, created_at")
    .eq("conversation_id", convId)
    .order("created_at", { ascending: false })
    .limit(40);
  const hist = ((rows ?? []) as HistMsg[]).reverse().filter(isContent);
  const when = (s: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: TZ, day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(s));
  return hist
    .map((m) => `[${when(m.created_at)}] ${m.direction === "inbound" ? "Contato" : m.sender === "ai" ? "Mila" : m.sender === "system" ? "Nota" : "Equipe"}: ${describe(m).slice(0, 300)}`)
    .join("\n");
}

/** Jeitos de abrir, sorteados por pessoa: as mensagens não saem todas iguais (e parecem menos disparo). */
const ABERTURAS = [
  "Comece pela lembrança da estadia (ou da conversa) de um jeito leve, como quem passou por aquilo junto.",
  "Comece contando uma novidade simples da agenda (o que ainda está livre) e depois ligue com a estadia dela.",
  "Comece com uma pergunta curta e simpática sobre a vontade de voltar para Milagres, e depois conte o que está livre.",
  "Comece agradecendo de forma simples por ter escolhido a Milagres, sem exagero, e siga para o convite.",
  "Comece direto pelo nome e pelo motivo do contato, em tom de conversa de amigo, sem cerimônia.",
];

const FONTE: Record<string, string> = {
  hospede_reveillon: "Passou o Réveillon com a gente",
  hospede_periodo: "Já se hospedou com a gente nessa época",
  consulta: "Conversou no WhatsApp sobre esse período",
};

type Cand = { fonte: string; contact_id: string | null; conversation_id: string | null; phone: string; nome: string | null; estadia: string | null; unit_hint: string | null; last_message_at: string | null };

/** Escreve a mensagem de um contato da campanha e devolve os campos do item. */
async function writeFor(c: Campaign, cand: Cand) {
  const today = todayISO();
  const agenda = await campaignAgenda(c);
  const stay = cand.estadia || cand.unit_hint ? stayText(cand.estadia, cand.unit_hint) : null;
  const transcript = cand.conversation_id ? await transcriptOf(cand.conversation_id) : "";
  const nome = (cand.nome ?? "").replace(/\s*r[ée]veillon\s*/gi, " ").trim().split(/\s+/)[0] || null;
  const w = await llmJson(
    CAMPAIGN_PROMPT,
    [
      `Hoje: ${today}.`,
      `Campanha: ${c.nome}. Período que queremos preencher: ${br(c.alvo_inicio)} a ${br(c.alvo_fim)}${c.reveillon ? " (inclui o Réveillon)" : ""}.`,
      `Contato: ${nome ?? "sem nome"}. Público: ${FONTE[cand.fonte] ?? cand.fonte}.`,
      `Jeito de abrir: ${ABERTURAS[Math.floor(Math.random() * ABERTURAS.length)]}`,
      stay ? `Estadia registrada: ${stay.texto}` : "",
      `Agenda das hospedagens no período (consultada agora):\n${agenda.text}`,
      agenda.escassez,
      c.reveillon ? `Bônus de Réveillon (real): ${REVEILLON_BONUS}` : "",
      langHint(cand.phone),
      transcript ? `Conversa no WhatsApp (mais recente por último):\n${transcript.split("\n").slice(-25).join("\n")}` : "Sem conversa registrada no WhatsApp do PMS.",
    ]
      .filter(Boolean)
      .join("\n\n"),
  );
  const mensagem = typeof w.mensagem === "string" ? humanize(w.mensagem.trim()).slice(0, 600) : "";
  const lembrete = typeof w.lembrete === "string" ? humanize(w.lembrete.trim()).slice(0, 400) : "";
  const imoveis = Array.isArray(w.imoveis) ? w.imoveis.filter((s: unknown) => typeof s === "string" && s in PROPS).slice(0, 4) : [];
  if (stay?.slug && !imoveis.includes(stay.slug)) imoveis.unshift(stay.slug);
  const op = w.oportunidade !== false && !!mensagem;
  // Prioridade na fila: quem passou a virada > quem conversou sobre o período > hóspede do período;
  // soma se a casa da pessoa (ou alguma) ainda tem a virada livre, se há conversa e o quão quente ela está.
  const llmTemp = ["quente", "morna", "fria"].includes(w.temperatura) ? w.temperatura : "morna";
  const houseFree = stay?.slug ? /virada \(31\/12\) ainda está livre/.test(agenda.byHouse[stay.slug] ?? "") : false;
  const prioridade =
    (cand.fonte === "hospede_reveillon" ? 50 : cand.fonte === "consulta" ? 30 : 10) +
    (c.reveillon && houseFree ? 20 : 0) +
    (cand.conversation_id ? 10 : 0) +
    (llmTemp === "quente" ? 10 : llmTemp === "morna" ? 5 : 0);
  const temperatura = prioridade >= 60 ? "quente" : prioridade >= 30 ? "morna" : "fria";
  return {
    nome,
    imoveis: imoveis.slice(0, 4),
    temperatura,
    prioridade: op ? prioridade : null,
    motivo: typeof w.motivo === "string" ? w.motivo.slice(0, 300) : null,
    interesse: stay?.texto.replace(/ \(o ano não está registrado.*\)\.?$/, ".") ?? (cand.fonte === "consulta" ? "Conversou no WhatsApp sobre o período da campanha." : null),
    agenda: stay?.slug ? `${PROPS[stay.slug]}: ${agenda.byHouse[stay.slug]}` : null,
    status: op ? "sugerido" : "sem_oportunidade",
    mensagem: op ? mensagem : null,
    lembrete: op && lembrete ? lembrete : null,
    idioma: typeof w.idioma === "string" && w.idioma.length <= 6 ? w.idioma : langFromPhone(cand.phone).code,
  };
}

/** Gera o próximo lote da campanha (até 6 contatos). Nada é enviado. */
export async function generateCampaignBatch(campaignId: string, size = 6): Promise<{ done: number; remaining: number; total: number; limitReached: boolean }> {
  const { data: c } = await (db().from("reengage_campaigns") as any).select("*").eq("id", campaignId).maybeSingle();
  if (!c) throw new Error("Campanha não encontrada");
  const { count } = await (db().from("reengage_items") as any).select("id", { count: "exact", head: true }).eq("campaign_id", campaignId);
  const total = count ?? 0;
  if (total >= c.limite) return { done: 0, remaining: 0, total, limitReached: true };
  const { data: cands } = await (db() as any).rpc("reengage_campaign_candidates", { p_campaign: campaignId, p_limit: Math.min(size, c.limite - total) });
  const list = (cands ?? []) as Cand[];
  const now = iso(new Date());
  const results = await Promise.allSettled(list.map((cand) => writeFor(c, cand)));
  for (const [i, r] of results.entries()) {
    const cand = list[i];
    const fields =
      r.status === "fulfilled"
        ? r.value
        : { nome: cand.nome, status: "erro", mensagem: null, lembrete: null, motivo: null, interesse: null, agenda: null, imoveis: [], temperatura: "morna", prioridade: null, idioma: null };
    await (db().from("reengage_items") as any).insert({
      company_id: c.company_id,
      campaign_id: c.id,
      tipo: "campanha",
      fonte: cand.fonte,
      contact_id: cand.contact_id,
      contact_phone: cand.phone,
      conversation_id: cand.conversation_id,
      conv_last_at: cand.last_message_at,
      analyzed_at: now,
      updated_at: now,
      error: r.status === "rejected" ? String(r.reason).slice(0, 300) : null,
      ...fields,
    });
  }
  const { data: left } = await (db() as any).rpc("reengage_campaign_candidates", { p_campaign: campaignId, p_limit: 50 });
  const newTotal = total + list.length;
  return { done: list.length, remaining: Math.min((left ?? []).length, Math.max(0, c.limite - newTotal)), total: newTotal, limitReached: newTotal >= c.limite };
}

/** Reescreve a mensagem de um item de campanha (botão "Analisar de novo"). */
export async function regenerateCampaignItem(itemId: string) {
  const { data: it } = await (db().from("reengage_items") as any).select("*").eq("id", itemId).maybeSingle();
  if (!it?.campaign_id) return;
  const { data: c } = await (db().from("reengage_campaigns") as any).select("*").eq("id", it.campaign_id).maybeSingle();
  if (!c) return;
  let contact: any = null;
  if (it.contact_id) ({ data: contact } = await (db().from("whatsapp_contacts") as any).select("raw_label, unit_hint, first_name, display_name").eq("id", it.contact_id).maybeSingle());
  const fields = await writeFor(c, {
    fonte: it.fonte ?? "consulta",
    contact_id: it.contact_id,
    conversation_id: it.conversation_id,
    phone: it.contact_phone,
    nome: it.nome ?? contact?.first_name ?? contact?.display_name ?? null,
    estadia: contact?.raw_label ?? null,
    unit_hint: contact?.unit_hint ?? null,
    last_message_at: it.conv_last_at,
  });
  await (db().from("reengage_items") as any).update({ ...fields, error: null, analyzed_at: iso(new Date()), updated_at: iso(new Date()) }).eq("id", itemId);
}
