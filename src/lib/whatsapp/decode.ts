/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Decodifica o envelope `message` cru do WhatsApp (Baileys/Evolution) em um evento
 * que o PMS sabe tratar. Cobre os tipos que antes viravam "[mensagem não suportada]":
 * reação, mensagem apagada, mensagem editada, figurinha, localização, contato,
 * álbum de fotos, documento com legenda, visualização única, enquete e respostas
 * de botão/lista.
 *
 * Regras:
 * - Reação, apagar e editar NÃO viram mensagem nova: alteram a mensagem original.
 * - Eventos técnicos (álbum, chaves, sincronização) são ignorados.
 * - O tipo original (`waType`) sempre volta para ser guardado em metadata.
 */
import type { WaMessageType } from "@/types/database";

export const LEGACY_UNSUPPORTED = "[mensagem não suportada]";

export type DecodedEvent =
  | {
      kind: "message";
      waType: string;
      text: string | null;
      messageType: WaMessageType;
      mediaMimeType: string | null;
      fileName: string | null;
      /** false = não aciona a IA nem conta como "nova mensagem" (figurinha, tipo desconhecido). */
      actionable: boolean;
      extra?: Record<string, unknown>;
    }
  | { kind: "reaction"; waType: string; targetId: string; emoji: string }
  | { kind: "revoke"; waType: string; targetId: string }
  | { kind: "edit"; waType: string; targetId: string; text: string }
  | { kind: "ignore"; waType: string; reason: string };

/** Envelopes que só embrulham a mensagem de verdade. */
const WRAPPERS = [
  "ephemeralMessage",
  "viewOnceMessage",
  "viewOnceMessageV2",
  "viewOnceMessageV2Extension",
  "documentWithCaptionMessage",
  "deviceSentMessage",
  "groupMentionedMessage",
  "botInvokeMessage",
  "lottieStickerMessage",
];

/** Chaves que acompanham a mensagem mas não são o conteúdo. */
const NOISE = new Set(["messageContextInfo", "senderKeyDistributionMessage", "contextInfo"]);

/** Tipos técnicos que nunca devem aparecer no chat. */
const IGNORED: Record<string, string> = {
  albumMessage: "cabeçalho de álbum (as fotos chegam separadas)",
  pollUpdateMessage: "voto em enquete",
  keepInChatMessage: "fixar no chat",
  pinInChatMessage: "fixar mensagem",
  encReactionMessage: "reação criptografada",
  messageHistoryBundle: "sincronização",
  placeholderMessage: "placeholder do WhatsApp",
  associatedChildMessage: "parte de álbum",
};

function unwrap(msg: Record<string, any>, depth = 0): Record<string, any> {
  if (depth > 5) return msg;
  for (const w of WRAPPERS) {
    if (msg[w]?.message && typeof msg[w].message === "object") return unwrap(msg[w].message, depth + 1);
  }
  return msg;
}

function mainKey(msg: Record<string, any>): string | null {
  const keys = Object.keys(msg).filter((k) => !NOISE.has(k) && msg[k] != null);
  return keys[0] ?? null;
}

function textOf(m: Record<string, any> | null | undefined): string | null {
  if (!m) return null;
  const inner = unwrap(m);
  return inner.conversation || inner.extendedTextMessage?.text || inner.imageMessage?.caption || inner.videoMessage?.caption || inner.documentMessage?.caption || null;
}

function phoneFromVcard(vcard: string | undefined): string | null {
  if (!vcard) return null;
  const waid = vcard.match(/waid=(\d{8,15})/i);
  if (waid) return `+${waid[1]}`;
  const tel = vcard.match(/TEL[^:]*:([+\d\s()-]{8,25})/i);
  return tel ? tel[1].trim() : null;
}

function contactLine(c: Record<string, any>): string {
  const name = c.displayName || (c.vcard?.match(/FN:(.+)/i)?.[1] ?? "").trim() || "Contato";
  const phone = phoneFromVcard(c.vcard);
  return phone ? `${name} — ${phone}` : name;
}

const PROTOCOL_REVOKE = new Set([0, "REVOKE"]);
const PROTOCOL_EDIT = new Set([14, "MESSAGE_EDIT"]);

function decodeProtocol(p: Record<string, any>, waType: string): DecodedEvent {
  const targetId: string | undefined = p?.key?.id;
  if (targetId && PROTOCOL_REVOKE.has(p.type)) return { kind: "revoke", waType, targetId };
  if (targetId && PROTOCOL_EDIT.has(p.type)) {
    const text = textOf(p.editedMessage);
    if (text) return { kind: "edit", waType, targetId, text };
  }
  return { kind: "ignore", waType, reason: `protocolMessage tipo ${String(p?.type)}` };
}

function msg(
  waType: string,
  messageType: WaMessageType,
  text: string | null,
  opts: { mime?: string | null; fileName?: string | null; actionable?: boolean; extra?: Record<string, unknown> } = {},
): DecodedEvent {
  return {
    kind: "message",
    waType,
    text,
    messageType,
    mediaMimeType: opts.mime ?? null,
    fileName: opts.fileName ?? null,
    actionable: opts.actionable ?? true,
    extra: opts.extra,
  };
}

