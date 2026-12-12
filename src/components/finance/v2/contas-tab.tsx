"use client";

// ===========================================================================
// Financeiro v2 — Contas a pagar / a receber
// Tudo o que está pendente, em faixas de vencimento. "Baixar" com um clique
// (data de hoje e conta escolhida), ou seleção em lote.
// ===========================================================================

import { useCallback, useEffect, useMemo, useState } from "react";
import { Check, Loader2, Plus, Repeat } from "lucide-react";
import { Button } from "@/components/ui";
import { cn } from "@/lib/utils/cn";
import { api } from "@/lib/chat/utils";
import { toast } from "@/components/ui/use-toast";
import { addStep } from "@/lib/finance/series";
import type { FinTransaction, FinTransactionType } from "@/types/finance";
import { brl, categoryPath, Chip, fullDate, todayYmd, useFinance } from "./fin-ui";

type Bucket = "overdue" | "today" | "week" | "month" | "later" | "nodate";
const BUCKETS: Array<{ id: Bucket; label: string; tone: string }> = [
  { id: "overdue", label: "Vencidos", tone: "text-rose-700" },
  { id: "today", label: "Vencem hoje", tone: "text-amber-700" },
  { id: "week", label: "Próximos 7 dias", tone: "text-gray-800" },
  { id: "month", label: "Até 30 dias", tone: "text-gray-800" },
  { id: "later", label: "Depois", tone: "text-gray-500" },
  { id: "nodate", label: "Sem vencimento", tone: "text-gray-500" },
];

