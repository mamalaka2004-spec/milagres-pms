import { NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { applyMessageStatus } from "@/lib/whatsapp/status";
import { apiSuccess, apiError, apiServerError } from "@/lib/api/response";

/**
 * Eventos de status de mensagem da Evolution (MESSAGES_UPDATE), via n8n.
 * Autenticado por x-webhook-secret (mesmo segredo do inbound).
 *
 * Aceita o status já mapeado (delivered|read) ou o cru da Evolution
 * (SERVER_ACK|DELIVERY_ACK|READ|PLAYED). Atualiza whatsapp_messages e, quando
 * a mensagem é de campanha, os timestamps/contadores de campaign_messages,
 * campaign_recipients e campaigns.
 */
const statusSchema = z.object({
  external_id: z.string().min(4).max(200),
  status: z.string().min(2).max(30),
});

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

    const parsed = statusSchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return apiError("Payload inválido", 400, parsed.error.flatten());
    const { external_id } = parsed.data;

    const result = await applyMessageStatus(external_id, parsed.data.status);
    if ("unknown" in result) return apiError(`Status desconhecido: ${parsed.data.status}`, 400);
    if ("ignored" in result) return apiSuccess({ ignored: true });
    return apiSuccess(result);
  } catch (error) {
    return apiServerError(error);
  }
}
