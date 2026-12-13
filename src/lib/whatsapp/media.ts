import { createAdminClient } from "@/lib/supabase/admin";
import { getBase64FromMediaMessage } from "./evolution";
import { uazDownloadMedia } from "./uazapi";
import { isR2Enabled, r2Upload } from "@/lib/storage/r2";
import { toFile } from "openai";
import { getOpenAI } from "@/lib/ai/client";

export const CHAT_MEDIA_BUCKET = "whatsapp-media";

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "audio/ogg": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp4": "m4a",
  "audio/webm": "webm",
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/3gpp": "3gp",
  "application/pdf": "pdf",
};

/**
 * Store a chat media file and return its public URL. Uses Cloudflare R2 when configured
 * (keeps WhatsApp media off the Supabase Storage quota), otherwise Supabase Storage.
 */
export async function storeChatMedia(
  path: string,
  bytes: Uint8Array | Buffer,
  opts: { contentType: string; upsert?: boolean },
): Promise<{ url: string } | { error: string }> {
  if (isR2Enabled()) {
    try {
      const url = await r2Upload(path, bytes, { contentType: opts.contentType });
      return { url };
    } catch (e) {
      // Não perde a mídia: registra e cai para o Supabase Storage.
      console.error("[chat-media] R2 upload falhou, usando Supabase:", path, e instanceof Error ? e.message : e);
    }
  }
  const supabase = createAdminClient();
  const { error } = await supabase.storage
    .from(CHAT_MEDIA_BUCKET)
    .upload(path, bytes, { contentType: opts.contentType, cacheControl: "3600", upsert: opts.upsert ?? false });
  if (error) return { error: error.message };
  const { data } = supabase.storage.from(CHAT_MEDIA_BUCKET).getPublicUrl(path);
  return { url: data.publicUrl };
}

export function extForMime(mime: string): string {
  if (EXT_BY_MIME[mime]) return EXT_BY_MIME[mime];
  const sub = (mime.split("/")[1] || "bin").split(";")[0];
  return sub.replace(/[^a-z0-9]/gi, "").slice(0, 5).toLowerCase() || "bin";
}

/**
 * Download an inbound media message from Evolution (decrypted) and re-host it on our
 * public media storage (R2 or Supabase) so it displays in the chat. Returns the public URL + mime + filename,
 * or null on failure (caller keeps the original — non-displayable — URL as a fallback).
 */
export async function rehostInboundMedia(opts: {
  externalId: string;
  conversationId: string;
  instance?: string;
  apiKey?: string;
}): Promise<{ url: string; mime: string; fileName: string | null } | null> {
  const r = await rehostInboundMediaDetailed(opts);
  return "error" in r ? null : r;
}

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

/**
 * Same as rehostInboundMedia, but returns the failure reason so the caller can record
 * it. Retries the Evolution download (the media is sometimes not ready yet when the
 * webhook fires).
 */
export async function rehostInboundMediaDetailed(opts: {
  externalId: string;
  conversationId: string;
  instance?: string;
  apiKey?: string;
  /** "uazapi" baixa pela uazapi (token em apiKey); padrão: Evolution. */
  provider?: string | null;
}): Promise<{ url: string; mime: string; fileName: string | null; bytes?: Buffer } | { error: string }> {
  const via = opts.provider === "uazapi" ? "uazapi" : "evolution";
  try {
    let media: { bytes: Buffer; mimetype: string; fileName: string | null } | null = null;
    let lastErr = "";
    for (let attempt = 1; attempt <= 3 && !media; attempt++) {
      try {
        if (via === "uazapi") {
          media = await uazDownloadMedia(opts.apiKey, opts.externalId);
        } else {
          const evo = await getBase64FromMediaMessage(opts.externalId, opts.instance, opts.apiKey);
          media = { bytes: Buffer.from(evo.base64, "base64"), mimetype: evo.mimetype, fileName: evo.fileName };
        }
      } catch (e) {
        lastErr = e instanceof Error ? e.message : String(e);
        if (attempt < 3) await sleep(attempt * 1500);
      }
    }
    if (!media) {
      console.error(`[chat-media] download (${via}) falhou:`, opts.externalId, lastErr);
      return { error: `${via}: ${lastErr}`.slice(0, 300) };
    }
    const bytes = media.bytes;
    if (bytes.length === 0) return { error: `${via}: mídia vazia` };
    // Strip codec params (e.g. "audio/ogg; codecs=opus") — storage matches the base type.
    const mime = (media.mimetype.split(";")[0] || "application/octet-stream").trim();
    const ext = extForMime(mime);
    const safeId = opts.externalId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40) || `${Date.now()}`;
    const path = `inbound/${opts.conversationId}/${safeId}.${ext}`;

    const stored = await storeChatMedia(path, bytes, { contentType: mime, upsert: true });
    if ("error" in stored) {
      console.error("[chat-media] upload falhou:", path, stored.error);
      return { error: `storage: ${stored.error}`.slice(0, 300) };
    }
    return { url: stored.url, mime, fileName: media.fileName, bytes };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    console.error("[chat-media] rehost falhou:", opts.externalId, msg);
    return { error: msg.slice(0, 300) };
  }
}

/** Transcreve um áudio (pt-BR) com a OpenAI. Retorna null se não der. */
export async function transcribeAudio(bytes: Buffer, mime: string): Promise<string | null> {
  try {
    const ext = extForMime(mime);
    const file = await toFile(bytes, `audio.${ext}`, { type: mime });
    const r = await getOpenAI().audio.transcriptions.create({
      file,
      model: "gpt-4o-mini-transcribe",
      language: "pt",
    });
    const text = (r as { text?: string }).text?.trim();
    return text || null;
  } catch (e) {
    console.error("[chat-media] transcrição falhou:", e instanceof Error ? e.message : e);
    return null;
  }
}
