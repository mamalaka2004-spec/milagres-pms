/* eslint-disable @typescript-eslint/no-explicit-any */
// ===========================================================================
// IA de Reservas — orquestração: agenda a resposta quando o contato escreve,
// pausa quando uma pessoa da equipe responde, retoma pelas regras, envia pela
// Evolution, passa para a equipe e agenda/manda os follow-ups.
//
// Regras (configuráveis em ai_agents.behavior, padrão em behavior.ts):
// • Resposta: espera `debounce_seconds` depois da última mensagem do contato;
//   em horário comercial espera `human_priority.delay_minutes` para a equipe
//   responder primeiro. Se uma pessoa responder antes, a IA não responde.
// • Pessoa da equipe respondeu (pelo celular ou pelo painel) com a IA ligada →
//   pausa. Modo "auto": volta sozinha `resume_after_hours` depois da ÚLTIMA
//   mensagem da equipe. Modo "manual": só volta quando alguém reativar.
// • A IA passou para a equipe (transferir_para_equipe) → pausa; motivos em
//   `handoff.manual_reasons` (comprovante, problema, reclamação) não voltam sozinhos.
// • Ao voltar, a IA não manda nada: responde na próxima mensagem do contato,
//   lendo o resumo + as mensagens recentes (sabe que está retomando).
// • Follow-up: só para leads, até `followup.max` vezes, dentro da janela do dia,
//   e só se a última mensagem for da IA, sem resposta do contato e sem ninguém
//   da equipe ter entrado. Antes de mandar, a IA relê a conversa e pode PULAR.
// ===========================================================================
import { createAdminClient } from "@/lib/supabase/admin";
import { resolveAgentForLine } from "@/lib/db/queries/ai-agents";
import { createNotification } from "@/lib/notifications/create";
import { toEvolutionRecipient } from "@/lib/whatsapp/evolution";
import { sendMedia, sendText } from "@/lib/whatsapp/outbound";
import { inHours, nextInWindow, resolveBehavior, type Behavior } from "./behavior";
import { balloons, runAgent, summarize, transcribePending, DEFAULT_MODEL, type HistMsg } from "./runtime";
import type { Profile } from "./tools";
import { ensureSiteCode, hasSiteLink, siteActivity, touchSiteCode } from "./bridge";

const db = () => createAdminClient();
const iso = (d: Date) => d.toISOString();
const addH = (h: number) => new Date(Date.now() + h * 3_600_000);

/** Agente desta linha quando a IA é executada pelo próprio PMS (não pelo n8n). */
export async function pmsAgentForLine(companyId: string, lineId: string) {
  const agent: any = await resolveAgentForLine(companyId, lineId);
  if (!agent || agent.execution !== "api_route") return null;
  return { agent, behavior: resolveBehavior(agent.behavior) };
}

async function masterOn(companyId: string) {
  const { data } = await (db().from("companies") as any).select("ai_enabled").eq("id", companyId).maybeSingle();
  return data?.ai_enabled === true;
}

/** Contato escreveu: agenda a resposta (debounce + prioridade humana) e cancela follow-up. */
export async function scheduleReply(conv: any, behavior: Behavior) {
  const now = Date.now();
  const debounce = behavior.debounce_seconds * 1000;
  const priority = behavior.human_priority.enabled && inHours(behavior.human_priority.hours) ? behavior.human_priority.delay_minutes * 60_000 : 0;
  const current = conv.ai_reply_due_at ? new Date(conv.ai_reply_due_at).getTime() : 0;
  // Primeira mensagem sem resposta: espera a prioridade humana. Mensagens seguintes só empurram o debounce.
  const due = current ? Math.max(current, now + debounce) : now + Math.max(debounce, priority);
  await (db().from("whatsapp_conversations") as any)
    .update({ ai_reply_due_at: new Date(due).toISOString(), ai_followup_due_at: null, ai_followup_count: 0 })
    .eq("id", conv.id);
  return due;
}

