import { NextRequest } from "next/server";
import { requireFullAccess } from "@/lib/auth";
import { apiSuccess, apiUnauthorized, apiForbidden, apiServerError } from "@/lib/api/response";
import { getOverview } from "@/lib/db/queries/fin-v2";

export async function GET(req: NextRequest) {
  try {
    const user = await requireFullAccess();
    const month = req.nextUrl.searchParams.get("month");
    return apiSuccess(await getOverview(user.company_id, month && /^\d{4}-\d{2}$/.test(month) ? month : undefined));
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