export function ContasTab({ initialType = "expense" }: { initialType?: FinTransactionType }) {
  const { properties, accounts, categories, version, bump, openNew, openEdit, canEdit } = useFinance();
  const [type, setType] = useState<FinTransactionType>(initialType);
  const [propertyId, setPropertyId] = useState("");
  const [list, setList] = useState<FinTransaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [accountId, setAccountId] = useState(accounts.length === 1 ? accounts[0].id : "");
  const [payDate, setPayDate] = useState(todayYmd());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [showLater, setShowLater] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const p = new URLSearchParams({ type, status: "pending", date_field: "due", limit: "2000" });
      if (propertyId) p.set("property_id", propertyId);
      setList(await api<FinTransaction[]>(`/api/finance/transactions?${p}`));
      setSelected(new Set());
    } catch {
      toast({ title: "Erro ao carregar contas", variant: "error" });
    } finally {
      setLoading(false);
    }
  }, [type, propertyId]);

  useEffect(() => {
    void load();
  }, [load, version]);

  const grouped = useMemo(() => {
    const t = todayYmd();
    const w = addStep(t, "day", 7);
    const m = addStep(t, "day", 30);
    const map: Record<Bucket, FinTransaction[]> = { overdue: [], today: [], week: [], month: [], later: [], nodate: [] };
    for (const x of list) {
      const d = x.date_due;
      const b: Bucket = !d ? "nodate" : d < t ? "overdue" : d === t ? "today" : d <= w ? "week" : d <= m ? "month" : "later";
      map[b].push(x);
    }
    for (const b of Object.keys(map) as Bucket[]) map[b].sort((a, c) => String(a.date_due).localeCompare(String(c.date_due)));
    return map;
  }, [list]);

  const sum = (arr: FinTransaction[]) => arr.reduce((s, x) => s + x.amount_cents, 0);
  const next30 = sum(grouped.overdue) + sum(grouped.today) + sum(grouped.week) + sum(grouped.month);

  const pay = async (ids: string[]) => {
    if (!ids.length) return;
    setBusy(ids.length === 1 ? ids[0] : "bulk");
    try {
      await api("/api/finance/transactions/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, action: "pay", date_paid: payDate, bank_account_id: accountId || null }),
      });
      setList((l) => l.filter((x) => !ids.includes(x.id)));
      setSelected(new Set());
      toast({ title: ids.length > 1 ? `${ids.length} contas baixadas` : type === "expense" ? "Conta paga" : "Recebimento registrado" });
      bump();
    } catch (e) {
      toast({ title: "Não deu para baixar", description: e instanceof Error ? e.message : "", variant: "error" });
    } finally {
      setBusy(null);
    }
  };

  const propName = (id: string | null) => (id ? properties.find((p) => p.id === id)?.name ?? "Imóvel" : "Geral");
  const isPay = type === "expense";

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="inline-grid grid-cols-2 gap-1 rounded-xl bg-gray-100 p-1">
          <button type="button" onClick={() => setType("expense")} className={cn("h-8 px-4 rounded-lg text-sm font-semibold", isPay ? "bg-white text-rose-700 shadow-sm" : "text-gray-500")}>A pagar</button>
          <button type="button" onClick={() => setType("revenue")} className={cn("h-8 px-4 rounded-lg text-sm font-semibold", !isPay ? "bg-white text-green-700 shadow-sm" : "text-gray-500")}>A receber</button>
        </div>
        <select value={propertyId} onChange={(e) => setPropertyId(e.target.value)} className="h-9 px-2 rounded-lg border border-gray-200 bg-white text-sm" aria-label="Imóvel">
          <option value="">Todos os imóveis</option>
          <option value="none">Geral (sem imóvel)</option>
          {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs text-gray-500">
          <span>Baixar em</span>
          <input type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} className="h-8 px-2 rounded-lg border border-gray-200 text-sm" aria-label="Data da baixa" />
          {accounts.length > 0 && (
            <select value={accountId} onChange={(e) => setAccountId(e.target.value)} className="h-8 px-2 rounded-lg border border-gray-200 bg-white text-sm" aria-label="Conta da baixa">
              <option value="">sem conta</option>
              {accounts.filter((a) => a.is_active).map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </select>
          )}
          {canEdit && (
            <Button size="sm" variant="secondary" onClick={() => openNew({ type, property_id: propertyId && propertyId !== "none" ? propertyId : null })}>
              <Plus size={14} /> {isPay ? "Conta a pagar" : "Conta a receber"}
            </Button>
          )}
        </div>
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <div className="rounded-xl border border-rose-200 bg-rose-50/60 px-4 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-rose-700">Vencidos</p>
          <p className="font-mono font-bold text-rose-700">{brl(sum(grouped.overdue))}</p>
          <p className="text-[11px] text-rose-600">{grouped.overdue.length} conta(s)</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Hoje + 7 dias</p>
          <p className="font-mono font-bold text-gray-900">{brl(sum(grouped.today) + sum(grouped.week))}</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Próximos 30 dias</p>
          <p className="font-mono font-bold text-gray-900">{brl(next30)}</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Total em aberto</p>
          <p className="font-mono font-bold text-gray-900">{brl(sum(list))}</p>
        </div>
      </div>

      {selected.size > 0 && canEdit && (
        <div className="sticky top-2 z-10 flex items-center gap-3 rounded-xl bg-gray-900 text-white px-4 py-2 shadow-dropdown">
          <span className="text-sm font-semibold">{selected.size} selecionada(s) · {brl(list.filter((x) => selected.has(x.id)).reduce((s, x) => s + x.amount_cents, 0))}</span>
          <button className="text-xs font-semibold px-3 py-1 rounded-md bg-green-500 hover:bg-green-600" onClick={() => pay(Array.from(selected))} disabled={busy === "bulk"}>
            {busy === "bulk" ? "Baixando…" : isPay ? "Pagar selecionadas" : "Receber selecionadas"}
          </button>
          <button className="ml-auto text-xs text-white/70 hover:text-white" onClick={() => setSelected(new Set())}>Limpar</button>
        </div>
      )}

      {loading ? (
        <div className="flex justify-center py-12 text-gray-400"><Loader2 className="animate-spin" size={20} /></div>
      ) : list.length === 0 ? (
        <div className="bg-white rounded-xl border border-gray-200 py-14 text-center text-sm text-gray-500">
          Nada {isPay ? "a pagar" : "a receber"} por aqui. 🎉
        </div>
      ) : (
        BUCKETS.filter((b) => grouped[b.id].length > 0 && (showLater || (b.id !== "later" && b.id !== "nodate") || grouped.overdue.length + grouped.today.length + grouped.week.length + grouped.month.length === 0)).map((b) => (
          <section key={b.id} className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
            <header className="flex items-center justify-between px-4 py-2 border-b border-gray-100 bg-gray-50/70">
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="accent-brand-500"
                  checked={grouped[b.id].every((x) => selected.has(x.id))}
                  onChange={(e) => setSelected((s) => { const n = new Set(s); for (const x of grouped[b.id]) { if (e.target.checked) n.add(x.id); else n.delete(x.id); } return n; })}
                  aria-label={`Selecionar ${b.label}`}
                />
                <span className={cn("text-sm font-semibold", b.tone)}>{b.label}</span>
                <span className="text-xs text-gray-400">{grouped[b.id].length}</span>
              </label>
              <span className={cn("font-mono text-sm font-semibold", b.tone)}>{brl(sum(grouped[b.id]))}</span>
            </header>
            <ul>
              {grouped[b.id].map((x) => (
                <li key={x.id} className={cn("flex items-center gap-3 px-4 py-2.5 border-b border-gray-50 last:border-0 hover:bg-brand-50/30", selected.has(x.id) && "bg-brand-50/60")}>
                  <input type="checkbox" className="accent-brand-500" checked={selected.has(x.id)} onChange={() => setSelected((s) => { const n = new Set(s); if (n.has(x.id)) n.delete(x.id); else n.add(x.id); return n; })} aria-label={`Selecionar ${x.description}`} />
                  <div className="w-14 shrink-0 text-center">
                    <p className={cn("text-sm font-bold leading-none", b.id === "overdue" ? "text-rose-600" : "text-gray-800")}>{x.date_due ? x.date_due.slice(8, 10) : "—"}</p>
                    <p className="text-[10px] uppercase text-gray-400">{x.date_due ? fullDate(x.date_due).slice(3, 5) + "/" + x.date_due.slice(2, 4) : ""}</p>
                  </div>
                  <button type="button" className="flex-1 min-w-0 text-left" onClick={() => canEdit && openEdit(x)}>
                    <p className="text-sm font-medium text-gray-900 truncate">{x.description}</p>
                    <p className="text-[11px] text-gray-500 truncate">
                      {propName(x.property_id)} · {categoryPath(categories, x.category_id) || "Sem categoria"}
                      {x.series_id && <span className="ml-1 text-brand-600 font-semibold"><Repeat size={10} className="inline" /> {x.installment_total ? `${x.installment_no}/${x.installment_total}` : "recorrente"}</span>}
                    </p>
                  </button>
                  <span className={cn("font-mono text-sm font-semibold whitespace-nowrap", isPay ? "text-rose-700" : "text-green-700")}>{brl(x.amount_cents)}</span>
                  {canEdit && (
                    <Button size="sm" variant="subtle" onClick={() => pay([x.id])} disabled={busy === x.id} className="shrink-0">
                      {busy === x.id ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                      <span className="hidden sm:inline">{isPay ? "Pagar" : "Receber"}</span>
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
      {!loading && (grouped.later.length > 0 || grouped.nodate.length > 0) && (
        <div className="flex justify-center">
          <Chip active={showLater} onClick={() => setShowLater((v) => !v)}>
            {showLater ? "Esconder" : "Mostrar"} contas com vencimento depois de 30 dias ({grouped.later.length + grouped.nodate.length})
          </Chip>
        </div>
      )}
    </div>
  );
}
