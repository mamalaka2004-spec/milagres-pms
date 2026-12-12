// ===========================================================================
// Financeiro — tipos (Fase 5, migration 027)
// Contas bancárias · centros de custo · categorias · transações · transferências
// ===========================================================================

export type FinTransactionType = "revenue" | "expense";
export type FinTransactionStatus = "pending" | "paid" | "canceled";
export type FinPaymentMethod =
  | "pix"
  | "credit_card"
  | "debit_card"
  | "bank_transfer"
  | "boleto"
  | "cash"
  | "other";
export type FinRecurrence =
  | "none"
  | "daily"
  | "weekly"
  | "biweekly"
  | "monthly"
  | "quarterly"
  | "semiannual"
  | "yearly";
export type FinChannel = "airbnb" | "booking" | "direto" | "outro";
export type FinSeriesKind = "recurring" | "installment";
export type FinFreq = "day" | "week" | "month" | "year";
export type DreGroup =
  | "receita_bruta"
  | "deducoes"
  | "custos_operacionais"
  | "comissoes"
  | "despesas_adm"
  | "outras_receitas"
  | "despesas_financeiras"
  | "investimentos"
  | "repasses"
  | "outras_despesas";
export type BankAccountType = "corrente" | "poupanca" | "investimento" | "caixa";

