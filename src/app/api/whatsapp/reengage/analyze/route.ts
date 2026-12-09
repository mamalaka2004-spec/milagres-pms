/* eslint-disable @typescript-eslint/no-explicit-any */
import { requireRole } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { apiForbidden, apiServerError, apiSuccess, apiUnauthorized } from "@/lib/api/response";
import { analyzeConversation, REENGAGE_RULES } from "@/lib/reservas-ai/reengage";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * Analisa o próximo lote de conversas candidatas (até 6 em paralelo). Não envia nada:
 * só cria sugestões para a equipe revisar. A tela chama de novo até acabar.
 */
export async function POST() {
  try {
    const user = await requireRole(["admin", "manager"]);
    const db = createAdminClient() as any;
    const { data: cands } = await db.rpc("reengage_candidates", { p_company: user.company_id, p_days: REENGAGE_RULES.periodDays, p_limit: 6 });
    const ids = ((cands ?? []) as any[]).map((c) => c.conversation_id as string);
    const results = await Promise.allSettled(ids.map((id) => analyzeConversation(id)));
    const failed = results.filter((r) => r.status === "rejected");
    for (const [i, r] of results.entries()) {
      if (r.status === "rejected") {
        console.error("[reengage] análise falhou", ids[i], r.reason);
        await db.from("reengage_items").upsert(
          { company_id: user.company_id, conversation_id: ids[i], status: "erro", error: String(r.reason).slice(0, 300), analyzed_at: new Date().toISOString() },
          { onConflict: "conversation_id" }
        );
      }
    }
    const { data: left } = await db.rpc("reengage_candidates", { p_company: user.company_id, p_days: REENGAGE_RULES.periodDays, p_limit: 1000 });
    return apiSuccess({ analyzed: ids.length - failed.length, failed: failed.length, remaining: (left ?? []).length });
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
