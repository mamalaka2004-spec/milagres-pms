/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { apiError, apiServerError, apiSuccess } from "@/lib/api/response";
import { processFollowup, processReply, resumeDue } from "@/lib/reservas-ai/control";

/**
 * Worker da IA de Reservas — chamado a cada minuto pelo pg_cron do Supabase
 * (mesmo segredo do worker de campanhas). Faz, nesta ordem: retomadas vencidas,
 * respostas agendadas e follow-ups. Cada item é reivindicado com claim atômico.
 */
export const maxDuration = 60;
export const dynamic = "force-dynamic";

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function POST(request: NextRequest) {
  try {
    const db = createAdminClient();
    const { data: cfg } = await (db.from("campaign_engine_config") as any).select("worker_secret").limit(1).maybeSingle();
    const expected = process.env.CAMPAIGN_WORKER_SECRET || cfg?.worker_secret;
    if (!expected) return apiError("Worker secret not configured", 503);
    if (!safeEqual(request.headers.get("x-worker-secret") || "", expected)) return apiError("Forbidden", 403);

    const started = Date.now();
    const log: Record<string, string> = {};
    const resumed = await resumeDue();

    const { data: replies } = await (db as any).rpc("ai_claim_due_replies", { p_limit: 4 });
    for (const id of (replies ?? []) as string[]) {
      if (Date.now() - started > 40_000) {
        // Sem tempo: devolve para o próximo minuto.
        await (db.from("whatsapp_conversations") as any).update({ ai_reply_due_at: new Date().toISOString() }).eq("id", id);
        continue;
      }
      try {
        log[id] = await processReply(id);
      } catch (e) {
        console.error("[ai-tick] resposta falhou", id, e);
        log[id] = `erro: ${e instanceof Error ? e.message : e}`;
      }
    }

    if (Date.now() - started < 35_000) {
      const { data: fus } = await (db as any).rpc("ai_claim_due_followups", { p_limit: 2 });
      for (const id of (fus ?? []) as string[]) {
        try {
          log[`fu:${id}`] = await processFollowup(id);
        } catch (e) {
          console.error("[ai-tick] follow-up falhou", id, e);
          log[`fu:${id}`] = `erro: ${e instanceof Error ? e.message : e}`;
        }
      }
    }
    if (Object.keys(log).length || resumed) console.log("[ai-tick]", JSON.stringify({ resumed, ...log }));
    return apiSuccess({ resumed, processed: log });
  } catch (error) {
    return apiServerError(error);
  }
}
