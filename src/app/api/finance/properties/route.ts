import { requireFullAccess } from "@/lib/auth";
import { apiSuccess, apiUnauthorized, apiForbidden, apiServerError } from "@/lib/api/response";
import { listPropertyLabels } from "@/lib/db/queries/fin-v2";

/** Imóveis com nome curto (Kanui 201, Villa Green…) para os seletores do financeiro. */
export async function GET() {
  try {
    const user = await requireFullAccess();
    return apiSuccess(await listPropertyLabels(user.company_id));
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
