/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest, after } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { processInbound, type LineRow } from "@/lib/whatsapp/inbound";
import { applyMessageStatus } from "@/lib/whatsapp/status";
import { jidToPhoneE164 } from "@/lib/whatsapp/evolution";
import { uazTokenFor } from "@/lib/whatsapp/uazapi";
import { apiSuccess, apiError, apiServerError } from "@/lib/api/response";

/**
 * Webhook DIRETO da uazapi (sem n8n). Configurado pelo próprio PMS em
 * Conversas → Conexão → "Ligar recebimento no PMS" (POST /webhook da instância):
 *   URL:     https://milagres-pms.vercel.app/api/webhooks/uazapi
 *   Eventos: messages, messages_update, connection (grupos ficam de fora)
 *
 * Autenticação: a uazapi manda o `token` da instância em todo evento; a linha é a que
 * tem esse token (provider_token ou UAZAPI_TOKEN_VENDAS/RESERVAS; provider = 'uazapi'). Quem não tem
 * o token não consegue gravar nada. Responde 200 para eventos ignorados (sem reenvio).
 *
 * A mensagem da uazapi é convertida para o envelope cru do WhatsApp (o mesmo da
 * Evolution) para passar pelo mesmo `processInbound`: reações, mídia, IA, campanhas.
 *
 * Os payloads ficam 3 dias em `whatsapp_webhook_debug`, para conferir formatos novos.
 */
export const maxDuration = 60;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

const SKIP_JID = /@(g\.us|broadcast|newsletter)$/i;
const PN = /@s\.whatsapp\.net$/i;

function toDate(ts: unknown): Date | null {
  const n = typeof ts === "string" ? Number(ts) : typeof ts === "number" ? ts : null;
  if (!n || !Number.isFinite(n)) return null;
  return new Date(n < 1e12 ? n * 1000 : n);
}

function lcFirst(s: string): string {
  return s ? s[0].toLowerCase() + s.slice(1) : s;
}

const MEDIA_KEY: Record<string, string> = {
  image: "imageMessage",
  video: "videoMessage",
  ptv: "ptvMessage",
  audio: "audioMessage",
  ptt: "audioMessage",
  myaudio: "audioMessage",
  document: "documentMessage",
  sticker: "stickerMessage",
};

/** Converte `message` da uazapi no envelope cru do WhatsApp que `decodeWaMessage` entende. */
function toWaEnvelope(m: Record<string, any>): Record<string, any> | null {
  const content = m.content;
  const obj = content && typeof content === "object" ? (content as Record<string, any>) : null;
  const text: string | null = typeof m.text === "string" && m.text ? m.text : typeof content === "string" && content ? content : null;

  let key = lcFirst(String(m.messageType || ""));
  if (key !== "conversation" && !key.endsWith("Message")) {
    key = MEDIA_KEY[String(m.mediaType || "").toLowerCase()] || (text ? "conversation" : key || "unknownMessage");
  }

  if (key === "conversation" || (key === "extendedTextMessage" && !obj)) return text ? { conversation: text } : null;
  if (key === "extendedTextMessage") return { extendedTextMessage: { ...obj, text: obj?.text ?? text } };

  if (key === "reactionMessage") {
    const target = (typeof m.reaction === "string" && m.reaction) || obj?.key?.ID || obj?.key?.id;
    return { reactionMessage: { key: { id: target }, text: obj?.text ?? text ?? "" } };
  }

  if (key === "protocolMessage" && obj) {
    const k = obj.key || {};
    return { protocolMessage: { ...obj, key: { ...k, id: k.id ?? k.ID }, type: obj.type ?? obj.Type } };
  }

  const v: Record<string, any> = { ...(obj ?? {}) };
  if (!v.mimetype && (v.Mimetype || v.mimeType)) v.mimetype = v.Mimetype || v.mimeType;
  if (v.ptt == null && v.PTT != null) v.ptt = v.PTT;
  if (!v.fileName && (v.FileName || v.title)) v.fileName = v.FileName || v.title;
  if (["imageMessage", "videoMessage", "documentMessage"].includes(key) && !v.caption && text) v.caption = text;
  if (key === "audioMessage" && v.ptt == null && String(m.mediaType || "").toLowerCase() === "ptt") v.ptt = true;
  return { [key]: v };
}

