"use client";

// ===========================================================================
// Financeiro v2 — Painel: saldo, a receber/pagar, vencidos, resultado do mês,
// previsto × realizado dos últimos 6 meses, próximos vencimentos e imóveis.
// ===========================================================================

import { useCallback, useEffect, useState } from "react";
import { AlertTriangle, ArrowRight, Check, Loader2 } from "lucide-react";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { cn } from "@/lib/utils/cn";
import { api } from "@/lib/chat/utils";
import { toast } from "@/components/ui/use-toast";
import type { FinOverview } from "@/types/finance";
import { brl, Kpi, monthName, MonthStepper, shortDate, todayYmd, useFinance } from "./fin-ui";

const MONTH_SHORT = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];

export function PainelTab({ onGo }: { onGo: (tab: "lancamentos" | "contas" | "dre", opts?: { type?: "revenue" | "expense" }) => void }) {
  const { version, bump, properties, openEdit, canEdit } = useFinance();
  const [month, setMonth] = useState(todayYmd().slice(0, 7));
  const [data, setData] = useState<FinOverview | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await api<FinOverview>(`/api/finance/overview?month=${month}`));
    } catch {
      toast({ title: "Erro ao carregar o painel", variant: "error" });
    } finally {
      setLoading(false);
    }
  }, [month]);

  useEffect(() => {
    void load();
  }, [load, version]);

  const quickPay = async (id: string) => {
    try {
      await api("/api/finance/transactions/bulk", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids: [id], action: "pay" }) });
      toast({ title: "Baixado" });
      bump();
    } catch (e) {
      toast({ title: "Não deu para baixar", description: e instanceof Error ? e.message : "", variant: "error" });
    }
  };

  if (loading && !data) {
    return <div className="flex justify-center py-16 text-gray-400"><Loader2 className="animate-spin" size={20} /></div>;
  }
  if (!data) return null;

  const m = data.month;
  const resultBooked = m.revenue_planned - m.expense_planned;
  const resultPaid = m.revenue_actual - m.expense_actual;
  const chart = data.months.map((x) => ({
    name: MONTH_SHORT[Number(x.month.slice(5, 7)) - 1],
    "Entradas previstas": x.revenue_planned / 100,
    "Entradas realizadas": x.revenue_actual / 100,
    "Saídas previstas": x.expense_planned / 100,
    "Saídas realizadas": x.expense_actual / 100,
  }));
  const maxTop = Math.max(1, ...data.top_expenses.map((t) => t.cents));
  const propName = (id: string | null) => (id ? properties.find((p) => p.id === id)?.name ?? "Imóvel" : "Geral");
  const overdue = data.overdue_payable_cents + data.overdue_receivable_cents;

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Kpi label="Saldo nas contas" value={brl(data.balance_cents)} hint="contas cadastradas" />
        <Kpi label="A receber" value={brl(data.receivable_cents)} tone="green" hint={data.overdue_receivable_cents ? <span className="text-rose-600">{brl(data.overdue_receivable_cents)} vencido</span> : "em aberto"} onClick={() => onGo("contas", { type: "revenue" })} />
        <Kpi label="A pagar" value={brl(data.payable_cents)} tone="red" hint={data.overdue_payable_cents ? <span className="text-rose-600">{brl(data.overdue_payable_cents)} vencido</span> : "em aberto"} onClick={() => onGo("contas", { type: "expense" })} />
        <Kpi label="Saldo projetado" value={brl(data.balance_cents + data.receivable_cents - data.payable_cents)} tone={data.balance_cents + data.receivable_cents - data.payable_cents < 0 ? "red" : "neutral"} hint="saldo + a receber − a pagar" />
      </div>

      {overdue > 0 && (
        <button type="button" onClick={() => onGo("contas", { type: data.overdue_payable_cents ? "expense" : "revenue" })} className="w-full flex items-center gap-3 rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-left hover:bg-rose-100/70">
          <AlertTriangle size={18} className="text-rose-600 shrink-0" />
          <span className="text-sm text-rose-800">
            {data.overdue_payable_cents > 0 && <>Há <strong>{brl(data.overdue_payable_cents)}</strong> em contas vencidas a pagar. </>}
            {data.overdue_receivable_cents > 0 && <>E <strong>{brl(data.overdue_receivable_cents)}</strong> vencidos a receber.</>}
          </span>
          <ArrowRight size={16} className="ml-auto text-rose-600" />
        </button>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        {/* Resultado do mês */}
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-4 space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-semibold text-gray-800">Resultado do mês</p>
            <MonthStepper value={month} onChange={setMonth} className="h-8" />
          </div>
          <dl className="space-y-2 text-sm">
            <div className="flex justify-between"><dt className="text-gray-500">Entradas lançadas</dt><dd className="font-mono text-green-700">{brl(m.revenue_planned)}</dd></div>
            <div className="flex justify-between"><dt className="text-gray-500">Saídas lançadas</dt><dd className="font-mono text-rose-700">−{brl(m.expense_planned)}</dd></div>
            <div className="flex justify-between border-t border-gray-100 pt-2"><dt className="font-semibold text-gray-800">Resultado</dt><dd className={cn("font-mono font-bold", resultBooked < 0 ? "text-rose-700" : "text-gray-900")}>{brl(resultBooked)}</dd></div>
            <div className="flex justify-between text-xs"><dt className="text-gray-400">Já pago/recebido</dt><dd className="font-mono text-gray-500">{brl(resultPaid)}</dd></div>
          </dl>
          <button type="button" onClick={() => onGo("dre")} className="text-xs font-semibold text-brand-600 hover:text-brand-800 inline-flex items-center gap-1">
            Ver DRE de {monthName(month)} <ArrowRight size={12} />
          </button>
        </div>

        {/* Gráfico */}
        <div className="lg:col-span-2 bg-white rounded-xl border border-gray-200 shadow-sm p-4">
          <p className="text-sm font-semibold text-gray-800 mb-2">Previsto × realizado · 6 meses</p>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chart} barGap={2}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#eee" />
                <XAxis dataKey="name" tick={{ fontSize: 11, fill: "#6b7280" }} axisLine={false} tickLine={false} />
                <YAxis tick={{ fontSize: 11, fill: "#9ca3af" }} axisLine={false} tickLine={false} width={56} tickFormatter={(v) => (v >= 1000 ? `${Math.round(v / 1000)}k` : String(v))} />
                <Tooltip formatter={(v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} />
                <Legend wrapperStyle={{ fontSize: 11 }} />
                <Bar dataKey="Entradas previstas" fill="#C9D9C0" radius={[3, 3, 0, 0]} />
                <Bar dataKey="Entradas realizadas" fill="#4A7C3A" radius={[3, 3, 0, 0]} />
                <Bar dataKey="Saídas previstas" fill="#F3C9C4" radius={[3, 3, 0, 0]} />
                <Bar dataKey="Saídas realizadas" fill="#C2483B" radius={[3, 3, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
        {/* Próximos vencimentos */}
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
          <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100">
            <p className="text-sm font-semibold text-gray-800">Próximos 30 dias</p>
            <button type="button" onClick={() => onGo("contas")} className="text-xs font-semibold text-brand-600">ver tudo</button>
          </div>
          {data.upcoming.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-gray-400">Nada vencendo.</p>
          ) : (
            <ul>
              {data.upcoming.map((t) => {
                const late = !!t.date_due && t.date_due < todayYmd();
                return (
                  <li key={t.id} className="flex items-center gap-3 px-4 py-2 border-b border-gray-50 last:border-0">
                    <span className={cn("w-11 text-xs font-semibold", late ? "text-rose-600" : "text-gray-500")}>{shortDate(t.date_due)}</span>
                    <button type="button" className="flex-1 min-w-0 text-left" onClick={() => canEdit && openEdit(t)}>
                      <p className="text-sm text-gray-800 truncate">{t.description}</p>
                      <p className="text-[11px] text-gray-400 truncate">{propName(t.property_id)}</p>
                    </button>
                    <span className={cn("font-mono text-xs font-semibold", t.type === "revenue" ? "text-green-700" : "text-rose-700")}>{brl(t.amount_cents)}</span>
                    {canEdit && (
                      <button type="button" onClick={() => quickPay(t.id)} className="p-1.5 rounded-md text-gray-400 hover:text-green-700 hover:bg-green-50" aria-label="Baixar" title={t.type === "revenue" ? "Recebido" : "Pago"}>
                        <Check size={14} />
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Por imóvel */}
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
          <div className="px-4 py-3 border-b border-gray-100">
            <p className="text-sm font-semibold text-gray-800">Resultado por imóvel · {monthName(month, true)}</p>
          </div>
          {data.by_property.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-gray-400">Sem lançamentos no mês.</p>
          ) : (
            <ul>
              {data.by_property.map((p) => (
                <li key={p.property_id ?? "geral"} className="flex items-center justify-between px-4 py-2 border-b border-gray-50 last:border-0 text-sm">
                  <span className="text-gray-700 truncate">{p.name}</span>
                  <span className="text-right">
                    <span className={cn("font-mono font-semibold", p.result < 0 ? "text-rose-700" : "text-gray-900")}>{brl(p.result)}</span>
                    <span className="block text-[10px] text-gray-400 font-mono">{brl(p.revenue, { compact: true })} − {brl(p.expense, { compact: true })}</span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* Maiores despesas */}
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
          <div className="px-4 py-3 border-b border-gray-100">
            <p className="text-sm font-semibold text-gray-800">Para onde foi o dinheiro · {monthName(month, true)}</p>
          </div>
          {data.top_expenses.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-gray-400">Sem despesas no mês.</p>
          ) : (
            <ul className="px-4 py-3 space-y-2.5">
              {data.top_expenses.map((t) => (
                <li key={t.name}>
                  <div className="flex justify-between text-xs mb-1">
                    <span className="text-gray-700">{t.name}</span>
                    <span className="font-mono text-gray-600">{brl(t.cents)}</span>
                  </div>
                  <div className="h-1.5 rounded-full bg-gray-100 overflow-hidden">
                    <div className="h-full rounded-full bg-rose-400" style={{ width: `${(t.cents / maxTop) * 100}%` }} />
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
