"use client";

// ===========================================================================
// Financeiro v2 — utilitários de UI compartilhados (contexto, dinheiro, chips)
// ===========================================================================

import { createContext, useContext, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import type {
  BankAccountWithBalance,
  CostCenter,
  FinCategory,
  FinTransaction,
  FinTransactionType,
} from "@/types/finance";

export interface PropertyLabel {
  id: string;
  name: string;
  code?: string;
}

export interface NewTxPreset {
  type?: FinTransactionType;
  property_id?: string | null;
  category_id?: string | null;
  date_ref?: string;
}

export interface FinanceCtx {
  accounts: BankAccountWithBalance[];
  costCenters: CostCenter[];
  categories: FinCategory[];
  properties: PropertyLabel[];
  /** muda a cada mutação — as abas recarregam ao perceber a mudança */
  version: number;
  bump: () => void;
  openNew: (preset?: NewTxPreset) => void;
  openEdit: (tx: FinTransaction) => void;
  openDuplicate: (tx: FinTransaction) => void;
  canEdit: boolean;
}

export const FinanceContext = createContext<FinanceCtx | null>(null);

export function useFinance(): FinanceCtx {
  const ctx = useContext(FinanceContext);
  if (!ctx) throw new Error("useFinance fora do FinanceContext");
  return ctx;
}

// ─── Dinheiro ────────────────────────────────────────────────────────────────

/** "1.234,56" · "1234,56" · "1234.56" · "R$ 99" → 1234.56 (null se inválido). */
export function parseMoney(raw: string): number | null {
  const s = raw.replace(/[^\d.,-]/g, "").trim();
  if (!s) return null;
  let norm = s;
  if (s.includes(",")) norm = s.replace(/\./g, "").replace(",", ".");
  else if ((s.match(/\./g) || []).length > 1) norm = s.replace(/\./g, "");
  else if (/\.\d{3}$/.test(s)) norm = s.replace(".", "");
  const n = Number(norm);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
}

export function moneyInput(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "";
  return (cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

export function brl(cents: number, opts: { sign?: boolean; compact?: boolean } = {}): string {
  const v = cents / 100;
  if (opts.compact && Math.abs(v) >= 10000) {
    return `${opts.sign && v > 0 ? "+" : ""}R$ ${(v / 1000).toLocaleString("pt-BR", { maximumFractionDigits: 1 })}k`;
  }
  const s = v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  return opts.sign && v > 0 ? `+${s}` : s;
}

// ─── Datas ───────────────────────────────────────────────────────────────────

export const todayYmd = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

export function monthRange(ym: string): { from: string; to: string } {
  const [y, m] = ym.split("-").map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${ym}-01`, to: `${ym}-${String(last).padStart(2, "0")}` };
}

export function shiftMonth(ym: string, n: number): string {
  const [y, m] = ym.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

const MONTHS = ["janeiro", "fevereiro", "março", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
export function monthName(ym: string, short = false): string {
  const m = MONTHS[Number(ym.slice(5, 7)) - 1];
  return `${short ? m.slice(0, 3) : m[0].toUpperCase() + m.slice(1)} ${short ? ym.slice(2, 4) : ym.slice(0, 4)}`;
}

export function shortDate(ymd: string | null | undefined): string {
  if (!ymd) return "—";
  return `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}`;
}

export function fullDate(ymd: string | null | undefined): string {
  if (!ymd) return "—";
  return `${ymd.slice(8, 10)}/${ymd.slice(5, 7)}/${ymd.slice(0, 4)}`;
}

// ─── Categorias ──────────────────────────────────────────────────────────────

export function categoryPath(categories: FinCategory[], id: string | null | undefined): string {
  if (!id) return "";
  const c = categories.find((x) => x.id === id);
  if (!c) return "";
  const p = c.parent_id ? categories.find((x) => x.id === c.parent_id) : null;
  return p ? `${p.name} › ${c.name}` : c.name;
}

/** <optgroup> por categoria-pai, só ativas (mantém a atual mesmo se inativa). */
export function CategoryOptions({ categories, type, keepId }: { categories: FinCategory[]; type: FinTransactionType; keepId?: string | null }) {
  const parents = categories
    .filter((c) => c.type === type && !c.parent_id && (c.is_active || c.id === keepId))
    .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name));
  return (
    <>
      {parents.map((p) => {
        const kids = categories
          .filter((c) => c.parent_id === p.id && (c.is_active || c.id === keepId))
          .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name));
        if (!kids.length) return <option key={p.id} value={p.id}>{p.name}</option>;
        return (
          <optgroup key={p.id} label={p.name}>
            <option value={p.id}>{p.name} (geral)</option>
            {kids.map((k) => (
              <option key={k.id} value={k.id}>{k.name}</option>
            ))}
          </optgroup>
        );
      })}
    </>
  );
}

// ─── Componentes pequenos ────────────────────────────────────────────────────

export const inputCls =
  "w-full h-10 px-3 rounded-lg border border-gray-200 bg-white text-sm text-gray-900 focus:outline-none focus:border-brand-400 focus:ring-2 focus:ring-brand-400/15 disabled:bg-gray-50";
export const labelCls = "block text-[11px] font-semibold text-gray-500 uppercase tracking-wider mb-1.5";

export function Chip({
  active,
  onClick,
  children,
  tone = "brand",
  className,
}: {
  active?: boolean;
  onClick?: () => void;
  children: ReactNode;
  tone?: "brand" | "green" | "red";
  className?: string;
}) {
  const on =
    tone === "green"
      ? "bg-green-600 text-white border-green-600"
      : tone === "red"
        ? "bg-rose-600 text-white border-rose-600"
        : "bg-brand-500 text-white border-brand-500";
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={!!active}
      className={cn(
        "inline-flex items-center gap-1.5 h-8 px-3 rounded-full border text-xs font-semibold transition-colors whitespace-nowrap",
        active ? on : "bg-white text-gray-600 border-gray-200 hover:border-gray-300 hover:bg-gray-50",
        className
      )}
    >
      {children}
    </button>
  );
}

export function MonthStepper({ value, onChange, className }: { value: string; onChange: (ym: string) => void; className?: string }) {
  return (
    <div className={cn("inline-flex items-center rounded-lg border border-gray-200 bg-white h-9", className)}>
      <button type="button" onClick={() => onChange(shiftMonth(value, -1))} className="h-full px-2 text-gray-500 hover:text-gray-900" aria-label="Mês anterior">
        <ChevronLeft size={16} />
      </button>
      <span className="px-2 text-sm font-semibold text-gray-800 min-w-[120px] text-center">{monthName(value)}</span>
      <button type="button" onClick={() => onChange(shiftMonth(value, 1))} className="h-full px-2 text-gray-500 hover:text-gray-900" aria-label="Próximo mês">
        <ChevronRight size={16} />
      </button>
    </div>
  );
}

export function StatusPill({ tx, onToggle, disabled }: { tx: Pick<FinTransaction, "status" | "date_due" | "type">; onToggle?: () => void; disabled?: boolean }) {
  const overdue = tx.status === "pending" && !!tx.date_due && tx.date_due < todayYmd();
  const label =
    tx.status === "paid" ? (tx.type === "revenue" ? "Recebido" : "Pago") : tx.status === "canceled" ? "Cancelado" : overdue ? "Vencido" : "Pendente";
  const cls =
    tx.status === "paid"
      ? "bg-green-50 text-green-700 border-green-200"
      : tx.status === "canceled"
        ? "bg-gray-100 text-gray-500 border-gray-200 line-through"
        : overdue
          ? "bg-rose-50 text-rose-700 border-rose-200"
          : "bg-amber-50 text-amber-700 border-amber-200";
  return (
    <button
      type="button"
      onClick={onToggle}
      disabled={disabled || !onToggle || tx.status === "canceled"}
      title={onToggle && tx.status !== "canceled" ? (tx.status === "paid" ? "Voltar para pendente" : "Marcar como pago") : undefined}
      className={cn(
        "inline-flex items-center gap-1 h-6 px-2 rounded-full border text-[11px] font-semibold whitespace-nowrap transition",
        cls,
        onToggle && tx.status !== "canceled" && "hover:brightness-95 cursor-pointer"
      )}
    >
      <span className={cn("w-1.5 h-1.5 rounded-full", tx.status === "paid" ? "bg-green-500" : overdue ? "bg-rose-500" : tx.status === "canceled" ? "bg-gray-400" : "bg-amber-500")} />
      {label}
    </button>
  );
}

export function Kpi({ label, value, hint, tone = "neutral", onClick }: { label: string; value: string; hint?: ReactNode; tone?: "neutral" | "green" | "red" | "amber"; onClick?: () => void }) {
  const color = tone === "green" ? "text-green-700" : tone === "red" ? "text-rose-700" : tone === "amber" ? "text-amber-700" : "text-gray-900";
  const Comp = onClick ? "button" : "div";
  return (
    <Comp
      onClick={onClick}
      className={cn("text-left bg-white rounded-xl border border-gray-200 shadow-sm p-4 min-w-0", onClick && "hover:shadow-card hover:border-gray-300 transition")}
    >
      <p className="text-[11px] font-semibold text-gray-500 uppercase tracking-wider">{label}</p>
      <p className={cn("mt-1 text-xl lg:text-2xl font-bold font-mono tracking-tight truncate", color)}>{value}</p>
      {hint && <div className="mt-1 text-xs text-gray-500">{hint}</div>}
    </Comp>
  );
}