/** Responde as conversas com resposta vencida (worker de 1 min e caminho rápido do webhook). */
export async function runDueReplies(limit = 4, budgetMs = 40_000): Promise<Record<string, string>> {
  const started = Date.now();
  const log: Record<string, string> = {};
  const { data: replies } = await (db() as any).rpc("ai_claim_due_replies", { p_limit: limit });
  for (const id of (replies ?? []) as string[]) {
    if (Date.now() - started > budgetMs) {
      // Sem tempo: devolve para a próxima rodada.
      await (db().from("whatsapp_conversations") as any).update({ ai_reply_due_at: new Date().toISOString() }).eq("id", id);
      continue;
    }
    try {
      log[id] = await processReply(id);
    } catch (e) {
      console.error("[ai] resposta falhou", id, e);
      log[id] = `erro: ${e instanceof Error ? e.message : e}`;
    }
  }
  return log;
}

/** Uma pessoa da equipe mandou mensagem (celular ou painel). */
export async function registerHumanMessage(convId: string, behavior: Behavior) {
  const { data: conv } = await (db().from("whatsapp_conversations") as any)
    .select("id, ai_active, ai_pause_mode")
    .eq("id", convId)
    .maybeSingle();
  if (!conv) return;
  const patch: Record<string, unknown> = { ai_last_human_at: iso(new Date()), ai_reply_due_at: null, ai_followup_due_at: null };
  const resumeAt = behavior.on_human_reply.mode === "auto" ? iso(addH(behavior.on_human_reply.resume_after_hours)) : null;
  if (conv.ai_active) {
    Object.assign(patch, {
      ai_active: false,
      ai_pause_mode: behavior.on_human_reply.mode,
      ai_paused_at: iso(new Date()),
      ai_paused_reason: "A equipe respondeu a conversa",
      ai_resume_at: resumeAt,
    });
  } else if (conv.ai_pause_mode === "auto") {
    // Já pausada com retomada: cada nova mensagem da equipe empurra a retomada.
    patch.ai_resume_at = iso(addH(behavior.on_human_reply.resume_after_hours));
  }
  await (db().from("whatsapp_conversations") as any).update(patch).eq("id", convId);
}

/** Pausa pela equipe no painel. hours = null → sem retomada automática. */
export async function pauseConversation(convId: string, hours: number | null, reason: string) {
  await (db().from("whatsapp_conversations") as any)
    .update({
      ai_active: false,
      ai_pause_mode: hours ? "auto" : "manual",
      ai_paused_at: iso(new Date()),
      ai_paused_reason: reason,
      ai_resume_at: hours ? iso(addH(hours)) : null,
      ai_reply_due_at: null,
      ai_followup_due_at: null,
    })
    .eq("id", convId);
}

export async function resumeConversation(convId: string, by: string) {
  const { data: conv } = await (db().from("whatsapp_conversations") as any).select("ai_profile").eq("id", convId).maybeSingle();
  const profile = { ...(conv?.ai_profile ?? {}), retomada_em: iso(new Date()) };
  delete (profile as Profile).handoff;
  await (db().from("whatsapp_conversations") as any)
    .update({
      ai_active: true,
      ai_pause_mode: null,
      ai_paused_at: null,
      ai_paused_reason: null,
      ai_resume_at: null,
      ai_profile: profile,
    })
    .eq("id", convId);
  console.log(`[reservas-ai] IA retomada na conversa ${convId} (${by})`);
}

async function loadHistory(convId: string, limit: number): Promise<{ recent: HistMsg[]; total: number }> {
  const { data, count } = await (db().from("whatsapp_messages") as any)
    .select("id, direction, sender, text, message_type, file_name, media_url, media_mime_type, metadata, created_at", { count: "exact" })
    .eq("conversation_id", convId)
    .order("created_at", { ascending: false })
    .limit(limit);
  return { recent: ((data ?? []) as HistMsg[]).reverse(), total: count ?? 0 };
}

/** Resumo das mensagens anteriores às recentes, quando a conversa é longa. */
async function ensureSummary(conv: any, recent: HistMsg[], total: number, behavior: Behavior, model: string) {
  if (total <= behavior.summary_after_messages || !recent.length) return conv.ai_summary as string | null;
  const cutoff = recent[0].created_at;
  if (conv.ai_summary && conv.ai_summary_upto && conv.ai_summary_upto >= cutoff) return conv.ai_summary as string;
  let q = (db().from("whatsapp_messages") as any)
    .select("direction, sender, text, message_type, file_name, metadata, created_at")
    .eq("conversation_id", conv.id)
    .lt("created_at", cutoff)
    .order("created_at", { ascending: true })
    .limit(200);
  if (conv.ai_summary_upto) q = q.gte("created_at", conv.ai_summary_upto);
  const { data } = await q;
  const older = (data ?? []) as HistMsg[];
  if (!older.length) return conv.ai_summary as string | null;
  const summary = await summarize(model, older, conv.ai_summary);
  await (db().from("whatsapp_conversations") as any).update({ ai_summary: summary, ai_summary_upto: cutoff }).eq("id", conv.id);
  return summary;
}

