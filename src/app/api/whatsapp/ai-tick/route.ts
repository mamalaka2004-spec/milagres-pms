/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { apiError, apiServerError, apiSuccess } from "@/lib/api/response";
import { processFollowup, resumeDue, runDueReplies } from "@/lib/reservas-ai/control";
import { sendDueReengage, sendDueReminder } from "@/lib/reservas-ai/reengage";
import { watchdogTick } from "@/lib/whatsapp/watchdog";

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

    // Vigia da entrega do WhatsApp: reinicia a instância se ela parou de entregar mensagens.
    try {
      const w = await watchdogTick();
      if (w) log.vigia = w;
    } catch (e) {
      console.error("[ai-tick] vigia falhou", e);
    }

    Object.assign(log, await runDueReplies(4, 40_000));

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
    // Reengajamento aprovado pela equipe: no máximo um por minuto (o agendamento já espaça 3 a 8 min).
    if (Date.now() - started < 45_000) {
      try {
        const r = await sendDueReengage();
        if (r) log.reengajar = r;
        else {
          const l = await sendDueReminder();
          if (l) log.lembrete = l;
        }
      } catch (e) {
        console.error("[ai-tick] reengajamento falhou", e);
      }
    }
    if (Object.keys(log).length || resumed) console.log("[ai-tick]", JSON.stringify({ resumed, ...log }));
    return apiSuccess({ resumed, processed: log });
  } catch (error) {
    return apiServerError(error);
  }
}