export interface BankAccount {
  id: string;
  company_id: string;
  name: string;
  type: BankAccountType;
  opening_balance_cents: number;
  opening_balance_date: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

/** Conta com saldo atual computado (saldo inicial + pagas + transferências). */
export interface BankAccountWithBalance extends BankAccount {
  current_balance_cents: number;
}

export interface CostCenter {
  id: string;
  company_id: string;
  name: string;
  description: string | null;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface FinCategory {
  id: string;
  company_id: string;
  type: FinTransactionType;
  name: string;
  parent_id: string | null;
  sort_order: number;
  is_active: boolean;
  dre_group: DreGroup | null;
  created_at: string;
  updated_at: string;
}

export interface FinTransaction {
  id: string;
  company_id: string;
  type: FinTransactionType;
  status: FinTransactionStatus;
  date_ref: string;
  date_due: string | null;
  date_paid: string | null;
  amount_cents: number;
  description: string;
  counterparty: string | null;
  category_id: string | null;
  cost_center_id: string | null;
  bank_account_id: string | null;
  payment_method: FinPaymentMethod | null;
  recurrence: FinRecurrence;
  property_id: string | null;
  reservation_id: string | null;
  notes: string | null;
  legacy_entry_id: string | null;
  // v2 (migration 052)
  series_id: string | null;
  series_index: number | null;
  installment_no: number | null;
  installment_total: number | null;
  parent_id: string | null;
  channel: FinChannel | null;
  planned_amount_cents: number | null;
  penalty_cents: number;
  source: string;
  external_ref: string | null;
  tags: string[];
  created_by: string | null;
  created_at: string;
  updated_at: string;
  // joins populados pela query layer
  category?: { id: string; name: string; parent_id: string | null } | null;
  /** deduções vinculadas (taxa OTA, comissão) quando é uma receita-pai */
  children?: Array<Pick<FinTransaction, "id" | "amount_cents" | "description" | "category_id" | "status">>;
  series?: { id: string; kind: FinSeriesKind; freq: FinFreq; interval_n: number; occurrences: number | null; end_date: string | null } | null;
  cost_center?: { id: string; name: string } | null;
  bank_account?: { id: string; name: string } | null;
  property?: { id: string; name: string } | null;
}

export interface FinTransfer {
  id: string;
  company_id: string;
  from_account_id: string;
  to_account_id: string;
  amount_cents: number;
  date: string;
  description: string;
  created_by: string | null;
  created_at: string;
  // joins populados pela query layer
  from_account?: { id: string; name: string } | null;
  to_account?: { id: string; name: string } | null;
}

export interface CashFlowMonth {
  month: string; // YYYY-MM
  revenue_cents: number;
  expense_cents: number;
  net_cents: number;
}

export interface CashFlowReport {
  balances: BankAccountWithBalance[];
  total_balance_cents: number;
  months: CashFlowMonth[];
  /** pendentes (não pagas, não canceladas) */
  pending_in_cents: number;
  pending_out_cents: number;
  /** parcela dos pendentes já vencida (date_due < hoje) */
  overdue_in_cents: number;
  overdue_out_cents: number;
}

// ─── Labels (pt-BR) ──────────────────────────────────────────────────────────

export const FIN_TYPE_LABELS: Record<FinTransactionType, string> = {
  revenue: "Entrada",
  expense: "Saída",
};

export const FIN_STATUS_LABELS: Record<FinTransactionStatus, string> = {
  pending: "Pendente",
  paid: "Pago",
  canceled: "Cancelado",
};

export const FIN_METHOD_LABELS: Record<FinPaymentMethod, string> = {
  pix: "PIX",
  credit_card: "Cartão de crédito",
  debit_card: "Cartão de débito",
  bank_transfer: "Transferência",
  boleto: "Boleto",
  cash: "Dinheiro",
  other: "Outro",
};

export const FIN_RECURRENCE_LABELS: Record<FinRecurrence, string> = {
  none: "Não repete",
  daily: "Diária",
  weekly: "Semanal",
  biweekly: "Quinzenal",
  monthly: "Mensal",
  quarterly: "Trimestral",
  semiannual: "Semestral",
  yearly: "Anual",
};

export const BANK_ACCOUNT_TYPE_LABELS: Record<BankAccountType, string> = {
  corrente: "Conta corrente",
  poupanca: "Poupança",
  investimento: "Investimento",
  caixa: "Caixa (dinheiro)",
};

/** Vencida = pendente com vencimento anterior a hoje (derivado, não persiste). */
export function isOverdue(t: Pick<FinTransaction, "status" | "date_due">): boolean {
  if (t.status !== "pending" || !t.date_due) return false;
  return t.date_due < new Date().toISOString().slice(0, 10);
}

export const FIN_CHANNEL_LABELS: Record<FinChannel, string> = {
  airbnb: "Airbnb",
  booking: "Booking",
  direto: "Direto",
  outro: "Outro",
};

export const FIN_FREQ_LABELS: Record<FinFreq, { one: string; many: string }> = {
  day: { one: "dia", many: "dias" },
  week: { one: "semana", many: "semanas" },
  month: { one: "mês", many: "meses" },
  year: { one: "ano", many: "anos" },
};

export const DRE_GROUP_LABELS: Record<DreGroup, string> = {
  receita_bruta: "Receita bruta",
  deducoes: "Deduções (OTA, impostos, taxas)",
  custos_operacionais: "Custos operacionais",
  comissoes: "Comissões e bonificações",
  despesas_adm: "Despesas administrativas",
  outras_receitas: "Outras receitas",
  despesas_financeiras: "Despesas financeiras",
  investimentos: "Investimentos e melhorias",
  repasses: "Repasses e distribuições",
  outras_despesas: "Outras despesas",
};

/** Escopo de edição/exclusão em séries recorrentes ou parceladas. */
export type SeriesScope = "this" | "following" | "all";

/** Valor previsto: planned_amount_cents quando definido, senão o próprio valor. */
export function plannedCents(t: Pick<FinTransaction, "planned_amount_cents" | "amount_cents">): number {
  return t.planned_amount_cents ?? t.amount_cents;
}

// ─── DRE ─────────────────────────────────────────────────────────────────────

export interface DreLine {
  key: string;                 // dre_group ou "cat:<id>"
  label: string;
  kind: "group" | "category" | "total";
  group?: DreGroup;
  sign: 1 | -1;                // +receita / −despesa na soma do resultado
  /** valores por coluna (mês YYYY-MM ou property_id) */
  values: Record<string, DreCell>;
  total: DreCell;
  children?: DreLine[];
}

/** planned = previsto · booked = lançado (competência, pago ou não) · paid = realizado (pago/recebido) */
export interface DreCell {
  planned: number;
  booked: number;
  paid: number;
}

export interface DreReport {
  columns: Array<{ key: string; label: string }>;
  lines: DreLine[];
  /** participação por sócio quando filtrado por imóvel */
  owners: Array<{ owner_id: string; name: string; share: number; booked: number; paid: number; planned: number }>;
  penalty_cents: number;       // encargos fora do imóvel (PF)
  regime: "competencia" | "caixa";
}

export interface FinOverview {
  balance_cents: number;
  receivable_cents: number;
  payable_cents: number;
  overdue_receivable_cents: number;
  overdue_payable_cents: number;
  month: { key: string; revenue_actual: number; expense_actual: number; revenue_planned: number; expense_planned: number };
  months: Array<{ month: string; revenue_planned: number; revenue_actual: number; expense_planned: number; expense_actual: number }>;
  upcoming: FinTransaction[];
  top_expenses: Array<{ name: string; cents: number }>;
  by_property: Array<{ property_id: string | null; name: string; revenue: number; expense: number; result: number }>;
}
