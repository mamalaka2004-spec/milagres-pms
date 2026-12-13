/* eslint-disable @typescript-eslint/no-explicit-any */
// ===========================================================================
// Runtime da IA de Reservas: monta o contexto (perfil, resumo, histórico, base
// do site), chama o modelo com as ferramentas seguras e devolve o texto a enviar.
// Não envia nada nem pausa nada: quem faz isso é o worker (ai-tick) ou o teste.
// ===========================================================================
import { toFile } from "openai";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { getOpenAI } from "@/lib/ai/client";
import { createAdminClient } from "@/lib/supabase/admin";
import { isLegacyPlaceholder } from "@/lib/whatsapp/decode";
import { siteKnowledge, siteSalesKnowledge } from "./knowledge";
import { withSiteCode } from "./bridge";
import { nowLabel, todayISO, type Behavior } from "./behavior";
import { FOLLOWUP_INSTRUCTIONS, RESERVAS_PROMPT } from "./prompt";
import { VENDAS_FOLLOWUP, VENDAS_PROMPT } from "./prompt-vendas";
import { runTool, toolDefsFor, type HandoffReason, type Persona, type Profile, type ToolCtx } from "./tools";

/** "Bom dia" / "Boa tarde" / "Boa noite" pelo horário de Alagoas. */
function greeting(now = new Date()) {
  const h = Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/Maceio", hour: "2-digit", hour12: false }).format(now)) % 24;
  return h >= 5 && h < 12 ? "Bom dia" : h >= 12 && h < 18 ? "Boa tarde" : "Boa noite";
}

export const DEFAULT_MODEL = process.env.RESERVAS_AI_MODEL || "gpt-5.6-luna";
const isReasoning = (m: string) => /^(gpt-5|gpt-6|o\d)/.test(m);

export interface HistMsg {
  id?: string;
  direction: "inbound" | "outbound";
  sender: "guest" | "agent" | "ai" | "system";
  text: string | null;
  message_type: string;
  file_name?: string | null;
  media_url?: string | null;
  media_mime_type?: string | null;
  metadata?: any;
  created_at: string;
}

export interface AgentLike {
  system_prompt?: string | null;
  /** reservas (padrão) | vendas: define prompt padrão, base e ferramentas. */
  persona?: string | null;
  model?: string | null;
  max_tokens?: number | null;
}

export interface RunInput {
  companyId: string;
  conversationId: string;
  contactPhone: string;
  contactName?: string | null;
  agent: AgentLike;
  behavior: Behavior;
  history: HistMsg[]; // mais antigas primeiro
  profile: Profile;
  summary?: string | null;
  resumed?: boolean;
  mode: "reply" | "followup";
  followupNumber?: number;
  dryRun?: boolean;
  /** Código da conversa para os links do site (ponte WhatsApp ⇄ site). */
  siteCode?: string | null;
  /** O que a pessoa fez no site depois de abrir um link da Mila. */
  siteActivity?: string | null;
}

export interface RunOutput {
  text: string; // vazio = não enviar
  /** Fotos para enviar antes do texto (ferramenta enviar_fotos). */
  media?: { url: string; caption: string }[];
  skipped?: string;
  handoff?: { motivo: HandoffReason; resumo: string };
  profile: Profile;
  tools: { name: string; args: string; result: unknown }[];
  model: string;
  tokens: number;
}

/**
 * false = não é conteúdo da conversa: placeholder antigo do n8n (reação/tipo
 * desconhecido), tipo não suportado ou mensagem apagada. Fica fora do contexto da IA.
 */
export function isContent(m: Pick<HistMsg, "text" | "metadata">): boolean {
  return !(isLegacyPlaceholder(m.text) || m.metadata?.unsupported || m.metadata?.deleted);
}

/** Descreve a mensagem para o modelo (texto, mídia, transcrição de áudio). */
export function describe(m: HistMsg): string {
  const t = (m.text ?? "").trim();
  switch (m.message_type) {
    case "image":
      if (m.metadata?.kind === "sticker") return "[enviou uma figurinha]";
      return `[enviou uma imagem${t ? ` com a legenda: "${t}"` : ""}]`;
    case "document":
      return `[enviou um documento${m.file_name ? ` (${m.file_name})` : ""}${t ? `: "${t}"` : ""}]`;
    case "audio": {
      const tr = m.metadata?.transcript;
      return tr ? `[áudio transcrito] ${tr}` : "[enviou um áudio que não consegui ouvir]";
    }
    case "video":
      return `[enviou um vídeo${t ? `: "${t}"` : ""}]`;
    default:
      return t || `[${m.message_type}]`;
  }
}

