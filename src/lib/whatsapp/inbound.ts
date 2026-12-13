/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Processamento de uma mensagem que chegou no WhatsApp (de um contato, ou enviada
 * pelo celular da própria linha). Compartilhado por:
 *  - /api/webhooks/evolution            (webhook direto da Evolution, payload cru)
 *  - /api/webhooks/uazapi               (webhook direto da uazapi, convertido para o envelope do WhatsApp)
 *  - /api/webhooks/whatsapp/inbound     (legado, via n8n, payload já normalizado)
 *
 * Reações, mensagens apagadas e editadas NÃO viram mensagem nova (alteram a original)
 * e nunca acionam a IA. Placeholders "[mensagem não suportada]" do n8n antigo também
 * não acionam a IA nem notificam a equipe.
 */
import { after } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { appendMessage, findOrCreateConversation } from "@/lib/db/queries/whatsapp";
import { isOutsideBusinessHours } from "@/lib/whatsapp/auth";
import { handleCampaignInbound } from "@/lib/campaigns/inbound";
import { maybePauseOnHumanReply } from "@/lib/whatsapp/human-takeover";
import { markReengageReply } from "@/lib/reservas-ai/reengage";
import { isAiEcho, pmsAgentForLine, registerHumanMessage, runDueReplies, scheduleReply } from "@/lib/reservas-ai/control";
import { createNotification } from "@/lib/notifications/create";
import { rehostInboundMediaDetailed } from "@/lib/whatsapp/media";
import { uazTokenFor } from "@/lib/whatsapp/uazapi";
import { decodeWaMessage, isLegacyPlaceholder, LEGACY_UNSUPPORTED, type DecodedEvent } from "@/lib/whatsapp/decode";
import { LAG_RESTART_S, restartOnLag } from "@/lib/whatsapp/watchdog";
import type { Database, WaMessageType } from "@/types/database";

export type LineRow = Database["public"]["Tables"]["whatsapp_lines"]["Row"];

/** Acima disso (segundos entre o envio no WhatsApp e a chegada no PMS) registramos atraso. */
const LAG_WARN_S = 300;

export interface InboundInput {
  contactPhone: string; // E.164 com "+" (ou dígitos do @lid com "+")
  contactName?: string | null;
  fromMe: boolean;
  externalId?: string | null;
  /** Hora real do envio no WhatsApp. */
  sentAt?: Date | null;
  /** Envelope `message` cru do WhatsApp. Quando presente, é a fonte da verdade. */
  raw?: Record<string, any> | null;
  rawType?: string | null;
  /** Campos já normalizados (n8n legado), usados quando não há `raw`. */
  text?: string | null;
  messageType?: WaMessageType;
  mediaUrl?: string | null;
  mediaMimeType?: string | null;
  fileName?: string | null;
}

export type InboundResult = {
  conversation_id: string | null;
  message_id: string | null;
  event: DecodedEvent["kind"];
  wa_type?: string;
  human_took_over?: boolean;
  ai_should_respond?: boolean;
  came_from_campaign?: boolean;
  campaign_opt_out?: boolean;
  ai_echo?: boolean;
  ignored?: string;
  lag_s?: number | null;
};

function legacyDecode(input: InboundInput): DecodedEvent {
  if (isLegacyPlaceholder(input.text)) {
    return {
      kind: "message",
      waType: "desconhecido (n8n)",
      text: LEGACY_UNSUPPORTED,
      messageType: "note",
      mediaMimeType: null,
      fileName: null,
      actionable: false,
      extra: { unsupported: true },
    };
  }
  return {
    kind: "message",
    waType: input.rawType || "n8n",
    text: input.text ?? null,
    messageType: input.messageType ?? "text",
    mediaMimeType: input.mediaMimeType ?? null,
    fileName: input.fileName ?? null,
    actionable: true,
  };
}

async function findTarget(conversationId: string, externalId: string) {
  const db = createAdminClient();
  const { data } = await (db.from("whatsapp_messages") as any)
    .select("id, text, metadata")
    .eq("conversation_id", conversationId)
    .eq("external_id", externalId)
    .maybeSingle();
  return data as { id: string; text: string | null; metadata: Record<string, any> | null } | null;
}

async function patchMetadata(id: string, current: Record<string, any> | null, patch: Record<string, any>, extra: Record<string, unknown> = {}) {
  const db = createAdminClient();
  await (db.from("whatsapp_messages") as any)
    .update({ metadata: { ...(current ?? {}), ...patch }, ...extra })
    .eq("id", id);
}

