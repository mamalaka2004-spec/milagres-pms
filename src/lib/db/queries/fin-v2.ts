/* eslint-disable @typescript-eslint/no-explicit-any */
// ===========================================================================
// Financeiro v2 — query layer (migration 052)
//   • lançamentos com repetição (série) e parcelamento
//   • deduções vinculadas (taxa OTA, comissão) com parent_id
//   • edição/exclusão por escopo: só este · este e os próximos · todos
//   • ações em lote, contas a pagar/receber, painel e DRE
// Tabelas fora dos tipos gerados → `(db().from(...) as any)` (padrão do repo).
// ===========================================================================
import { createAdminClient } from "@/lib/supabase/admin";
import { loadUnits } from "@/lib/mcp/resolve";
import {
  addStep,
  diffDays,
  occurrenceDates,
  OPEN_SERIES_HORIZON_MONTHS,
  splitInstallments,
} from "@/lib/finance/series";
import { buildDre, monthLabel, monthsBetween, resultLine, type DreColumnsMode, type DreRegime } from "@/lib/finance/dre";
import { listBankAccountsWithBalances, listFinCategories } from "@/lib/db/queries/fin";
import type {
  DreReport,
  FinCategory,
  FinOverview,
  FinTransaction,
  SeriesScope,
} from "@/types/finance";
import { plannedCents } from "@/types/finance";
import type { FinBulkInput } from "@/lib/validations/finance";

function db() {
  return createAdminClient();
}

export const TX_SELECT_V2 = `
  *,
  category:fin_categories (id, name, parent_id),
  cost_center:cost_centers (id, name),
  bank_account:bank_accounts (id, name),
  property:properties (id, name)
`;

/**
 * Série e deduções (filhas) são buscadas à parte e anexadas em memória:
 * o embed self-join/fin_series via PostgREST falhava (PGRST200) em produção.
 */