function toChat(history: HistMsg[]): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [];
  for (const m of history) {
    if (m.message_type === "status") continue;
    // Placeholders antigos do n8n (reação/tipo desconhecido) e mensagens apagadas não
    // são conteúdo: se entrarem no contexto, a IA responde "não consegui visualizar".
    if (!isContent(m)) continue;
    if (m.direction === "inbound") {
      out.push({ role: "user", content: describe(m) });
    } else if (m.sender === "ai") {
      out.push({ role: "assistant", content: describe(m) });
    } else if (m.sender === "system") {
      out.push({ role: "system", content: `[Nota interna] ${describe(m)}` });
    } else if (m.metadata?.campaign_id) {
      out.push({ role: "system", content: `[Mensagem de campanha enviada ao contato] ${describe(m)}` });
    } else {
      out.push({ role: "system", content: `[A equipe (uma pessoa) escreveu ao contato] ${describe(m)}` });
    }
  }
  return out;
}

/** WhatsApp usa *negrito* com um asterisco; tira títulos markdown. */
/**
 * Tira marcas de texto de IA que a pessoa percebe: travessão (—/–) vira vírgula ou ponto,
 * reticências de um caractere viram três pontos e aspas curvas viram retas.
 */
export function humanize(text: string): string {
  return text
    .replace(/[ \t]*[—–][ \t]*(?=\n|$)/g, ".")
    .replace(/^[ \t]*[—–][ \t]*/gm, "- ")
    .replace(/[ \t]*[—–][ \t]*/g, ", ")
    .replace(/,\s*([.,;:!?])/g, "$1")
    .replace(/…/g, "...")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

export function toWhatsApp(text: string): string {
  return humanize(text)
    .replace(/\*\*(.+?)\*\*/g, "*$1*")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1: $2")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Até 3 balões: separa por parágrafo, juntando o excedente no último. */
export function balloons(text: string): string[] {
  const parts = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  if (parts.length <= 3) return parts;
  return [parts[0], parts[1], parts.slice(2).join("\n\n")];
}

async function complete(model: string, messages: ChatCompletionMessageParam[], withTools: boolean, maxTokens?: number | null, persona?: Persona) {
  const openai = getOpenAI();
  const body: any = { model, messages };
  if (isReasoning(model)) {
    // Na Chat Completions, o gpt-5.6-luna só aceita ferramentas com reasoning_effort "none".
    body.reasoning_effort = withTools || messages.some((m) => m.role === "tool") ? "none" : "low";
    body.max_completion_tokens = maxTokens ?? 2000;
  } else {
    body.temperature = 0.4;
    body.max_tokens = maxTokens ?? 600;
  }
  if (withTools) {
    body.tools = toolDefsFor(persona);
    body.tool_choice = "auto";
  }
  return openai.chat.completions.create(body);
}

export async function runAgent(input: RunInput): Promise<RunOutput> {
  const model = input.agent.model && input.agent.model !== "gpt-4o" ? input.agent.model : DEFAULT_MODEL;
  const kind: Persona = input.agent.persona === "vendas" ? "vendas" : "reservas";
  const vendas = kind === "vendas";
  const base = vendas ? await siteSalesKnowledge() : await siteKnowledge();
  const persona = input.agent.system_prompt?.trim() || (vendas ? VENDAS_PROMPT : RESERVAS_PROMPT);
  const ctxLines = [
    `Cumprimento certo agora, se for cumprimentar: "${greeting()}" (mesmo que a pessoa tenha usado outro).`,
    `Agora: ${nowLabel()} (horário de Alagoas). Hoje é ${todayISO()} (ano-mês-dia). Datas sem ano são SEMPRE a próxima ocorrência a partir de hoje, mesmo que a conversa tenha falado de outro ano antes (ex.: em dezembro, "29/12 a 02/01" é o Réveillon deste ano). Na dúvida, confirme o ano com a pessoa.`,
    input.contactName ? `Nome no WhatsApp: ${input.contactName} (confirme o nome se não tiver certeza).` : "Nome ainda não informado.",
    `Perfil já registrado: ${JSON.stringify(input.profile ?? {})}`,
  ];
  if (input.resumed)
    ctxLines.push(
      "Você está VOLTANDO ao atendimento depois de uma pausa em que a equipe conversou com a pessoa. Leia o histórico, não repita nem contradiga o que a equipe disse e não reabra assuntos já resolvidos."
    );
  if (input.summary) ctxLines.push(`Resumo das mensagens mais antigas desta conversa: ${input.summary}`);
  if (input.siteActivity)
    ctxLines.push(
      `Depois de abrir um link que você mandou, a pessoa esteve no site e conversou com a Mila de lá (você mesma, no site). Use isso para continuar sem repetir perguntas; pode dizer com naturalidade que viu a conversa do site, mas nunca fale de cliques, rastreamento ou códigos.\n${input.siteActivity}`
    );

  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: persona },
    { role: "system", content: `--- Contexto ---\n${ctxLines.join("\n")}` },
    {
      role: "system",
      content: base
        ? vendas
          ? `--- Base de conhecimento (imóveis à venda, site oficial; é a sua única fonte sobre os imóveis, valores e a região) ---\n${base}`
          : `--- Base de conhecimento (site oficial; é a sua única fonte sobre as hospedagens e a região) ---\n${base}`
        : vendas
          ? "--- Base de conhecimento indisponível agora --- Não informe valores nem detalhes dos imóveis: diga que o time comercial confirma e passe para o time (motivo duvida)."
          : "--- Base de conhecimento indisponível agora --- Não responda sobre hospedagens ou região: diga que a equipe confirma e passe para a equipe (motivo duvida).",
    },
    ...toChat(input.history),
  ];
  if (input.mode === "followup")
    messages.push({ role: "system", content: (vendas ? VENDAS_FOLLOWUP : FOLLOWUP_INSTRUCTIONS)(input.followupNumber ?? 1) });

  const ctx: ToolCtx = {
    companyId: input.companyId,
    conversationId: input.conversationId,
    contactPhone: input.contactPhone,
    profile: { ...(input.profile ?? {}) },
    dryRun: input.dryRun,
    persona: kind,
  };
  const used: RunOutput["tools"] = [];
  let tokens = 0;
  let text = "";
  const withTools = input.mode === "reply";

  for (let loop = 0; loop < 4; loop++) {
    const res: any = await complete(model, messages, withTools && loop < 3, input.agent.max_tokens, kind);
    tokens += res.usage?.total_tokens ?? 0;
    const msg = res.choices?.[0]?.message;
    const calls = (msg?.tool_calls ?? []).filter((c: any) => c.type === "function");
    if (calls.length) {
      messages.push({ role: "assistant", content: msg.content ?? "", tool_calls: calls } as any);
      for (const c of calls) {
        const result = await runTool(c.function.name, c.function.arguments, ctx);
        used.push({ name: c.function.name, args: c.function.arguments, result });
        let s = JSON.stringify(result);
        if (s.length > 8000) s = `${s.slice(0, 8000)}…`;
        messages.push({ role: "tool", tool_call_id: c.id, content: s } as any);
      }
      continue;
    }
    text = (msg?.content ?? "").trim();
    break;
  }

  if (input.mode === "followup" && /^pular\.?$/i.test(text)) {
    return { text: "", skipped: "a IA decidiu não mandar follow-up", profile: ctx.profile, tools: used, model, tokens };
  }

  // Pediu o print/PDF a quem diz ter reserva (sem reserva no sistema): marca o perfil mesmo se a IA esquecer.
  const askedProof = /\b(print|pdf|comprovante|confirma[cç][aã]o d[aoe])/i.test(text);
  const noReservation = used.some((u) => u.name === "minha_reserva" && (u.result as { encontrada?: boolean })?.encontrada === false);
  if (!vendas && askedProof && (noReservation || ctx.profile.tipo === "diz_ter_reserva")) {
    ctx.profile.aguardando_comprovante = true;
    if (!ctx.profile.tipo || ctx.profile.tipo === "outro" || ctx.profile.tipo === "lead") ctx.profile.tipo = "diz_ter_reserva";
  }

  // Rede de segurança: pediu comprovante e chegou imagem/documento, mas a IA não passou para a equipe.
  const last = input.history[input.history.length - 1];
  if (!vendas && !ctx.handoff && (ctx.profile.aguardando_comprovante || ctx.profile.tipo === "diz_ter_reserva") && last?.direction === "inbound" && ["image", "document"].includes(last.message_type)) {
    ctx.handoff = { motivo: "comprovante", resumo: "A pessoa enviou o comprovante/print da reserva para conferência." };
  }

  // Rede de segurança: a resposta promete que a equipe vai agir, mas a IA não chamou a ferramenta.
  // Sem isso a conversa não pausaria e a equipe não seria avisada.
  if (!ctx.handoff && input.mode === "reply" && /\b((a|nossa) equipe|(o|nosso) time( comercial)?)\b[^.!?\n]{0,60}\b(passa|passar|vai|confirma|responde|envia|manda|agenda|d[aá] sequ[eê]ncia|te chama|retorna|entra em contato)/i.test(text)) {
    const motivo: HandoffReason = vendas
      ? /visita/i.test(text) ? "visita" : /ocupa[cç][aã]o|hist[oó]rico|rentab/i.test(text) ? "rentabilidade" : /proposta|condi[cç]/i.test(text) ? "proposta" : "venda"
      : /valor|pre[cç]o|di[aá]ria|pacote/i.test(text) ? "valor" : /reserva/i.test(text) ? "reserva" : "duvida";
    const p = ctx.profile;
    const resumo = [
      p.nome && `Nome: ${p.nome}`,
      p.checkin && p.checkout && `Datas: ${p.checkin} a ${p.checkout}`,
      (p.adultos || p.criancas) && `Pessoas: ${p.adultos ?? 0} adultos${p.criancas ? ` + ${p.criancas} crianças` : ""}`,
      p.imoveis_interesse?.length && `Interesse: ${p.imoveis_interesse.join(", ")}`,
      p.objetivo && `Objetivo: ${p.objetivo}`,
      p.faixa_valor && `Faixa: ${p.faixa_valor}`,
      p.forma_pagamento && `Pagamento: ${p.forma_pagamento}`,
      p.decisor && `Decide: ${p.decisor}`,
      p.prazo && `Prazo: ${p.prazo}`,
      `A IA disse ao contato: "${text.slice(0, 200)}"`,
    ].filter(Boolean).join(" · ");
    ctx.handoff = { motivo, resumo };
  }

  if (!text && ctx.handoff) text = vendas ? "Já passei para o time comercial, que te responde por aqui em breve." : "Já passei para a equipe, que te responde por aqui em breve.";
  return { text: withSiteCode(toWhatsApp(text), input.siteCode, kind), media: ctx.media ?? [], handoff: ctx.handoff, profile: ctx.profile, tools: used, model, tokens };
}

