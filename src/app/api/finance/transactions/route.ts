import { NextRequest } from "next/server";
import { requireFullAccess, requireRole } from "@/lib/auth";
import { logActivity } from "@/lib/audit/log";
import { apiSuccess, apiError, apiUnauthorized, apiForbidden, apiServerError } from "@/lib/api/response";
import { listFinCategories } from "@/lib/db/queries/fin";
import { createTransactionV2, listTransactionsV2, topUpSeries, type FinListFilters } from "@/lib/db/queries/fin-v2";
import { finTransactionSchema, toTransactionRow } from "@/lib/validations/finance";

export async function GET(req: NextRequest) {
  try {
    const user = await requireFullAccess();
    const sp = req.nextUrl.searchParams;
    const pick = (key: string) => sp.get(key) || undefined;
    await topUpSeries(user.company_id).catch(() => 0);

    let category_ids: string[] | undefined;
    const cat = pick("category_id");
    if (cat) {
      const cats = await listFinCategories(user.company_id);
      category_ids = [cat, ...cats.filter((c) => c.parent_id === cat).map((c) => c.id)];
    }
    const filters: FinListFilters = {
      from: pick("from"),
      to: pick("to"),
      date_field: (pick("date_field") as FinListFilters["date_field"]) || undefined,
      type: (pick("type") as FinListFilters["type"]) || undefined,
      status: (pick("status") as FinListFilters["status"]) || undefined,
      bank_account_id: pick("bank_account_id"),
      category_ids,
      cost_center_id: pick("cost_center_id"),
      property_id: pick("property_id"),
      channel: pick("channel"),
      series_id: pick("series_id"),
      include_children: sp.get("include_children") === "1",
      q: pick("q"),
      limit: sp.get("limit") ? Number(sp.get("limit")) : undefined,
    };
    return apiSuccess(await listTransactionsV2(user.company_id, filters));
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}

export async function POST(req: NextRequest) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const parsed = finTransactionSchema.safeParse(await req.json());
    if (!parsed.success) return apiError("Dados inválidos", 400, parsed.error.flatten());
    const { repeat, deductions } = parsed.data;
    const tx = await createTransactionV2(user.company_id, toTransactionRow(parsed.data), {
      userId: user.id,
      repeat: repeat ?? null,
      deductions: (deductions ?? []).map((d) => ({
        description: d.description,
        amount_cents: Math.round(d.amount * 100),
        category_id: d.category_id ?? null,
      })),
    });
    await logActivity({
      user,
      action: "fin_transaction.create",
      entityType: "fin_transaction",
      entityId: tx.id,
      details: {
        type: tx.type,
        amount_cents: tx.amount_cents,
        description: tx.description,
        ...(repeat ? { repeat: `${repeat.kind}:${repeat.freq}x${repeat.interval_n}` } : {}),
      },
    });
    return apiSuccess(tx);
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
