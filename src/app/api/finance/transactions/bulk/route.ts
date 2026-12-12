import { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth";
import { logActivity } from "@/lib/audit/log";
import { apiSuccess, apiError, apiUnauthorized, apiForbidden, apiServerError } from "@/lib/api/response";
import { bulkTransactions } from "@/lib/db/queries/fin-v2";
import { finBulkSchema } from "@/lib/validations/finance";

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const parsed = finBulkSchema.safeParse(await req.json());
    if (!parsed.success) return apiError("Dados inválidos", 400, parsed.error.flatten());
    const count = await bulkTransactions(user.company_id, parsed.data);
    await logActivity({
      user,
      action: `fin_transaction.bulk_${parsed.data.action}`,
      entityType: "fin_transaction",
      details: { count, ids: parsed.data.ids.length },
    });
    return apiSuccess({ count });
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