/** Transcreve áudios recebidos (guarda em metadata.transcript para não repetir). */
export async function transcribePending(history: HistMsg[]): Promise<void> {
  const db = createAdminClient();
  for (const m of history) {
    if (m.direction !== "inbound" || m.message_type !== "audio" || m.metadata?.transcript || !m.media_url || !m.id) continue;
    try {
      const res = await fetch(m.media_url, { signal: AbortSignal.timeout(15000) });
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > 20 * 1024 * 1024) continue;
      const file = await toFile(buf, "audio.ogg", { type: m.media_mime_type || "audio/ogg" });
      const out = await getOpenAI().audio.transcriptions.create({ file, model: "gpt-4o-mini-transcribe", language: "pt" });
      const transcript = (out.text || "").trim().slice(0, 4000);
      if (!transcript) continue;
      m.metadata = { ...(m.metadata ?? {}), transcript };
      await (db.from("whatsapp_messages") as any).update({ metadata: m.metadata }).eq("id", m.id);
    } catch (e) {
      console.warn("[reservas-ai] transcrição falhou:", e instanceof Error ? e.message : e);
    }
  }
}

/** Resumo factual das mensagens antigas (para conversas longas). */
export async function summarize(model: string, older: HistMsg[], previous?: string | null): Promise<string> {
  const lines = older.filter(isContent).map((m) => {
    const who = m.direction === "inbound" ? "Contato" : m.sender === "ai" ? "Mila (IA)" : m.sender === "system" ? "Nota" : "Equipe";
    return `${who}: ${describe(m).slice(0, 500)}`;
  });
  const res: any = await complete(
    model,
    [
      {
        role: "system",
        content:
          "Resuma esta conversa de WhatsApp de uma pousada em até 8 linhas, só fatos: quem é a pessoa, o que quer, datas, número de pessoas, imóveis falados, o que a equipe já respondeu ou combinou e o que ficou pendente. Sem inventar. Sem valores de senha ou acesso.",
      },
      { role: "user", content: `${previous ? `Resumo anterior: ${previous}\n\n` : ""}${lines.join("\n")}` },
    ],
    false,
    1200
  );
  return (res.choices?.[0]?.message?.content ?? "").trim().slice(0, 3000);
}