/** Telefone do contato (E.164). Com @lid, usa a conversa que já existir (real ou LID). */
async function resolveContactPhone(line: LineRow, m: Record<string, any>, chat: Record<string, any>): Promise<string | null> {
  const chatid = String(m.chatid || chat.wa_chatid || "");
  const fromMe = m.fromMe === true;
  const pnCandidates = [chatid, chat.wa_chatid, fromMe ? null : m.sender_pn, fromMe ? null : m.sender];
  let real: string | null = null;
  for (const c of pnCandidates) {
    if (typeof c === "string" && PN.test(c)) {
      real = jidToPhoneE164(c);
      break;
    }
  }
  if (!real && typeof chat.phone === "string") {
    const d = chat.phone.replace(/\D/g, "");
    if (d.length >= 10 && d.length <= 13) real = `+${d}`;
  }
  const lidJid = [chatid, chat.wa_chatlid, fromMe ? null : m.sender_lid, fromMe ? null : m.sender].find(
    (c) => typeof c === "string" && /@lid$/i.test(c),
  ) as string | undefined;
  const lid = lidJid ? `+${lidJid.replace(/@.*$/, "").replace(/\D/g, "")}` : null;

  const candidates = [real, lid].filter(Boolean) as string[];
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const db = createAdminClient();
  const { data } = await (db.from("whatsapp_conversations") as any)
    .select("contact_phone, last_message_at")
    .eq("line_id", line.id)
    .in("contact_phone", candidates)
    .order("last_message_at", { ascending: false, nullsFirst: false })
    .limit(1);
  return (data?.[0]?.contact_phone as string | undefined) ?? real ?? lid;
}

function messageIdOf(m: Record<string, any>): string | null {
  const id = m.messageid || m.id;
  if (!id || typeof id !== "string") return null;
  return id.includes(":") ? id.split(":").pop() || null : id;
}

async function logPayload(event: string, body: unknown) {
  try {
    const db = createAdminClient();
    const payload = JSON.parse(JSON.stringify(body, (k, v) => (k === "token" ? "***" : typeof v === "string" && v.length > 2000 ? `${v.slice(0, 2000)}…` : v)));
    await (db.from("whatsapp_webhook_debug") as any).insert({ provider: "uazapi", event, payload });
    if (Math.random() < 0.05) {
      await (db.from("whatsapp_webhook_debug") as any).delete().lt("created_at", new Date(Date.now() - 3 * 86400_000).toISOString());
    }
  } catch (e) {
    console.warn("[uazapi-webhook] log falhou:", e instanceof Error ? e.message : e);
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json().catch(() => null)) as Record<string, any> | null;
    if (!body) return apiError("JSON inválido", 400);

    const token = String(body.token || request.headers.get("token") || "");
    if (!token) return apiError("Forbidden", 403);
    const db = createAdminClient();
    const { data: lineRows } = await (db.from("whatsapp_lines") as any).select("*").eq("provider", "uazapi");
    const line = ((lineRows as LineRow[]) || []).find((l) => {
      const t = uazTokenFor(l);
      return !!t && safeEqual(t, token);
    });
    if (!line) return apiError("Forbidden", 403);

    const event = String(body.EventType || body.event || body.type || "").toLowerCase();
    after(() => logPayload(event, body));
    if (!line.is_active) return apiSuccess({ ignored: "linha inativa" });

    if (event === "connection") {
      console.warn(`[uazapi-webhook] conexão ${line.provider_instance}: ${JSON.stringify(body.instance?.status ?? body.status ?? body.event ?? "?").slice(0, 120)}`);
      return apiSuccess({ ok: true });
    }

    if (event === "messages_update" || event === "messages.update") {
      const ev = (body.event || body.update || {}) as Record<string, any>;
      const type = String(ev.Type || ev.type || body.state || body.status || "");
      const ids: string[] = (ev.MessageIDs || ev.messageIds || ev.ids || [ev.MessageID || ev.messageid || ev.id]).filter(Boolean);
      let n = 0;
      if (type) for (const id of ids) { await applyMessageStatus(String(id), type); n++; }
      return apiSuccess({ ok: true, updates: n });
    }

    if (event !== "messages") return apiSuccess({ ignored: `evento ${event || "?"}` });

    const m = (body.message || {}) as Record<string, any>;
    const chat = (body.chat || {}) as Record<string, any>;
    const chatid = String(m.chatid || chat.wa_chatid || "");
    const externalId = messageIdOf(m);
    if (!externalId || !chatid || m.isGroup === true || SKIP_JID.test(chatid) || chatid === "status@broadcast") {
      return apiSuccess({ ignored: "grupo, status ou sem id" });
    }
    const contactPhone = await resolveContactPhone(line, m, chat);
    if (!contactPhone) return apiSuccess({ ignored: "contato sem telefone" });

    const fromMe = m.fromMe === true;
    // Mensagem enviada pelo próprio PMS (eco da API): espera o envio gravar o id, e o
    // dedup por external_id evita duplicar no chat.
    if (fromMe && m.wasSentByApi === true) await new Promise((r) => setTimeout(r, 2500));

    const raw = toWaEnvelope(m);
    if (!raw) return apiSuccess({ ignored: "mensagem vazia" });
    const result = await processInbound(line, {
      contactPhone,
      contactName: fromMe ? null : (m.senderName as string) || (chat.wa_contactName as string) || (chat.wa_name as string) || null,
      fromMe,
      externalId,
      sentAt: toDate(m.messageTimestamp),
      raw,
      rawType: (m.messageType as string) ?? null,
    });
    return apiSuccess({ ok: true, result });
  } catch (error) {
    return apiServerError(error);
  }
}
