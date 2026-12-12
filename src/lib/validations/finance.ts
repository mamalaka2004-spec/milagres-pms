import { z } from "zod";

// ===========================================================================
// Financeiro — validações (Fase 5, migration 027)
// Valores monetários chegam em R$ nos forms; as rotas convertem para cents.
// ===========================================================================

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

// ─── Contas bancárias ────────────────────────────────────────────────────────
export const bankAccountSchema = z.object({
  name: z.string().min(1, "Nome é obrigatório").max(80),
  type: z.enum(["corrente", "poupanca", "investimento", "caixa"]).default("corrente"),
  opening_balance: z.coerce.number().default(0),
  opening_balance_date: dateStr.optional().nullable(),
  is_active: z.boolean().default(true),
});
export type BankAccountInput = z.infer<typeof bankAccountSchema>;

export const bankAccountUpdateSchema = bankAccountSchema.partial();
export type BankAccountUpdateInput = z.infer<typeof bankAccountUpdateSchema>;

// ─── Centros de custo ────────────────────────────────────────────────────────
export const costCenterSchema = z.object({
  name: z.string().min(1, "Nome é obrigatório").max(80),
  description: z.string().max(500).optional().nullable(),
  is_active: z.boolean().default(true),
});
export type CostCenterInput = z.infer<typeof costCenterSchema>;

export const costCenterUpdateSchema = costCenterSchema.partial();
export type CostCenterUpdateInput = z.infer<typeof costCenterUpdateSchema>;

// ─── Categorias ──────────────────────────────────────────────────────────────
export const finCategorySchema = z.object({
  type: z.enum(["revenue", "expense"]),
  name: z.string().min(1, "Nome é obrigatório").max(80),
  parent_id: z.string().uuid().optional().nullable(),
  sort_order: z.coerce.number().int().min(0).max(10000).default(0),
  is_active: z.boolean().default(true),
});
export type FinCategoryInput = z.infer<typeof finCategorySchema>;

export const finCategoryUpdateSchema = finCategorySchema.partial();
export type FinCategoryUpdateInput = z.infer<typeof finCategoryUpdateSchema>;

// ─── Transações ──────────────────────────────────────────────────────────────
const transactionBase = z.object({
  type: z.enum(["revenue", "expense"]),
  status: z.enum(["pending", "paid", "canceled"]).default("pending"),
  date_ref: dateStr,
  date_due: dateStr.optional().nullable(),
  date_paid: dateStr.optional().nullable(),
  amount: z.coerce.number().gt(0, "Valor deve ser maior que zero"),
  description: z.string().min(1, "Descrição é obrigatória").max(300),
  counterparty: z.string().max(160).optional().nullable(),
  category_id: z.string().uuid().optional().nullable(),
  cost_center_id: z.string().uuid().optional().nullable(),
  bank_account_id: z.string().uuid().optional().nullable(),
  payment_method: z
    .enum(["pix", "credit_card", "debit_card", "bank_transfer", "boleto", "cash", "other"])
    .optional()
    .nullable(),
  recurrence: z
    .enum(["none", "daily", "weekly", "biweekly", "monthly", "quarterly", "semiannual", "yearly"])
    .default("none"),
  property_id: z.string().uuid().optional().nullable(),
  reservation_id: z.string().uuid().optional().nullable(),
  notes: z.string().max(2000).optional().nullable(),
  // v2
  channel: z.enum(["airbnb", "booking", "direto", "outro"]).optional().nullable(),
  planned_amount: z.coerce.number().min(0).optional().nullable(),
  penalty: z.coerce.number().min(0).optional().nullable(),
  tags: z.array(z.string().max(40)).max(20).optional(),
  parent_id: z.string().uuid().optional().nullable(),
  source: z.string().max(40).optional(),
  external_ref: z.string().max(120).optional().nullable(),
});

/** Repetição (recorrência) ou parcelamento criado junto com o lançamento. */
export const repeatSchema = z
  .object({
    kind: z.enum(["recurring", "installment"]),
    freq: z.enum(["day", "week", "month", "year"]).default("month"),
    interval_n: z.coerce.number().int().min(1).max(365).default(1),
    end_date: dateStr.optional().nullable(),
    occurrences: z.coerce.number().int().min(2).max(400).optional().nullable(),
    /** parcelamento: o valor informado é o total (divide) ou o de cada parcela */
    amount_is: z.enum(["total", "each"]).default("total"),
  })
  .refine((r) => r.kind !== "installment" || !!r.occurrences, {
    path: ["occurrences"],
    message: "Informe o número de parcelas",
  });

/** Deduções vinculadas a uma receita (taxa da OTA, comissão, imposto…). */
export const deductionSchema = z.object({
  description: z.string().min(1).max(160),
  amount: z.coerce.number().gt(0),
  category_id: z.string().uuid().optional().nullable(),
});

export const finTransactionSchema = transactionBase.extend({
  repeat: repeatSchema.optional().nullable(),
  deductions: z.array(deductionSchema).max(10).optional(),
});
export type FinTransactionInput = z.infer<typeof finTransactionSchema>;

export const finTransactionUpdateSchema = transactionBase.partial().extend({
  scope: z.enum(["this", "following", "all"]).optional(),
  deductions: z.array(deductionSchema.extend({ id: z.string().uuid().optional() })).max(10).optional(),
});
export type FinTransactionUpdateInput = z.infer<typeof finTransactionUpdateSchema>;

export const finBulkSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(500),
  action: z.enum(["pay", "unpay", "cancel", "delete", "set_category", "set_property", "set_account"]),
  date_paid: dateStr.optional(),
  bank_account_id: z.string().uuid().optional().nullable(),
  category_id: z.string().uuid().optional().nullable(),
  property_id: z.string().uuid().optional().nullable(),
});
export type FinBulkInput = z.infer<typeof finBulkSchema>;

/** amount (R$) → amount_cents e coerência status × date_paid (usado nas rotas). */
export function toTransactionRow(data: Partial<FinTransactionInput> & { scope?: unknown }) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { amount, planned_amount, penalty, repeat, deductions, scope, ...rest } = data as Record<string, unknown> & Partial<FinTransactionInput>;
  const row: Record<string, unknown> = { ...rest };
  if (amount !== undefined) row.amount_cents = Math.round(Number(amount) * 100);
  if (planned_amount !== undefined) row.planned_amount_cents = planned_amount === null ? null : Math.round(Number(planned_amount) * 100);
  if (penalty !== undefined) row.penalty_cents = penalty === null ? 0 : Math.round(Number(penalty) * 100);
  if (data.status === "paid" && !data.date_paid) {
    row.date_paid = new Date().toISOString().slice(0, 10);
  }
  if (data.status && data.status !== "paid") row.date_paid = null;
  return row;
}

// ─── Transferências ──────────────────────────────────────────────────────────
export const finTransferSchema = z
  .object({
    from_account_id: z.string().uuid({ message: "Selecione a conta de origem" }),
    to_account_id: z.string().uuid({ message: "Selecione a conta de destino" }),
    amount: z.coerce.number().gt(0, "Valor deve ser maior que zero"),
    date: dateStr,
    description: z.string().max(300).optional().default(""),
  })
  .refine((d) => d.from_account_id !== d.to_account_id, {
    path: ["to_account_id"],
    message: "Origem e destino devem ser contas diferentes",
  });
export type FinTransferInput = z.infer<typeof finTransferSchema>;
