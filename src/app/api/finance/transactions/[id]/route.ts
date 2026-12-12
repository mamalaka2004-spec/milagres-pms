import { NextRequest } from "next/server";
import { requireFullAccess, requireRole } from "@/lib/auth";
import { logActivity } from "@/lib/audit/log";
import { apiSuccess, apiError, apiUnauthorized, apiForbidden, apiNotFound, apiServerError } from "@/lib/api/response";
import { deleteTransactionV2, getTransaction, updateTransactionV2 } from "@/lib/db/queries/fin-v2";
import { finTransactionUpdateSchema, toTransactionRow } from "@/lib/validations/finance";
import type { SeriesScope } from "@/types/finance";

type Params = { params: Promise<{ id: string }> };

function handle(error: unknown) {
  if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
  if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
  return apiServerError(error);
}

export async function GET(_req: NextRequest, { params }: Params) {
  try {
    const user = await requireFullAccess();
    const { id } = await params;
    const tx = await getTransaction(user.company_id, id);
    if (!tx) return apiNotFound("Transação");
    return apiSuccess(tx);
  } catch (error) {
    return handle(error);
  }
}

export async function PATCH(req: NextRequest, { params }: Params) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const { id } = await params;
    const parsed = finTransactionUpdateSchema.safeParse(await req.json());
    if (!parsed.success) return apiError("Dados inválidos", 400, parsed.error.flatten());
    const scope = (parsed.data.scope || "this") as SeriesScope;
    const deductions = parsed.data.deductions?.map((d) => ({
      id: d.id,
      description: d.description,
      amount_cents: Math.round(d.amount * 100),
      category_id: d.category_id ?? null,
    }));
    const updated = await updateTransactionV2(user.company_id, id, toTransactionRow(parsed.data), scope, deductions);
    if (!updated) return apiNotFound("Transação");
    await logActivity({
      user,
      action: "fin_transaction.update",
      entityType: "fin_transaction",
      entityId: id,
      details: { description: updated.description, status: updated.status, scope },
    });
    return apiSuccess(updated);
  } catch (error) {
    return handle(error);
  }
}

export async function DELETE(req: NextRequest, { params }: Params) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const { id } = await params;
    const scope = (req.nextUrl.searchParams.get("scope") || "this") as SeriesScope;
    if (!["this", "following", "all"].includes(scope)) return apiError("Escopo inválido", 400);
    const removed = await deleteTransactionV2(user.company_id, id, scope);
    if (!removed) return apiNotFound("Transação");
    await logActivity({ user, action: "fin_transaction.delete", entityType: "fin_transaction", entityId: id, details: { scope, removed } });
    return apiSuccess({ id, removed });
  } catch (error) {
    return handle(error);
  }
}