async function loadAll(convId: string) {
  const { data: conv } = await (db().from("whatsapp_conversations") as any).select("*").eq("id", convId).maybeSingle();
  if (!conv) return null;
  const { data: line } = await (db().from("whatsapp_lines") as any).select("*").eq("id", conv.line_id).maybeSingle();
  if (!line) return null;
  const pa = await pmsAgentForLine(conv.company_id, line.id);
  if (!pa) return null;
  return { conv, line, ...pa };
}

/** Envia os balões pela Evolution e grava cada um como mensagem da IA. */
async function sendBalloons(conv: any, line: any, parts: string[], meta: Record<string, unknown>) {
  for (const [i, part] of parts.entries()) {
    const { data: row } = await (db().from("whatsapp_messages") as any)
      .insert({ conversation_id: conv.id, direction: "outbound", sender: "ai", text: part, message_type: "text", status: "pending", metadata: meta })
      .select("id")
      .single();
    await typing(line, conv.contact_phone, part);
    try {
      const r = await sendText(conv.contact_phone, part, line.provider_instance || undefined, line.provider_token || undefined);
      await (db().from("whatsapp_messages") as any).update({ status: "sent", external_id: r.external_id ?? null }).eq("id", row.id);
    } catch (e) {
      await (db().from("whatsapp_messages") as any).update({ status: "failed", metadata: { ...meta, error: String(e).slice(0, 300) } }).eq("id", row.id);
      throw e;
    }
    if (i < parts.length - 1) await new Promise((r) => setTimeout(r, 900));
  }
  await (db().from("whatsapp_conversations") as any)
    .update({ last_message_text: parts[parts.length - 1].slice(0, 280), last_message_at: iso(new Date()), updated_at: iso(new Date()) })
    .eq("id", conv.id);
}

/** Fotos das hospedagens (ferramenta enviar_fotos), uma a uma, antes do texto. */
async function sendPhotos(conv: any, line: any, media: { url: string; caption: string }[], meta: Record<string, unknown>) {
  for (const m of media.slice(0, 6)) {
    const { data: row } = await (db().from("whatsapp_messages") as any)
      .insert({
        conversation_id: conv.id, direction: "outbound", sender: "ai", text: m.caption, message_type: "image",
        media_url: m.url, media_mime_type: "image/jpeg", status: "pending", metadata: meta,
      })
      .select("id")
      .single();
    try {
      const r = await sendMedia(conv.contact_phone, m.url, "image/jpeg", m.caption, "foto.jpg", line.provider_instance || undefined, line.provider_token || undefined);
      await (db().from("whatsapp_messages") as any).update({ status: "sent", external_id: r.external_id ?? null }).eq("id", row.id);
    } catch (e) {
      console.error("[reservas-ai] foto falhou", e);
      await (db().from("whatsapp_messages") as any).update({ status: "failed", metadata: { ...meta, error: String(e).slice(0, 300) } }).eq("id", row.id);
    }
    await new Promise((r) => setTimeout(r, 1200 + Math.random() * 1200));
  }
}