async function attachRelations<T extends FinTransaction>(rows: T[]): Promise<T[]> {
  if (!rows.length) return rows;
  const ids = rows.map((r) => r.id);
  const seriesIds = Array.from(new Set(rows.map((r) => (r as any).series_id).filter(Boolean)));
  const [kidsRes, seriesRes] = await Promise.all([
    (db().from("fin_transactions") as any)
      .select("id, parent_id, amount_cents, description, category_id, status")
      .in("parent_id", ids),
    seriesIds.length
      ? (db().from("fin_series") as any)
          .select("id, kind, freq, interval_n, occurrences, end_date")
          .in("id", seriesIds)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (kidsRes.error) throw kidsRes.error;
  if (seriesRes.error) throw seriesRes.error;
  const kids = new Map<string, any[]>();
  for (const k of kidsRes.data || []) {
    const arr = kids.get(k.parent_id) || [];
    arr.push(k);
    kids.set(k.parent_id, arr);
  }
  const series = new Map<string, any>((seriesRes.data || []).map((s: any) => [s.id, s]));
  return rows.map((r) => ({
    ...r,
    children: kids.get(r.id) || [],
    series: (r as any).series_id ? series.get((r as any).series_id) ?? null : null,
  }));
}

const today = () => new Date().toISOString().slice(0, 10);

// ─── Imóveis com nome curto ──────────────────────────────────────────────────

export interface PropertyLabel {
  id: string;
  name: string;
  code: string;
}

/** Imóveis com o nome curto do guia (Kanui 201, Villa Green…), não o título do anúncio. */
export async function listPropertyLabels(companyId: string): Promise<PropertyLabel[]> {
  const units = await loadUnits(companyId, { includeInactive: true });
  return units
    .filter((u) => !/test/i.test(u.anuncio))
    .map((u) => ({ id: u.property_id, name: u.nome.replace(/^Duplex \((.+)\)$/, "Duplex $1"), code: u.codigo }))
    .sort((a, b) => a.name.localeCompare(b.name, "pt-BR"));
}

// ─── Listagem ────────────────────────────────────────────────────────────────

export interface FinListFilters {
  from?: string;
  to?: string;
  /** filtra por vencimento em vez de competência */
  date_field?: "ref" | "due" | "paid";
  type?: "revenue" | "expense";
  status?: "pending" | "paid" | "canceled" | "open" | "overdue";
  bank_account_id?: string;
  /** categoria e suas subcategorias */
  category_ids?: string[];
  cost_center_id?: string;
  property_id?: string; // "none" = sem imóvel
  channel?: string;
  series_id?: string;
  include_children?: boolean;
  q?: string;
  limit?: number;
}

export async function listTransactionsV2(companyId: string, f: FinListFilters = {}): Promise<FinTransaction[]> {
  const field = f.date_field === "due" ? "date_due" : f.date_field === "paid" ? "date_paid" : "date_ref";
  let q = (db().from("fin_transactions") as any)
    .select(TX_SELECT_V2)
    .eq("company_id", companyId)
    .order(field, { ascending: f.date_field === "due" })
    .order("created_at", { ascending: false })
    .limit(Math.min(f.limit ?? 1000, 3000));
  if (f.from) q = q.gte(field, f.from);
  if (f.to) q = q.lte(field, f.to);
  if (f.type) q = q.eq("type", f.type);
  if (f.status === "open") q = q.eq("status", "pending");
  else if (f.status === "overdue") q = q.eq("status", "pending").lt("date_due", today());
  else if (f.status) q = q.eq("status", f.status);
  if (f.bank_account_id) q = q.eq("bank_account_id", f.bank_account_id);
  if (f.category_ids?.length) q = q.in("category_id", f.category_ids);
  if (f.cost_center_id) q = q.eq("cost_center_id", f.cost_center_id);
  if (f.property_id === "none") q = q.is("property_id", null);
  else if (f.property_id) q = q.eq("property_id", f.property_id);
  if (f.channel) q = q.eq("channel", f.channel);
  if (f.series_id) q = q.eq("series_id", f.series_id);
  if (!f.include_children) q = q.is("parent_id", null);
  if (f.q) {
    const term = f.q.replace(/[%,()]/g, " ").trim();
    if (term) q = q.or(`description.ilike.%${term}%,counterparty.ilike.%${term}%,notes.ilike.%${term}%`);
  }
  const { data, error } = await q;
  if (error) throw error;
  return attachRelations((data as FinTransaction[]) || []);
}

export async function getTransaction(companyId: string, id: string): Promise<FinTransaction | null> {
  const { data, error } = await (db().from("fin_transactions") as any)
    .select(TX_SELECT_V2)
    .eq("company_id", companyId)
    .eq("id", id)
    .maybeSingle();
  if (error) throw error;
  if (!data) return null;
  const [withRel] = await attachRelations([data as FinTransaction]);
  return withRel;
}

// ─── Criação (com série e deduções) ──────────────────────────────────────────

export interface RepeatSpec {
  kind: "recurring" | "installment";
  freq: "day" | "week" | "month" | "year";
  interval_n: number;
  end_date?: string | null;
  occurrences?: number | null;
  amount_is?: "total" | "each";
}

export interface DeductionSpec {
  description: string;
  amount_cents: number;
  category_id?: string | null;
}

/** Campos que são copiados entre ocorrências de uma série (sem datas/status). */
const SERIES_FIELDS = [
  "type",
  "description",
  "counterparty",
  "category_id",
  "cost_center_id",
  "bank_account_id",
  "payment_method",
  "property_id",
  "notes",
  "channel",
  "tags",
] as const;

function pickTemplate(row: Record<string, unknown>) {
  const t: Record<string, unknown> = {};
  for (const k of SERIES_FIELDS) if (row[k] !== undefined) t[k] = row[k];
  t.amount_cents = row.amount_cents;
  if (row.planned_amount_cents !== undefined) t.planned_amount_cents = row.planned_amount_cents;
  return t;
}

async function insertDeductions(companyId: string, parent: any, deductions: DeductionSpec[], userId: string | null) {
  if (!deductions.length) return;
  const rows = deductions.map((d) => ({
    company_id: companyId,
    type: "expense",
    status: parent.status,
    date_ref: parent.date_ref,
    date_due: parent.date_due,
    date_paid: parent.date_paid,
    amount_cents: d.amount_cents,
    description: d.description,
    category_id: d.category_id ?? null,
    property_id: parent.property_id,
    bank_account_id: parent.bank_account_id,
    reservation_id: parent.reservation_id,
    channel: parent.channel,
    parent_id: parent.id,
    source: parent.source || "manual",
    created_by: userId,
  }));
  const { error } = await (db().from("fin_transactions") as any).insert(rows);
  if (error) throw error;
}

/**
 * Cria um lançamento. Com `repeat`, cria a série e já materializa as
 * ocorrências (série aberta: próximos 12 meses; as demais vão sendo criadas
 * sozinhas por `topUpSeries`). Com `deductions`, pendura as despesas na receita.
 */
export async function createTransactionV2(
  companyId: string,
  row: Record<string, any>,
  opts: { repeat?: RepeatSpec | null; deductions?: DeductionSpec[]; userId: string | null }
): Promise<FinTransaction> {
  const deductions = opts.deductions ?? [];
  const base = { company_id: companyId, created_by: opts.userId, ...row };

  if (!opts.repeat) {
    const { data, error } = await (db().from("fin_transactions") as any).insert(base).select("*").single();
    if (error) throw error;
    await insertDeductions(companyId, data, deductions, opts.userId);
    return (await getTransaction(companyId, data.id)) as FinTransaction;
  }

  const r = opts.repeat;
  const start = String(row.date_due || row.date_ref);
  const refOffset = diffDays(start, String(row.date_ref)); // competência relativa ao vencimento
  const isInstallment = r.kind === "installment";
  const count = isInstallment ? r.occurrences! : r.occurrences ?? null;
  const amounts =
    isInstallment && r.amount_is !== "each" ? splitInstallments(Number(row.amount_cents), count!) : null;
  const total = isInstallment
    ? r.amount_is === "each"
      ? Number(row.amount_cents) * count!
      : Number(row.amount_cents)
    : null;

  const { data: series, error: sErr } = await (db().from("fin_series") as any)
    .insert({
      company_id: companyId,
      kind: r.kind,
      freq: r.freq,
      interval_n: r.interval_n,
      start_date: start,
      end_date: isInstallment ? null : r.end_date ?? null,
      occurrences: count,
      total_cents: total,
      template: { ...pickTemplate(row), ref_offset_days: refOffset, deductions },
      created_by: opts.userId,
    })
    .select("*")
    .single();
  if (sErr) throw sErr;

  const dates = occurrenceDates({ freq: r.freq, interval_n: r.interval_n, start_date: start, end_date: series.end_date, occurrences: count });
  const rows = dates.map(({ index, date }) => {
    const first = index === 0;
    const amount = amounts ? amounts[index] : Number(row.amount_cents);
    const ref = refOffset ? addStep(date, "day", refOffset) : date;
    return {
      ...base,
      amount_cents: amount,
      planned_amount_cents: row.planned_amount_cents ?? null,
      date_due: date,
      date_ref: ref,
      status: first ? row.status : "pending",
      date_paid: first ? row.date_paid ?? null : null,
      penalty_cents: first ? row.penalty_cents ?? 0 : 0,
      series_id: series.id,
      series_index: index,
      installment_no: isInstallment ? index + 1 : null,
      installment_total: isInstallment ? count : null,
      recurrence: "none",
    };
  });
  const { data: inserted, error } = await (db().from("fin_transactions") as any).insert(rows).select("*");
  if (error) throw error;
  const sorted = ((inserted as any[]) || []).sort((a, b) => a.series_index - b.series_index);
  for (const tx of sorted) await insertDeductions(companyId, tx, deductions, opts.userId);
  const last = dates[dates.length - 1]?.date ?? start;
  await (db().from("fin_series") as any).update({ last_generated_date: last }).eq("id", series.id);
  return (await getTransaction(companyId, sorted[0].id)) as FinTransaction;
}

/**
 * Completa séries abertas (sem fim) até `horizon` (padrão: hoje + 12 meses).
 * Barato: só olha séries ativas cujo último lançamento está antes do horizonte.
 */
export async function topUpSeries(companyId: string, horizon?: string): Promise<number> {
  const hz = horizon ?? addStep(today(), "month", OPEN_SERIES_HORIZON_MONTHS);
  const { data: list, error } = await (db().from("fin_series") as any)
    .select("*")
    .eq("company_id", companyId)
    .eq("is_active", true)
    .eq("kind", "recurring")
    .lt("last_generated_date", hz)
    .limit(200);
  if (error) throw error;
  let created = 0;
  for (const s of (list as any[]) || []) {
    const { data: lastRow } = await (db().from("fin_transactions") as any)
      .select("series_index")
      .eq("series_id", s.id)
      .order("series_index", { ascending: false })
      .limit(1)
      .maybeSingle();
    const nextIndex = (lastRow?.series_index ?? -1) + 1;
    const dates = occurrenceDates(
      { freq: s.freq, interval_n: s.interval_n, start_date: s.start_date, end_date: s.end_date, occurrences: s.occurrences },
      nextIndex,
      hz
    );
    if (!dates.length) {
      await (db().from("fin_series") as any).update({ last_generated_date: hz }).eq("id", s.id);
      continue;
    }
    const tpl = { ...(s.template || {}) };
    const offset = Number(tpl.ref_offset_days || 0);
    const deductions = (tpl.deductions || []) as DeductionSpec[];
    delete tpl.ref_offset_days;
    delete tpl.deductions;
    const rows = dates.map(({ index, date }) => ({
      ...tpl,
      company_id: companyId,
      status: "pending",
      date_due: date,
      date_ref: offset ? addStep(date, "day", offset) : date,
      series_id: s.id,
      series_index: index,
      created_by: s.created_by,
    }));
    const { data: inserted, error: iErr } = await (db().from("fin_transactions") as any).insert(rows).select("*");
    if (iErr) throw iErr;
    for (const tx of (inserted as any[]) || []) await insertDeductions(companyId, tx, deductions, s.created_by);
    created += rows.length;
    await (db().from("fin_series") as any)
      .update({ last_generated_date: dates[dates.length - 1].date })
      .eq("id", s.id);
  }
  return created;
}

// ─── Edição / exclusão por escopo ────────────────────────────────────────────

/** Campos que podem ser propagados para outras ocorrências (nunca datas/status). */
const PROPAGATE = [...SERIES_FIELDS, "amount_cents", "planned_amount_cents"] as const;

export async function updateTransactionV2(
  companyId: string,
  id: string,
  row: Record<string, any>,
  scope: SeriesScope = "this",
  deductions?: Array<DeductionSpec & { id?: string }>
): Promise<FinTransaction | null> {
  const current = await getTransaction(companyId, id);
  if (!current) return null;

  const { error } = await (db().from("fin_transactions") as any)
    .update(row)
    .eq("id", id)
    .eq("company_id", companyId);
  if (error) throw error;

  if (current.series_id && scope !== "this") {
    const prop: Record<string, unknown> = {};
    for (const k of PROPAGATE) if (row[k] !== undefined) prop[k] = row[k];
    // parcelas: não espalhar o valor de uma parcela para as outras
    if (current.installment_total) delete prop.amount_cents;
    if (Object.keys(prop).length) {
      let q = (db().from("fin_transactions") as any)
        .update(prop)
        .eq("company_id", companyId)
        .eq("series_id", current.series_id)
        .neq("id", id);
      if (scope === "following") q = q.gt("series_index", current.series_index ?? 0);
      const { error: e2 } = await q;
      if (e2) throw e2;
      // ocorrências futuras (ainda não criadas) usam o novo modelo
      const { data: s } = await (db().from("fin_series") as any).select("template").eq("id", current.series_id).maybeSingle();
      if (s) {
        await (db().from("fin_series") as any)
          .update({ template: { ...(s.template || {}), ...prop } })
          .eq("id", current.series_id);
      }
    }
  }

  if (deductions) await replaceDeductions(companyId, id, deductions);
  // deduções acompanham status/datas/imóvel/conta da receita
  const sync: Record<string, unknown> = {};
  for (const k of ["status", "date_ref", "date_due", "date_paid", "property_id", "bank_account_id", "channel"]) {
    if (row[k] !== undefined) sync[k] = row[k];
  }
  if (Object.keys(sync).length) {
    await (db().from("fin_transactions") as any).update(sync).eq("company_id", companyId).eq("parent_id", id);
  }
  return getTransaction(companyId, id);
}

async function replaceDeductions(companyId: string, parentId: string, list: Array<DeductionSpec & { id?: string }>) {
  const parent = await getTransaction(companyId, parentId);
  if (!parent) return;
  const keep = list.filter((d) => d.id).map((d) => d.id!) as string[];
  let del = (db().from("fin_transactions") as any).delete().eq("company_id", companyId).eq("parent_id", parentId);
  if (keep.length) del = del.not("id", "in", `(${keep.join(",")})`);
  const { error } = await del;
  if (error) throw error;
  for (const d of list.filter((x) => x.id)) {
    await (db().from("fin_transactions") as any)
      .update({ description: d.description, amount_cents: d.amount_cents, category_id: d.category_id ?? null })
      .eq("id", d.id)
      .eq("company_id", companyId);
  }
  await insertDeductions(
    companyId,
    parent,
    list.filter((x) => !x.id),
    parent.created_by
  );
}

export async function deleteTransactionV2(companyId: string, id: string, scope: SeriesScope = "this"): Promise<number> {
  const current = await getTransaction(companyId, id);
  if (!current) return 0;
  if (!current.series_id || scope === "this") {
    const { error, count } = await (db().from("fin_transactions") as any)
      .delete({ count: "exact" })
      .eq("id", id)
      .eq("company_id", companyId);
    if (error) throw error;
    return count ?? 0;
  }
  let q = (db().from("fin_transactions") as any)
    .delete({ count: "exact" })
    .eq("company_id", companyId)
    .eq("series_id", current.series_id)
    .is("parent_id", null);
  if (scope === "following") q = q.gte("series_index", current.series_index ?? 0);
  const { error, count } = await q;
  if (error) throw error;
  // encerra a série para não recriar o que foi apagado
  if (scope === "all") {
    await (db().from("fin_series") as any).update({ is_active: false }).eq("id", current.series_id);
  } else {
    const prev = current.date_due ? addStep(current.date_due, "day", -1) : null;
    await (db().from("fin_series") as any)
      .update({ end_date: prev, occurrences: current.series_index || null, is_active: (current.series_index ?? 0) > 0 })
      .eq("id", current.series_id);
  }
  return count ?? 0;
}

// ─── Lote ────────────────────────────────────────────────────────────────────

export async function bulkTransactions(companyId: string, input: FinBulkInput): Promise<number> {
  const ids = input.ids;
  const client = db() as any;
  const base = () => client.from("fin_transactions");
  let res: any;
  switch (input.action) {
    case "pay": {
      const patch: Record<string, unknown> = { status: "paid", date_paid: input.date_paid || today() };
      if (input.bank_account_id) patch.bank_account_id = input.bank_account_id;
      res = await base().update(patch, { count: "exact" }).eq("company_id", companyId).in("id", ids);
      await base().update({ status: "paid", date_paid: patch.date_paid }).eq("company_id", companyId).in("parent_id", ids);
      break;
    }
    case "unpay":
      res = await base().update({ status: "pending", date_paid: null }, { count: "exact" }).eq("company_id", companyId).in("id", ids);
      await base().update({ status: "pending", date_paid: null }).eq("company_id", companyId).in("parent_id", ids);
      break;
    case "cancel":
      res = await base().update({ status: "canceled", date_paid: null }, { count: "exact" }).eq("company_id", companyId).in("id", ids);
      await base().update({ status: "canceled", date_paid: null }).eq("company_id", companyId).in("parent_id", ids);
      break;
    case "delete":
      res = await base().delete({ count: "exact" }).eq("company_id", companyId).in("id", ids);
      break;
    case "set_category":
      res = await base().update({ category_id: input.category_id ?? null }, { count: "exact" }).eq("company_id", companyId).in("id", ids);
      break;
    case "set_property":
      res = await base().update({ property_id: input.property_id ?? null }, { count: "exact" }).eq("company_id", companyId).in("id", ids);
      await base().update({ property_id: input.property_id ?? null }).eq("company_id", companyId).in("parent_id", ids);
      break;
    case "set_account":
      res = await base().update({ bank_account_id: input.bank_account_id ?? null }, { count: "exact" }).eq("company_id", companyId).in("id", ids);
      break;
  }
  if (res?.error) throw res.error;
  return res?.count ?? 0;
}

// ─── DRE ─────────────────────────────────────────────────────────────────────

export interface DreParams {
  from: string; // YYYY-MM-DD
  to: string;
  property_id?: string; // "none" = sem imóvel (empresa)
  mode: DreColumnsMode;
  regime: DreRegime;
}

async function fetchTxRange(companyId: string, from: string, to: string, regime: DreRegime, propertyId?: string) {
  let q = (db().from("fin_transactions") as any)
    .select("id, type, status, amount_cents, planned_amount_cents, penalty_cents, date_ref, date_due, date_paid, category_id, property_id, parent_id")
    .eq("company_id", companyId)
    .neq("status", "canceled")
    .limit(20000);
  if (regime === "competencia") q = q.gte("date_ref", from).lte("date_ref", to);
  else
    q = q.or(
      `and(date_paid.gte.${from},date_paid.lte.${to}),and(date_paid.is.null,date_due.gte.${from},date_due.lte.${to}),and(date_paid.is.null,date_due.is.null,date_ref.gte.${from},date_ref.lte.${to})`
    );
  if (propertyId === "none") q = q.is("property_id", null);
  else if (propertyId) q = q.eq("property_id", propertyId);
  const { data, error } = await q;
  if (error) throw error;
  return (data as any[]) || [];
}

export async function getDre(companyId: string, p: DreParams): Promise<DreReport> {
  const [txs, categories, props] = await Promise.all([
    fetchTxRange(companyId, p.from, p.to, p.regime, p.property_id),
    listFinCategories(companyId),
    listPropertyLabels(companyId),
  ]);

  let columns: Array<{ key: string; label: string }>;
  if (p.mode === "month") {
    columns = monthsBetween(p.from, p.to).map((m) => ({ key: m, label: monthLabel(m) }));
  } else {
    const used = new Set(txs.map((t) => t.property_id || "_none"));
    columns = props.filter((pp) => used.has(pp.id)).map((pp) => ({ key: pp.id, label: pp.name }));
    if (used.has("_none")) columns.push({ key: "_none", label: "Geral (sem imóvel)" });
  }

  const lines = buildDre(txs, categories as FinCategory[], columns, p.mode, p.regime);
  const penalty = txs.reduce((s, t) => s + (t.penalty_cents || 0), 0);

  let owners: DreReport["owners"] = [];
  if (p.property_id && p.property_id !== "none") {
    const { data: own } = await (db().from("property_ownership") as any)
      .select("owner_id, share_percentage, is_active, owner:owners (id, full_name)")
      .eq("property_id", p.property_id)
      .eq("is_active", true);
    const res = resultLine(lines);
    owners = ((own as any[]) || []).map((o) => {
      const share = Number(o.share_percentage) / 100;
      return {
        owner_id: o.owner_id,
        name: o.owner?.full_name || "Sócio",
        share: Number(o.share_percentage),
        booked: Math.round((res?.total.booked ?? 0) * share),
        paid: Math.round((res?.total.paid ?? 0) * share),
        planned: Math.round((res?.total.planned ?? 0) * share),
      };
    });
  }
  return { columns, lines, owners, penalty_cents: penalty, regime: p.regime };
}

// ─── Painel ──────────────────────────────────────────────────────────────────

function ym(d: string) {
  return d.slice(0, 7);
}

export async function getOverview(companyId: string, monthKey?: string): Promise<FinOverview> {
  await topUpSeries(companyId).catch(() => 0);
  const now = today();
  const mk = monthKey || ym(now);
  const start6 = addStep(`${mk}-01`, "month", -5);
  const end = addStep(`${mk}-01`, "month", 1);
  const endMonth = addStep(end, "day", -1);
  const in30 = addStep(now, "day", 30);

  const client = db() as any;
  const [accounts, categories, props, rangeRes, openRes] = await Promise.all([
    listBankAccountsWithBalances(companyId),
    listFinCategories(companyId),
    listPropertyLabels(companyId),
    client
      .from("fin_transactions")
      .select("type, status, amount_cents, planned_amount_cents, date_ref, category_id, property_id")
      .eq("company_id", companyId)
      .neq("status", "canceled")
      .gte("date_ref", start6)
      .lte("date_ref", endMonth)
      .limit(20000),
    client
      .from("fin_transactions")
      .select(TX_SELECT_V2)
      .eq("company_id", companyId)
      .eq("status", "pending")
      .is("parent_id", null)
      .order("date_due", { ascending: true, nullsFirst: false })
      .limit(2000),
  ]);
  if (rangeRes.error) throw rangeRes.error;
  if (openRes.error) throw openRes.error;

  const months = monthsBetween(start6, endMonth).map((m) => ({ month: m, revenue_planned: 0, revenue_actual: 0, expense_planned: 0, expense_actual: 0 }));
  const mIdx = new Map(months.map((m, i) => [m.month, i]));
  const catById = new Map((categories as FinCategory[]).map((c) => [c.id, c]));
  const topMap = new Map<string, number>();
  const propMap = new Map<string, { revenue: number; expense: number }>();
  for (const t of (rangeRes.data as any[]) || []) {
    const i = mIdx.get(ym(t.date_ref));
    if (i === undefined) continue;
    const m = months[i];
    const planned = plannedCents(t);
    const actual = t.status === "paid" ? t.amount_cents : 0;
    if (t.type === "revenue") {
      m.revenue_planned += planned;
      m.revenue_actual += actual;
    } else {
      m.expense_planned += planned;
      m.expense_actual += actual;
    }
    if (ym(t.date_ref) === mk) {
      if (t.type === "expense") {
        const cat = t.category_id ? catById.get(t.category_id) : undefined;
        const name = cat?.name || "Sem categoria";
        topMap.set(name, (topMap.get(name) || 0) + t.amount_cents);
      }
      const key = t.property_id || "_none";
      const pm = propMap.get(key) || { revenue: 0, expense: 0 };
      if (t.type === "revenue") pm.revenue += t.amount_cents;
      else pm.expense += t.amount_cents;
      propMap.set(key, pm);
    }
  }

  let receivable = 0;
  let payable = 0;
  let overdueIn = 0;
  let overdueOut = 0;
  const open = (openRes.data as FinTransaction[]) || [];
  for (const t of open) {
    const overdue = !!t.date_due && t.date_due < now;
    if (t.type === "revenue") {
      receivable += t.amount_cents;
      if (overdue) overdueIn += t.amount_cents;
    } else {
      payable += t.amount_cents;
      if (overdue) overdueOut += t.amount_cents;
    }
  }
  const upcoming = open.filter((t) => !t.date_due || t.date_due <= in30).slice(0, 12);
  const cur = months.find((m) => m.month === mk)!;
  const propName = new Map(props.map((p) => [p.id, p.name]));

  return {
    balance_cents: accounts.reduce((s, a) => s + a.current_balance_cents, 0),
    receivable_cents: receivable,
    payable_cents: payable,
    overdue_receivable_cents: overdueIn,
    overdue_payable_cents: overdueOut,
    month: {
      key: mk,
      revenue_actual: cur?.revenue_actual ?? 0,
      expense_actual: cur?.expense_actual ?? 0,
      revenue_planned: cur?.revenue_planned ?? 0,
      expense_planned: cur?.expense_planned ?? 0,
    },
    months,
    upcoming,
    top_expenses: Array.from(topMap.entries())
      .map(([name, cents]) => ({ name, cents }))
      .sort((a, b) => b.cents - a.cents)
      .slice(0, 8),
    by_property: Array.from(propMap.entries())
      .map(([id, v]) => ({
        property_id: id === "_none" ? null : id,
        name: id === "_none" ? "Geral" : propName.get(id) || "Imóvel",
        revenue: v.revenue,
        expense: v.expense,
        result: v.revenue - v.expense,
      }))
      .sort((a, b) => b.result - a.result),
  };
}
