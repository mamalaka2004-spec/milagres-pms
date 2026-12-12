import { NextRequest } from "next/server";
import { requireRole } from "@/lib/auth";
import { apiSuccess, apiError, apiUnauthorized, apiForbidden, apiServerError } from "@/lib/api/response";
import { getDre } from "@/lib/db/queries/fin-v2";

const ymd = /^\d{4}-\d{2}-\d{2}$/;

export async function GET(req: NextRequest) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const sp = req.nextUrl.searchParams;
    const from = sp.get("from") || "";
    const to = sp.get("to") || "";
    if (!ymd.test(from) || !ymd.test(to) || from > to) return apiError("Período inválido", 400);
    const mode = sp.get("mode") === "property" ? "property" : "month";
    const regime = sp.get("regime") === "caixa" ? "caixa" : "competencia";
    const report = await getDre(user.company_id, {
      from,
      to,
      mode,
      regime,
      property_id: sp.get("property_id") || undefined,
    });
    return apiSuccess(report);
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
