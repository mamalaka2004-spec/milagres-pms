/* eslint-disable @typescript-eslint/no-explicit-any */
import { requireRole } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { apiForbidden, apiNotFound, apiServerError, apiSuccess, apiUnauthorized } from "@/lib/api/response";
import { generateCampaignBatch } from "@/lib/reservas-ai/campaigns";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

/** Gera o próximo lote de mensagens da campanha (até 6). A tela chama de novo até acabar. Nada é enviado. */
export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const { id } = await params;
    const db = createAdminClient() as any;
    const { data: c } = await db.from("reengage_campaigns").select("company_id").eq("id", id).maybeSingle();
    if (!c) return apiNotFound("Campanha");
    if (c.company_id !== user.company_id) return apiForbidden();
    return apiSuccess(await generateCampaignBatch(id));
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