export function decodeWaMessage(raw: Record<string, any> | null | undefined, hintType?: string | null): DecodedEvent {
  if (!raw || typeof raw !== "object") return { kind: "ignore", waType: hintType || "vazio", reason: "sem conteúdo" };

  // Edição pode vir embrulhada em editedMessage → protocolMessage.
  if (raw.editedMessage?.message?.protocolMessage) {
    return decodeProtocol(raw.editedMessage.message.protocolMessage, "editedMessage");
  }

  const m = unwrap(raw);
  const k = mainKey(m);
  if (!k) return { kind: "ignore", waType: hintType || "vazio", reason: "sem conteúdo" };
  const v = m[k] as Record<string, any>;

  if (IGNORED[k]) return { kind: "ignore", waType: k, reason: IGNORED[k] };

  switch (k) {
    case "conversation":
      return msg(k, "text", String(m.conversation));
    case "extendedTextMessage":
      return v?.text ? msg(k, "text", v.text) : { kind: "ignore", waType: k, reason: "texto vazio" };

    case "imageMessage":
      return msg(k, "image", v.caption || null, { mime: v.mimetype || "image/jpeg" });
    case "videoMessage":
      return msg(k, "video", v.caption || null, { mime: v.mimetype || "video/mp4" });
    case "ptvMessage": // vídeo redondo (recado em vídeo)
      return msg(k, "video", null, { mime: v.mimetype || "video/mp4", extra: { kind: "video_note" } });
    case "audioMessage":
      return msg(k, "audio", null, { mime: v.mimetype || "audio/ogg", extra: v.ptt ? { kind: "voice" } : undefined });
    case "documentMessage":
      return msg(k, "document", v.caption || null, { mime: v.mimetype || "application/octet-stream", fileName: v.fileName || v.title || null });
    case "stickerMessage":
      return msg(k, "image", null, { mime: v.mimetype || "image/webp", actionable: false, extra: { kind: "sticker" } });

    case "reactionMessage": {
      const targetId = v?.key?.id;
      if (!targetId) return { kind: "ignore", waType: k, reason: "reação sem alvo" };
      return { kind: "reaction", waType: k, targetId, emoji: String(v.text ?? "") };
    }
    case "protocolMessage":
      return decodeProtocol(v, k);

    case "locationMessage":
    case "liveLocationMessage": {
      const lat = v.degreesLatitude;
      const lng = v.degreesLongitude;
      const label = [v.name, v.address].filter(Boolean).join(" — ");
      const link = lat != null && lng != null ? `https://maps.google.com/?q=${lat},${lng}` : null;
      const head = k === "liveLocationMessage" ? "📍 Localização em tempo real" : "📍 Localização";
      return msg(k, "text", [head + (label ? `: ${label}` : ""), link].filter(Boolean).join("\n"), {
        extra: { kind: "location", lat, lng, label: label || null },
      });
    }

    case "contactMessage":
      return msg(k, "text", `👤 Contato: ${contactLine(v)}`, { extra: { kind: "contact", phone: phoneFromVcard(v.vcard) } });
    case "contactsArrayMessage": {
      const list = (v.contacts || []) as Record<string, any>[];
      return msg(k, "text", `👤 Contatos:\n${list.map(contactLine).join("\n")}`, { extra: { kind: "contacts", count: list.length } });
    }

    case "pollCreationMessage":
    case "pollCreationMessageV2":
    case "pollCreationMessageV3": {
      const opts = ((v.options || []) as { optionName?: string }[]).map((o) => `• ${o.optionName}`).join("\n");
      return msg(k, "text", `📊 Enquete: ${v.name || ""}${opts ? `\n${opts}` : ""}`, { extra: { kind: "poll" } });
    }

    case "buttonsResponseMessage":
      return msg(k, "text", v.selectedDisplayText || v.selectedButtonId || null);
    case "templateButtonReplyMessage":
      return msg(k, "text", v.selectedDisplayText || v.selectedId || null);
    case "listResponseMessage":
      return msg(k, "text", v.title || v.singleSelectReply?.selectedRowId || null);
    case "interactiveResponseMessage":
      return msg(k, "text", v.body?.text || null);

    case "eventMessage":
      return msg(k, "text", `📅 Evento: ${v.name || ""}`, { extra: { kind: "event" } });
  }

  // Tipo novo/desconhecido: registra (para sabermos o que é), mas sem acionar a IA.
  return msg(k, "note", `[tipo de mensagem ainda não suportado: ${k}]`, { actionable: false, extra: { unsupported: true } });
}

/** Mensagens antigas gravadas pelo n8n como placeholder (sem o conteúdo original). */
export function isLegacyPlaceholder(text: string | null | undefined): boolean {
  return (text ?? "").trim() === LEGACY_UNSUPPORTED;
}
