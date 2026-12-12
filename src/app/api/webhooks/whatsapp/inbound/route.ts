import { NextRequest } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { processInbound, type LineRow } from "@/lib/whatsapp/inbound";
import { inboundWebhookSchema } from "@/lib/validations/whatsapp";
import { apiSuccess, apiError, apiServerError } from "@/lib/api/response";
import { timingSafeEqual } from "node:crypto";

/**
 * Entrada LEGADA via n8n (payload já normalizado). O caminho recomendado agora é o
 * webhook direto da Evolution em /api/webhooks/evolution — ver docs/whatsapp-chat.md.
 * Se o n8n enviar `raw_message` (data.message da Evolution), o PMS decodifica sozinho.
 */
export const maxDuration = 60;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

export async function POST(request: NextRequest) {
  try {
    const expected = process.env.WHATSAPP_WEBHOOK_SECRET;
    if (!expected) return apiError("Webhook not configured", 503);
    const provided = request.headers.get("x-webhook-secret") || "";
    if (!safeEqual(provided, expected)) return apiError("Forbidden", 403);

    const body = await request.json();
    const validation = inboundWebhookSchema.safeParse(body);
    if (!validation.success) return apiError("Validation failed", 400, validation.error.flatten());
    const payload = validation.data;
    const linePhone = payload.line_phone.startsWith("+") ? payload.line_phone : `+${payload.line_phone}`;
    const contactPhone = payload.contact_phone.startsWith("+") ? payload.contact_phone : `+${payload.contact_phone}`;

    // Cada número pertence a um único tenant; se houver mais de um, recusa em vez de adivinhar.
    const supabase = createAdminClient();
    const { data: lineRows, error: lineErr } = await supabase
      .from("whatsapp_lines")
      .select("*")
      .eq("phone", linePhone)
      .limit(2);
    if (lineErr) throw lineErr;
    const lines = (lineRows as LineRow[]) || [];
    if (lines.length === 0) return apiError("Line not registered", 404);
    if (lines.length > 1) return apiError("Ambiguous line — phone in multiple tenants", 409);
    const line = lines[0];
    if (!line.is_active) return apiError("Line is inactive", 410);

    const result = await processInbound(line, {
      contactPhone,
      contactName: payload.contact_name ?? null,
      fromMe: payload.from_me === true,
      externalId: payload.external_id ?? null,
      sentAt: payload.timestamp ? new Date(payload.timestamp) : null,
      raw: payload.raw_message ?? null,
      rawType: payload.raw_type ?? null,
      text: payload.text ?? null,
      messageType: payload.message_type,
      mediaUrl: payload.media_url ?? null,
      mediaMimeType: payload.media_mime_type ?? null,
      fileName: payload.file_name ?? null,
    });

    return apiSuccess(result);
  } catch (error) {
    return apiServerError(error);
  }
}