export async function processInbound(line: LineRow, input: InboundInput): Promise<InboundResult> {
  const supabase = createAdminClient();
  const fromMe = input.fromMe === true;
  const decoded = input.raw ? decodeWaMessage(input.raw, input.rawType) : legacyDecode(input);
  const lagS = input.sentAt ? Math.round((Date.now() - input.sentAt.getTime()) / 1000) : null;
  if (lagS != null && lagS > LAG_WARN_S) {
    console.warn(`[inbound] atraso de ${lagS}s na linha ${line.provider_instance} (${decoded.waType}, ${input.externalId ?? "sem id"})`);
  }
  if (lagS != null && lagS > LAG_RESTART_S) {
    // Sessão da Evolution travada entregando em lote: reinicia para destravar o resto da fila.
    after(() => restartOnLag(line, lagS).catch((e) => console.error("[inbound] vigia falhou:", e)));
  }

  if (decoded.kind === "ignore") {
    return { conversation_id: null, message_id: null, event: "ignore", wa_type: decoded.waType, ignored: decoded.reason, lag_s: lagS };
  }

  const conv = await findOrCreateConversation({
    companyId: line.company_id,
    lineId: line.id,
    contactPhone: input.contactPhone,
    contactName: fromMe ? null : input.contactName ?? null,
  });

  // ── Reação / apagar / editar: altera a mensagem original, sem IA e sem notificação.
  if (decoded.kind === "reaction" || decoded.kind === "revoke" || decoded.kind === "edit") {
    const target = await findTarget(conv.id, decoded.targetId);
    if (!target) {
      return { conversation_id: conv.id, message_id: null, event: decoded.kind, wa_type: decoded.waType, ignored: "mensagem original não encontrada", lag_s: lagS };
    }
    const meta = target.metadata ?? {};
    const by = fromMe ? "equipe" : "contato";
    const at = (input.sentAt ?? new Date()).toISOString();
    if (decoded.kind === "reaction") {
      const others = ((meta.reactions as { by: string }[] | undefined) ?? []).filter((r) => r.by !== by);
      const reactions = decoded.emoji ? [...others, { emoji: decoded.emoji, by, at }] : others; // emoji vazio = removeu
      await patchMetadata(target.id, meta, { reactions });
    } else if (decoded.kind === "revoke") {
      await patchMetadata(target.id, meta, { deleted: true, deleted_by: by, deleted_at: at });
    } else {
      await patchMetadata(
        target.id,
        meta,
        { edited: true, edited_at: at, original_text: meta.original_text ?? target.text },
        { text: decoded.text },
      );
    }
    return { conversation_id: conv.id, message_id: target.id, event: decoded.kind, wa_type: decoded.waType, lag_s: lagS };
  }

  // ── Mensagem de verdade.
  let mediaUrl = input.mediaUrl ?? null;
  let mediaMime = decoded.mediaMimeType ?? input.mediaMimeType ?? null;
  let fileName = decoded.fileName ?? input.fileName ?? null;
  let mediaRehostError: string | null = null;
  const isMedia = ["image", "audio", "video", "document"].includes(decoded.messageType);
  const canRehost =
    (line.provider === "evolution" && !!line.provider_instance) || (line.provider === "uazapi" && !!uazTokenFor(line));
  if (isMedia && input.externalId && canRehost) {
    // A mídia chega como URL criptografada do CDN do WhatsApp: baixa já decifrada pelo
    // provedor (Evolution ou uazapi) e regrava no nosso storage (R2) para aparecer no chat.
    const rehosted = await rehostInboundMediaDetailed({
      externalId: input.externalId,
      conversationId: conv.id,
      instance: line.provider_instance || undefined,
      apiKey: (line.provider === "uazapi" ? uazTokenFor(line) : line.provider_token) || undefined,
      provider: line.provider,
    });
    if ("error" in rehosted) {
      mediaRehostError = rehosted.error;
    } else {
      mediaUrl = rehosted.url;
      mediaMime = rehosted.mime || mediaMime;
      fileName = rehosted.fileName || fileName;
    }
  }

  const pmsAi = await pmsAgentForLine(line.company_id, line.id);

  // Eco da própria IA chegando antes do external_id ser gravado: não duplica nem pausa.
  if (fromMe && pmsAi && (await isAiEcho(conv.id, decoded.text, input.externalId))) {
    return { conversation_id: conv.id, message_id: null, event: "message", wa_type: decoded.waType, ai_echo: true, ai_should_respond: false, human_took_over: false };
  }

  const metadata: Record<string, unknown> = { wa_type: decoded.waType, ...(decoded.extra ?? {}) };
  if (input.sentAt) metadata.wa_sent_at = input.sentAt.toISOString();
  if (lagS != null) metadata.lag_s = lagS;
  if (mediaRehostError) metadata.media_rehost_error = mediaRehostError;

  const message = await appendMessage({
    conversationId: conv.id,
    direction: fromMe ? "outbound" : "inbound",
    sender: fromMe ? "agent" : "guest",
    text: decoded.text,
    messageType: decoded.messageType,
    mediaUrl,
    mediaMimeType: mediaMime,
    fileName,
    externalId: input.externalId ?? null,
    status: fromMe ? "sent" : undefined,
    bumpUnread: !fromMe && decoded.actionable,
    metadata: metadata as any,
  });

  // Figurinha e tipo desconhecido ficam registrados, mas não pausam/acionam nada.
  if (!decoded.actionable) {
    return { conversation_id: conv.id, message_id: message.id, event: "message", wa_type: decoded.waType, ai_should_respond: false, human_took_over: false, lag_s: lagS };
  }

  // Takeover humano: alguém do time respondeu direto pelo WhatsApp → pausa a IA.
  let humanTookOver = false;
  if (fromMe && pmsAi) {
    const isOwn = message.sender === "ai" || (message.metadata as { campaign_id?: string } | null)?.campaign_id;
    if (!isOwn) {
      try {
        await registerHumanMessage(conv.id, pmsAi.behavior);
        humanTookOver = conv.ai_active === true;
      } catch (e) {
        console.error("[inbound] registro de humano falhou:", e);
      }
    }
  } else if (fromMe) {
    try {
      humanTookOver = await maybePauseOnHumanReply({
        companyId: line.company_id,
        conversationId: conv.id,
        contactPhone: input.contactPhone,
        aiActive: conv.ai_active === true,
        message,
      });
    } catch (e) {
      console.error("[inbound] human-takeover check failed:", e);
    }
  }

  // Resposta de destinatário de campanha: para a cadência e trata opt-out.
  let cameFromCampaign = false;
  let campaignOptOut = false;
  if (!fromMe) {
    try {
      const res = await handleCampaignInbound({
        companyId: line.company_id,
        conversationId: conv.id,
        contactPhone: input.contactPhone,
        text: decoded.text,
        line: { provider_instance: line.provider_instance, provider_token: line.provider_token },
      });
      cameFromCampaign = res.cameFromCampaign;
      campaignOptOut = res.optedOut;
    } catch (e) {
      console.error("[inbound] campaign handling failed:", e);
    }
  }

  if (!fromMe) {
    const who = input.contactName?.trim() || input.contactPhone;
    const preview = decoded.text?.trim() || (isMedia ? `[${decoded.messageType}]` : "Nova mensagem");
    await createNotification({
      companyId: line.company_id,
      type: "whatsapp.message",
      title: `Nova mensagem de ${who}`,
      body: preview.length > 120 ? `${preview.slice(0, 117)}…` : preview,
      entityType: "whatsapp_conversation",
      entityId: conv.id,
      link: "/conversations",
    });
  }

  const { data: companyRow } = await supabase.from("companies").select("ai_enabled").eq("id", line.company_id).maybeSingle();
  const aiMasterEnabled = (companyRow as { ai_enabled?: boolean } | null)?.ai_enabled === true;

  // IA de Reservas do PMS: agenda a resposta (o worker ai-tick responde).
  if (pmsAi && !fromMe) await markReengageReply(conv.id).catch(() => null);
  if (pmsAi && !fromMe && !campaignOptOut && aiMasterEnabled && line.ai_enabled && conv.ai_active && conv.status === "open") {
    try {
      const due = await scheduleReply(conv, pmsAi.behavior);
      if (due - Date.now() <= 20_000) {
        after(async () => {
          await new Promise((r) => setTimeout(r, Math.max(0, due - Date.now()) + 800));
          await runDueReplies(2, 25_000);
        });
      }
    } catch (e) {
      console.error("[inbound] agendar resposta da IA falhou:", e);
    }
  }

  // Linhas sem agente do PMS (fluxo antigo): o n8n decide chamar /api/whatsapp/ai-reply.
  const aiShouldRespond =
    !pmsAi &&
    !fromMe &&
    !campaignOptOut &&
    aiMasterEnabled &&
    line.ai_enabled &&
    conv.ai_active &&
    conv.status === "open" &&
    (isOutsideBusinessHours(line.business_hours) || cameFromCampaign);

  return {
    conversation_id: conv.id,
    message_id: message.id,
    event: "message",
    wa_type: decoded.waType,
    human_took_over: humanTookOver,
    ai_should_respond: aiShouldRespond,
    came_from_campaign: cameFromCampaign,
    campaign_opt_out: campaignOptOut,
    lag_s: lagS,
  };
}
