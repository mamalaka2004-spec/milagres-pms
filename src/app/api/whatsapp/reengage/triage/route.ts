/* eslint-disable @typescript-eslint/no-explicit-any */
import { requireRole } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { apiForbidden, apiServerError, apiSuccess, apiUnauthorized } from "@/lib/api/response";
import { triageItem } from "@/lib/reservas-ai/reengage";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * Revisa o próximo lote das conversas "sem oportunidade" (até 6 em paralelo): separa
 * quem ficou sem vaga, leads de venda e quem já se hospedou. Não envia nada.
 */
export async function POST() {
  try {
    const user = await requireRole(["admin", "manager"]);
    const db = createAdminClient() as any;
    const { data: batch } = await db
      .from("reengage_items")
      .select("id")
      .eq("company_id", user.company_id)
      .eq("status", "sem_oportunidade")
      .is("triado_at", null)
      .limit(6);
    const ids = ((batch ?? []) as any[]).map((r) => r.id as string);
    const results = await Promise.allSettled(ids.map((id) => triageItem(id)));
    for (const [i, r] of results.entries()) {
      if (r.status === "rejected") {
        console.error("[reengage] triagem falhou", ids[i], r.reason);
        await db.from("reengage_items").update({ triado_at: new Date().toISOString() }).eq("id", ids[i]);
      }
    }
    const { count } = await db
      .from("reengage_items")
      .select("id", { count: "exact", head: true })
      .eq("company_id", user.company_id)
      .eq("status", "sem_oportunidade")
      .is("triado_at", null);
    return apiSuccess({ done: ids.length, results: results.map((r) => (r.status === "fulfilled" ? r.value : "erro")), remaining: count ?? 0 });
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