/** "Digitando…" proporcional ao tamanho (1,5 a 5 s). Best-effort. */
async function typing(line: any, phone: string, text: string) {
  const ms = Math.min(5000, Math.max(1500, text.length * 35));
  const base = (process.env.EVOLUTION_API_URL || "").replace(/\/+$/, "");
  const key = line.provider_token || process.env.EVOLUTION_API_KEY;
  const instance = line.provider_instance || process.env.EVOLUTION_DEFAULT_INSTANCE;
  if (base && key && instance && line.provider !== "uazapi") {
    const number = toEvolutionRecipient(phone);
    await fetch(`${base}/chat/sendPresence/${instance}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key },
      body: JSON.stringify({ number, presence: "composing", delay: ms, options: { presence: "composing", delay: ms } }),
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
  }
  await new Promise((r) => setTimeout(r, ms));
}

/** Pausa depois de a IA passar para a equipe + nota interna + notificação. */
async function applyHandoff(conv: any, behavior: Behavior, profile: Profile, handoff: { motivo: string; resumo: string }) {
  const manual = behavior.handoff.manual_reasons.includes(handoff.motivo);
  const nextProfile: Profile = { ...profile, handoff: { motivo: handoff.motivo as any, resumo: handoff.resumo, em: iso(new Date()) } };
  await (db().from("whatsapp_conversations") as any)
    .update({
      ai_active: false,
      ai_pause_mode: manual ? "manual" : "auto",
      ai_paused_at: iso(new Date()),
      ai_paused_reason: `IA passou para a equipe: ${handoff.motivo}`,
      ai_resume_at: manual ? null : iso(addH(behavior.handoff.resume_after_hours)),
      ai_followup_due_at: null,
      ai_profile: nextProfile,
    })
    .eq("id", conv.id);
  await (db().from("whatsapp_messages") as any).insert({
    conversation_id: conv.id,
    direction: "outbound",
    sender: "system",
    message_type: "note",
    status: "sent",
    text: `🤖 A IA passou para a equipe (${handoff.motivo}). ${handoff.resumo}`.slice(0, 1000),
    metadata: { handoff: true, motivo: handoff.motivo },
  });
  await createNotification({
    companyId: conv.company_id,
    type: "whatsapp.message",
    title: `IA passou para a equipe: ${conv.contact_name || conv.contact_phone}`,
    body: `${handoff.motivo} · ${handoff.resumo}`.slice(0, 200),
    entityType: "whatsapp_conversation",
    entityId: conv.id,
    link: "/conversations",
  });
}

/** Processa uma resposta vencida (chamado pelo worker). */
export async function processReply(convId: string): Promise<string> {
  const all = await loadAll(convId);
  if (!all) return "sem agente PMS";
  const { conv, line, agent, behavior } = all;
  if (!conv.ai_active || !line.ai_enabled || conv.status !== "open") return "IA desligada nesta conversa";
  if (!(await masterOn(conv.company_id))) return "IA desligada no geral";

  const { recent, total } = await loadHistory(conv.id, behavior.history_messages);
  const last = recent[recent.length - 1];
  if (!last || last.direction !== "inbound") return "última mensagem não é do contato (alguém já respondeu)";
  if (conv.ai_last_human_at && conv.ai_last_human_at > last.created_at) return "a equipe entrou depois da última mensagem";

  if (behavior.transcribe_audio) await transcribePending(recent);
  const model = agent.model && agent.model !== "gpt-4o" ? agent.model : DEFAULT_MODEL;
  const summary = await ensureSummary(conv, recent, total, behavior, model);

  const siteCode = await ensureSiteCode(conv);
  const site = await siteActivity(siteCode);
  const out = await runAgent({
    companyId: conv.company_id,
    conversationId: conv.id,
    contactPhone: conv.contact_phone,
    contactName: conv.contact_name,
    agent,
    behavior,
    history: recent,
    profile: { ...(conv.ai_profile ?? {}), ...(site && !conv.ai_profile?.site_sessao ? { site_sessao: site.sessionId } : {}) },
    summary,
    resumed: !!conv.ai_profile?.retomada_em,
    mode: "reply",
    siteCode,
    siteActivity: site?.text,
  });

  // Alguém da equipe respondeu enquanto a IA pensava? Não envia.
  const { data: fresh } = await (db().from("whatsapp_conversations") as any).select("ai_active, ai_last_human_at").eq("id", conv.id).maybeSingle();
  if (!fresh?.ai_active || (fresh.ai_last_human_at && fresh.ai_last_human_at > last.created_at)) return "a equipe assumiu durante a resposta";

  const profile: Profile = { ...out.profile };
  delete profile.retomada_em;
  if (out.media?.length) await sendPhotos(conv, line, out.media, { auto_reply: true, agent_id: agent.id });
  if (out.text) await sendBalloons(conv, line, balloons(out.text), { auto_reply: true, model: out.model, tokens_used: out.tokens, agent_id: agent.id });
  if (out.text && hasSiteLink(out.text)) await touchSiteCode(conv.id);

  if (out.handoff) {
    await applyHandoff(conv, behavior, profile, out.handoff);
    return `respondeu e passou para a equipe (${out.handoff.motivo})`;
  }
  const isLead = !profile.tipo || profile.tipo === "lead" || profile.tipo === "comprador";
  const followup =
    behavior.followup.enabled && behavior.followup.max > 0 && isLead && !profile.nao_contatar
      ? iso(nextInWindow(addH(behavior.followup.first_after_hours), behavior.followup.window_start, behavior.followup.window_end))
      : null;
  await (db().from("whatsapp_conversations") as any)
    .update({ ai_profile: profile, ai_followup_due_at: followup, ai_followup_count: 0 })
    .eq("id", conv.id);
  return "respondeu";
}

/** Follow-up vencido (chamado pelo worker). */
export async function processFollowup(convId: string): Promise<string> {
  const all = await loadAll(convId);
  if (!all) return "sem agente PMS";
  const { conv, line, agent, behavior } = all;
  if (!conv.ai_active || !line.ai_enabled || conv.status !== "open") return "IA desligada";
  if (!(await masterOn(conv.company_id))) return "IA desligada no geral";
  const profile: Profile = conv.ai_profile ?? {};
  if (profile.nao_contatar || (profile.tipo && profile.tipo !== "lead" && profile.tipo !== "comprador")) return "não é lead ou pediu para não contatar";
  const n = (conv.ai_followup_count ?? 0) + 1;
  if (n > behavior.followup.max) return "limite de follow-ups";

  const { recent } = await loadHistory(conv.id, behavior.history_messages);
  const last = recent[recent.length - 1];
  // Só se a última mensagem for da IA (sem resposta do contato e sem ninguém da equipe depois).
  if (!last || last.direction !== "outbound" || last.sender !== "ai") return "a última mensagem não é da IA";
  if (conv.ai_last_human_at && conv.ai_last_human_at > last.created_at) return "a equipe entrou na conversa";

  const out = await runAgent({
    companyId: conv.company_id,
    conversationId: conv.id,
    contactPhone: conv.contact_phone,
    contactName: conv.contact_name,
    agent,
    behavior,
    history: recent,
    profile,
    summary: conv.ai_summary,
    mode: "followup",
    followupNumber: n,
    siteCode: conv.site_code,
    siteActivity: (await siteActivity(conv.site_code))?.text,
  });
  if (!out.text) {
    await (db().from("whatsapp_conversations") as any).update({ ai_followup_count: behavior.followup.max }).eq("id", conv.id);
    return out.skipped ?? "pulou";
  }
  const { data: fresh } = await (db().from("whatsapp_conversations") as any).select("ai_active, ai_last_human_at").eq("id", conv.id).maybeSingle();
  if (!fresh?.ai_active || (fresh.ai_last_human_at && fresh.ai_last_human_at > last.created_at)) return "a equipe assumiu";
  await sendBalloons(conv, line, [out.text], { auto_reply: true, followup: n, model: out.model, agent_id: agent.id });
  if (hasSiteLink(out.text)) await touchSiteCode(conv.id);
  const next =
    n < behavior.followup.max
      ? iso(nextInWindow(addH(behavior.followup.second_after_hours), behavior.followup.window_start, behavior.followup.window_end))
      : null;
  await (db().from("whatsapp_conversations") as any).update({ ai_followup_count: n, ai_followup_due_at: next }).eq("id", conv.id);
  return `follow-up ${n} enviado`;
}

/** Retomadas automáticas vencidas. */
export async function resumeDue(): Promise<number> {
  const { data } = await (db().from("whatsapp_conversations") as any)
    .select("id")
    .eq("ai_active", false)
    .eq("ai_pause_mode", "auto")
    .lte("ai_resume_at", iso(new Date()))
    .limit(50);
  for (const c of data ?? []) await resumeConversation(c.id, "retomada automática");
  return (data ?? []).length;
}

/** Eco da própria IA chegando pelo webhook antes do external_id ser gravado. */
export async function isAiEcho(convId: string, text: string | null | undefined, externalId?: string | null) {
  if (!text) return false;
  const { data } = await (db().from("whatsapp_messages") as any)
    .select("id, external_id")
    .eq("conversation_id", convId)
    .eq("sender", "ai")
    .eq("text", text)
    .gte("created_at", iso(new Date(Date.now() - 3 * 60_000)))
    .limit(1);
  const hit = data?.[0];
  if (!hit) return false;
  if (!hit.external_id && externalId) await (db().from("whatsapp_messages") as any).update({ external_id: externalId }).eq("id", hit.id);
  return true;
}
