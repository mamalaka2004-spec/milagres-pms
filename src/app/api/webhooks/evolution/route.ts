/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { processInbound, type InboundResult, type LineRow } from "@/lib/whatsapp/inbound";
import { applyMessageStatus } from "@/lib/whatsapp/status";
import { isLidJid, phoneFromKey } from "@/lib/whatsapp/evolution";
import { apiSuccess, apiError, apiServerError } from "@/lib/api/response";

/**
 * Webhook DIRETO da Evolution (sem n8n). Configure na instância:
 *   URL:     https://milagres-pms.vercel.app/api/webhooks/evolution?secret=<EVOLUTION_WEBHOOK_SECRET>
 *   (EVOLUTION_WEBHOOK_SECRET é um segredo só desta rota; se não existir, vale o WHATSAPP_WEBHOOK_SECRET)
 *   Eventos: MESSAGES_UPSERT, MESSAGES_UPDATE, CONNECTION_UPDATE
 *   "Webhook by events": desligado · "Base64": desligado
 *
 * A linha é encontrada pelo nome da instância (`whatsapp_lines.provider_instance`).
 * Responde 200 mesmo para eventos ignorados, para a Evolution não reenviar.
 */
export const maxDuration = 60;

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

function normEvent(e: unknown): string {
  return String(e || "").toLowerCase().replace(/_/g, ".");
}

function asList<T>(d: T | T[] | null | undefined): T[] {
  if (!d) return [];
  return Array.isArray(d) ? d : [d];
}

const SKIP_JID = /@(g\.us|broadcast|newsletter)$/i;

/**
 * Telefone do contato. Contatos "@lid" foram gravados (pelo n8n) com os dígitos do LID;
 * quando a Evolution também manda o telefone real, usamos a conversa que já existir
 * (real ou LID) para não duplicar o histórico.
 */
async function resolveContactPhone(line: LineRow, key: Record<string, any>): Promise<string | null> {
  const remoteJid = String(key.remoteJid || "");
  const real = phoneFromKey(key);
  const lidDigits = isLidJid(remoteJid) ? remoteJid.replace(/@.*$/, "").replace(/\D/g, "") : null;
  const lid = lidDigits ? `+${lidDigits}` : null;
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

function toDate(ts: unknown): Date | null {
  const n = typeof ts === "string" ? Number(ts) : typeof ts === "number" ? ts : (ts as any)?.low;
  if (!n || !Number.isFinite(n)) return null;
  return new Date(n < 1e12 ? n * 1000 : n);
}

export async function POST(request: NextRequest) {
  try {
    const accepted = [process.env.EVOLUTION_WEBHOOK_SECRET, process.env.WHATSAPP_WEBHOOK_SECRET].filter(
      (v): v is string => !!v && v.length >= 16,
    );
    if (accepted.length === 0) return apiError("Webhook not configured", 503);
    const provided = request.nextUrl.searchParams.get("secret") || request.headers.get("x-webhook-secret") || "";
    if (!accepted.some((exp) => safeEqual(provided, exp))) return apiError("Forbidden", 403);

    const body = (await request.json().catch(() => null)) as Record<string, any> | null;
    if (!body) return apiError("JSON inválido", 400);
    const event = normEvent(body.event);
    const instance = String(body.instance || "");

    const db = createAdminClient();
    const { data: lineRows } = await (db.from("whatsapp_lines") as any)
      .select("*")
      .eq("provider_instance", instance)
      .limit(2);
    const lines = (lineRows as LineRow[]) || [];
    if (lines.length !== 1) {
      console.warn(`[evolution-webhook] instância sem linha única: "${instance}" (${lines.length})`);
      return apiSuccess({ ignored: "instância não cadastrada" });
    }
    const line = lines[0];
    if (!line.is_active) return apiSuccess({ ignored: "linha inativa" });

    if (event === "connection.update") {
      // Rastro para diagnosticar quedas/reconexões da instância (logs da Vercel).
      console.warn(`[evolution-webhook] conexão ${instance}: ${body.data?.state ?? "?"} (motivo ${body.data?.statusReason ?? "-"})`);
      return apiSuccess({ ok: true, state: body.data?.state ?? null });
    }

    if (event === "messages.update") {
      const out: unknown[] = [];
      for (const u of asList<any>(body.data)) {
        const id = u?.keyId || u?.key?.id || u?.messageId;
        const status = u?.status || u?.update?.status;
        if (!id || !status) continue;
        out.push(await applyMessageStatus(String(id), String(status)));
      }
      return apiSuccess({ ok: true, updates: out.length });
    }

    if (event !== "messages.upsert") return apiSuccess({ ignored: `evento ${event || "?"}` });

    const results: InboundResult[] = [];
    for (const m of asList<any>(body.data)) {
      const key = (m?.key || {}) as Record<string, any>;
      const remoteJid = String(key.remoteJid || "");
      if (!key.id || !remoteJid || SKIP_JID.test(remoteJid)) continue;
      const contactPhone = await resolveContactPhone(line, key);
      if (!contactPhone) continue;
      const fromMe = key.fromMe === true;
      results.push(
        await processInbound(line, {
          contactPhone,
          contactName: fromMe ? null : (m.pushName as string | null) ?? null,
          fromMe,
          externalId: String(key.id),
          sentAt: toDate(m.messageTimestamp),
          raw: (m.message as Record<string, any>) ?? null,
          rawType: (m.messageType as string) ?? null,
        }),
      );
    }
    return apiSuccess({ ok: true, results });
  } catch (error) {
    return apiServerError(error);
  }
}
