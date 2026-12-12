"use client";

// ===========================================================================
// Financeiro v2 — Lançamentos
// Mês por padrão (setas ‹ ›), busca, filtros em chips, agrupado por dia,
// pago/pendente com um clique, seleção em lote e deduções aninhadas.
// ===========================================================================

import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, Copy, Loader2, MoreHorizontal, Pencil, Plus, Repeat, Search, Trash2, X } from "lucide-react";
import {
  Button,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui";
import { cn } from "@/lib/utils/cn";
import { api } from "@/lib/chat/utils";
import { toast } from "@/components/ui/use-toast";
import { FIN_CHANNEL_LABELS, type FinTransaction, type SeriesScope } from "@/types/finance";
import {
  brl,
  CategoryOptions,
  categoryPath,
  Chip,
  monthRange,
  MonthStepper,
  shortDate,
  StatusPill,
  todayYmd,
  useFinance,
} from "./fin-ui";

type Period = { kind: "month"; ym: string } | { kind: "range"; from: string; to: string } | { kind: "all" };

interface Filters {
  type: "" | "revenue" | "expense";
  status: "" | "pending" | "paid" | "overdue" | "canceled";
  property_id: string;
  category_id: string;
  channel: string;
  bank_account_id: string;
  date_field: "ref" | "due" | "paid";
}

const EMPTY: Filters = { type: "", status: "", property_id: "", category_id: "", channel: "", bank_account_id: "", date_field: "ref" };

const WEEKDAY = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

export function LancamentosTab({ initialFilters }: { initialFilters?: Partial<Filters> }) {
  const { categories, properties, accounts, version, bump, openNew, openEdit, openDuplicate, canEdit } = useFinance();
  const [period, setPeriod] = useState<Period>({ kind: "month", ym: todayYmd().slice(0, 7) });
  const [filters, setFilters] = useState<Filters>({ ...EMPTY, ...initialFilters });
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [list, setList] = useState<FinTransaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [deleting, setDeleting] = useState<FinTransaction | null>(null);
  const [deleteScope, setDeleteScope] = useState<SeriesScope>("this");
  const [bulkDelete, setBulkDelete] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setQ(qInput.trim()), 300);
    return () => clearTimeout(t);
  }, [qInput]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const p = new URLSearchParams();
      if (period.kind === "month") {
        const r = monthRange(period.ym);
        p.set("from", r.from);
        p.set("to", r.to);
      } else if (period.kind === "range") {
        if (period.from) p.set("from", period.from);
        if (period.to) p.set("to", period.to);
      }
      for (const [key, v] of Object.entries(filters)) if (v && !(key === "date_field" && v === "ref")) p.set(key, v);
      if (q) p.set("q", q);
      setList(await api<FinTransaction[]>(`/api/finance/transactions?${p.toString()}`));
      setSelected(new Set());
    } catch {
      toast({ title: "Erro ao carregar lançamentos", variant: "error" });
    } finally {
      setLoading(false);
    }
  }, [period, filters, q]);

  useEffect(() => {
    void load();
  }, [load, version]);

  const setF = <K extends keyof Filters>(key: K, v: Filters[K]) => setFilters((f) => ({ ...f, [key]: f[key] === v && key !== "date_field" ? (EMPTY[key] as Filters[K]) : v }));
  const activeFilters = Object.entries(filters).filter(([k2, v]) => v && !(k2 === "date_field" && v === "ref")).length + (q ? 1 : 0);

  const totals = useMemo(() => {
    let rin = 0, rout = 0, pin = 0, pout = 0, ded = 0;
    for (const t of list) {
      if (t.status === "canceled") continue;
      const childSum = (t.children || []).reduce((s, c) => s + c.amount_cents, 0);
      if (t.type === "revenue") {
        rin += t.amount_cents;
        ded += childSum;
        if (t.status === "pending") pin += t.amount_cents;
      } else {
        rout += t.amount_cents;
        if (t.status === "pending") pout += t.amount_cents;
      }
    }
    return { rin, rout, pin, pout, ded, net: rin - ded - rout };
  }, [list]);

  const groups = useMemo(() => {
    const field = filters.date_field === "due" ? "date_due" : filters.date_field === "paid" ? "date_paid" : "date_ref";
    const map = new Map<string, FinTransaction[]>();
    for (const t of list) {
      const d = (t[field] as string | null) || "sem data";
      if (!map.has(d)) map.set(d, []);
      map.get(d)!.push(t);
    }
    return Array.from(map.entries());
  }, [list, filters.date_field]);

  const togglePaid = async (t: FinTransaction) => {
    const pay = t.status !== "paid";
    // otimista
    setList((l) => l.map((x) => (x.id === t.id ? { ...x, status: pay ? "paid" : "pending", date_paid: pay ? todayYmd() : null } : x)));
    try {
      await api("/api/finance/transactions/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids: [t.id], action: pay ? "pay" : "unpay" }),
      });
      bump();
    } catch (e) {
      toast({ title: "Não deu para atualizar", description: e instanceof Error ? e.message : "", variant: "error" });
      void load();
    }
  };

  const bulk = async (action: string, extra: Record<string, unknown> = {}) => {
    const ids = Array.from(selected);
    if (!ids.length) return;
    try {
      const r = await api<{ count: number }>("/api/finance/transactions/bulk", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ids, action, ...extra }),
      });
      toast({ title: `${r.count} lançamento(s) atualizado(s)` });
      bump();
    } catch (e) {
      toast({ title: "Erro na ação em lote", description: e instanceof Error ? e.message : "", variant: "error" });
    }
  };

  const doDelete = async () => {
    if (!deleting) return;
    try {
      const scope = deleting.series_id ? deleteScope : "this";
      const r = await api<{ removed: number }>(`/api/finance/transactions/${deleting.id}?scope=${scope}`, { method: "DELETE" });
      toast({ title: r.removed > 1 ? `${r.removed} lançamentos excluídos` : "Lançamento excluído" });
      bump();
    } catch (e) {
      toast({ title: "Erro ao excluir", description: e instanceof Error ? e.message : "", variant: "error" });
    } finally {
      setDeleting(null);
    }
  };

  const propName = (id: string | null) => (id ? properties.find((p) => p.id === id)?.name ?? "Imóvel" : null);
  const allIds = list.map((t) => t.id);
  const allSelected = allIds.length > 0 && allIds.every((id) => selected.has(id));

  return (
    <div className="space-y-4">
      {/* Barra de período + busca + novo */}
      <div className="flex flex-wrap items-center gap-2">
        {period.kind === "month" ? (
          <MonthStepper value={period.ym} onChange={(ym) => setPeriod({ kind: "month", ym })} />
        ) : period.kind === "range" ? (
          <div className="flex items-center gap-1">
            <input type="date" value={period.from} onChange={(e) => setPeriod({ ...period, from: e.target.value })} className="h-9 px-2 rounded-lg border border-gray-200 text-sm" aria-label="De" />
            <span className="text-gray-400 text-xs">até</span>
            <input type="date" value={period.to} onChange={(e) => setPeriod({ ...period, to: e.target.value })} className="h-9 px-2 rounded-lg border border-gray-200 text-sm" aria-label="Até" />
          </div>
        ) : (
          <span className="h-9 px-3 inline-flex items-center rounded-lg border border-gray-200 bg-white text-sm font-semibold">Todo o período</span>
        )}
        <select
          value={period.kind}
          onChange={(e) => {
            const v = e.target.value;
            if (v === "month") setPeriod({ kind: "month", ym: todayYmd().slice(0, 7) });
            else if (v === "range") {
              const r = monthRange(todayYmd().slice(0, 7));
              setPeriod({ kind: "range", from: r.from, to: r.to });
            } else setPeriod({ kind: "all" });
          }}
          className="h-9 px-2 rounded-lg border border-gray-200 bg-white text-sm"
          aria-label="Tipo de período"
        >
          <option value="month">Por mês</option>
          <option value="range">Intervalo</option>
          <option value="all">Tudo</option>
        </select>
        <select value={filters.date_field} onChange={(e) => setF("date_field", e.target.value as Filters["date_field"])} className="h-9 px-2 rounded-lg border border-gray-200 bg-white text-sm" aria-label="Data usada">
          <option value="ref">por competência</option>
          <option value="due">por vencimento</option>
          <option value="paid">por pagamento</option>
        </select>
        <div className="relative flex-1 min-w-[180px]">
          <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
          <input value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder="Buscar descrição, fornecedor, nota…" className="w-full h-9 pl-9 pr-3 rounded-lg border border-gray-200 text-sm focus:outline-none focus:border-brand-400" />
        </div>
        {canEdit && (
          <div className="flex gap-2">
            <Button size="sm" onClick={() => openNew({ type: "revenue", property_id: filters.property_id || null })}>
              <Plus size={14} /> Entrada
            </Button>
            <Button size="sm" variant="secondary" onClick={() => openNew({ type: "expense", property_id: filters.property_id || null })}>
              <Plus size={14} /> Saída
            </Button>
          </div>
        )}
      </div>

      {/* Filtros rápidos */}
      <div className="flex flex-wrap items-center gap-2">
        <Chip active={filters.type === "revenue"} tone="green" onClick={() => setF("type", "revenue")}>Entradas</Chip>
        <Chip active={filters.type === "expense"} tone="red" onClick={() => setF("type", "expense")}>Saídas</Chip>
        <span className="w-px h-5 bg-gray-200" />
        <Chip active={filters.status === "pending"} onClick={() => setF("status", "pending")}>Pendentes</Chip>
        <Chip active={filters.status === "overdue"} onClick={() => setF("status", "overdue")}>Vencidos</Chip>
        <Chip active={filters.status === "paid"} onClick={() => setF("status", "paid")}>Pagos</Chip>
        <span className="w-px h-5 bg-gray-200" />
        <select value={filters.property_id} onChange={(e) => setFilters((f) => ({ ...f, property_id: e.target.value }))} className={cn("h-8 px-2 rounded-full border text-xs font-semibold", filters.property_id ? "border-brand-500 bg-brand-50 text-brand-700" : "border-gray-200 bg-white text-gray-600")} aria-label="Imóvel">
          <option value="">Todos os imóveis</option>
          <option value="none">Geral (sem imóvel)</option>
          {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
        <select value={filters.category_id} onChange={(e) => setFilters((f) => ({ ...f, category_id: e.target.value }))} className={cn("h-8 px-2 rounded-full border text-xs font-semibold max-w-[200px]", filters.category_id ? "border-brand-500 bg-brand-50 text-brand-700" : "border-gray-200 bg-white text-gray-600")} aria-label="Categoria">
          <option value="">Todas as categorias</option>
          <optgroup label="── Entradas">
            <CategoryOptions categories={categories} type="revenue" />
          </optgroup>
          <optgroup label="── Saídas">
            <CategoryOptions categories={categories} type="expense" />
          </optgroup>
        </select>
        <select value={filters.channel} onChange={(e) => setFilters((f) => ({ ...f, channel: e.target.value }))} className={cn("h-8 px-2 rounded-full border text-xs font-semibold", filters.channel ? "border-brand-500 bg-brand-50 text-brand-700" : "border-gray-200 bg-white text-gray-600")} aria-label="Canal">
          <option value="">Todos os canais</option>
          {Object.entries(FIN_CHANNEL_LABELS).map(([k2, v]) => <option key={k2} value={k2}>{v}</option>)}
        </select>
        {accounts.length > 1 && (
          <select value={filters.bank_account_id} onChange={(e) => setFilters((f) => ({ ...f, bank_account_id: e.target.value }))} className={cn("h-8 px-2 rounded-full border text-xs font-semibold", filters.bank_account_id ? "border-brand-500 bg-brand-50 text-brand-700" : "border-gray-200 bg-white text-gray-600")} aria-label="Conta">
            <option value="">Todas as contas</option>
            {accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
          </select>
        )}
        {activeFilters > 0 && (
          <button type="button" onClick={() => { setFilters(EMPTY); setQInput(""); }} className="text-xs font-semibold text-gray-500 hover:text-gray-900 inline-flex items-center gap-1">
            <X size={12} /> Limpar
          </button>
        )}
      </div>

      {/* Totais */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Entradas</p>
          <p className="font-mono font-bold text-green-700">{brl(totals.rin)}</p>
          {totals.pin > 0 && <p className="text-[11px] text-amber-700">{brl(totals.pin)} a receber</p>}
        </div>
        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Deduções (OTA, comissões)</p>
          <p className="font-mono font-bold text-rose-700">−{brl(totals.ded)}</p>
        </div>
        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Saídas</p>
          <p className="font-mono font-bold text-rose-700">−{brl(totals.rout)}</p>
          {totals.pout > 0 && <p className="text-[11px] text-amber-700">{brl(totals.pout)} a pagar</p>}
        </div>
        <div className="rounded-xl border border-gray-200 bg-white px-4 py-3">
          <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Resultado</p>
          <p className={cn("font-mono font-bold", totals.net < 0 ? "text-rose-700" : "text-gray-900")}>{brl(totals.net)}</p>
        </div>
      </div>

      {/* Lote */}
      {selected.size > 0 && canEdit && (
        <div className="sticky top-2 z-10 flex flex-wrap items-center gap-2 rounded-xl bg-gray-900 text-white px-4 py-2 shadow-dropdown">
          <span className="text-sm font-semibold mr-2">{selected.size} selecionado(s)</span>
          <button className="text-xs font-semibold px-2.5 py-1 rounded-md bg-white/10 hover:bg-white/20" onClick={() => bulk("pay")}>Marcar pago</button>
          <button className="text-xs font-semibold px-2.5 py-1 rounded-md bg-white/10 hover:bg-white/20" onClick={() => bulk("unpay")}>Pendente</button>
          <select className="text-xs font-semibold px-2 py-1 rounded-md bg-white/10 text-white" value="" onChange={(e) => e.target.value && bulk("set_property", { property_id: e.target.value === "none" ? null : e.target.value })} aria-label="Mover para imóvel">
            <option value="" className="text-gray-900">Imóvel…</option>
            <option value="none" className="text-gray-900">Geral (sem imóvel)</option>
            {properties.map((p) => <option key={p.id} value={p.id} className="text-gray-900">{p.name}</option>)}
          </select>
          <select className="text-xs font-semibold px-2 py-1 rounded-md bg-white/10 text-white max-w-[160px]" value="" onChange={(e) => e.target.value && bulk("set_category", { category_id: e.target.value })} aria-label="Mudar categoria">
            <option value="" className="text-gray-900">Categoria…</option>
            <optgroup label="Entradas" className="text-gray-900"><CategoryOptions categories={categories} type="revenue" /></optgroup>
            <optgroup label="Saídas" className="text-gray-900"><CategoryOptions categories={categories} type="expense" /></optgroup>
          </select>
          <button className="text-xs font-semibold px-2.5 py-1 rounded-md bg-rose-500/80 hover:bg-rose-500" onClick={() => setBulkDelete(true)}>Excluir</button>
          <button className="ml-auto p-1 text-white/70 hover:text-white" onClick={() => setSelected(new Set())} aria-label="Limpar seleção"><X size={16} /></button>
        </div>
      )}

      {/* Lista */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        <div className="hidden md:grid grid-cols-[32px_1fr_180px_140px_110px_130px_36px] gap-3 px-4 py-2 border-b border-gray-100 text-[11px] font-semibold uppercase tracking-wider text-gray-400">
          <input type="checkbox" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(allIds))} aria-label="Selecionar todos" className="accent-brand-500" />
          <span>Descrição</span>
          <span>Categoria</span>
          <span>Imóvel</span>
          <span>Status</span>
          <span className="text-right">Valor</span>
          <span />
        </div>
        {loading ? (
          <div className="flex justify-center py-12 text-gray-400"><Loader2 className="animate-spin" size={20} /></div>
        ) : list.length === 0 ? (
          <div className="py-14 text-center">
            <p className="text-sm text-gray-500">Nenhum lançamento neste período.</p>
            {canEdit && (
              <Button size="sm" className="mt-3" onClick={() => openNew({ type: "expense" })}>
                <Plus size={14} /> Novo lançamento
              </Button>
            )}
          </div>
        ) : (
          groups.map(([day, items]) => {
            const dayNet = items.reduce((s, t) => (t.status === "canceled" ? s : s + (t.type === "revenue" ? t.amount_cents - (t.children || []).reduce((a, c) => a + c.amount_cents, 0) : -t.amount_cents)), 0);
            const d = day !== "sem data" ? new Date(`${day}T12:00:00`) : null;
            return (
              <div key={day}>
                <div className="flex items-center justify-between px-4 py-1.5 bg-gray-50/80 border-y border-gray-100 text-xs">
                  <span className="font-semibold text-gray-600">
                    {d ? `${WEEKDAY[d.getDay()]}, ${shortDate(day)}` : "Sem data"}
                    {day === todayYmd() && <span className="ml-2 text-brand-600">hoje</span>}
                  </span>
                  <span className={cn("font-mono", dayNet < 0 ? "text-rose-600" : "text-gray-500")}>{brl(dayNet, { sign: true })}</span>
                </div>
                {items.map((t) => {
                  const ded = (t.children || []).reduce((s, c) => s + c.amount_cents, 0);
                  const isRev = t.type === "revenue";
                  return (
                    <div
                      key={t.id}
                      className={cn("group grid grid-cols-[28px_1fr_auto] md:grid-cols-[32px_1fr_180px_140px_110px_130px_36px] gap-x-3 gap-y-1 items-center px-4 py-2.5 border-b border-gray-50 hover:bg-brand-50/30", selected.has(t.id) && "bg-brand-50/60", t.status === "canceled" && "opacity-50")}
                    >
                      <input
                        type="checkbox"
                        checked={selected.has(t.id)}
                        onChange={() => setSelected((s) => { const n = new Set(s); if (n.has(t.id)) n.delete(t.id); else n.add(t.id); return n; })}
                        aria-label={`Selecionar ${t.description}`}
                        className="accent-brand-500"
                      />
                      <button type="button" onClick={() => canEdit && openEdit(t)} className="min-w-0 text-left">
                        <p className="text-sm font-medium text-gray-900 truncate">{t.description}</p>
                        <p className="text-[11px] text-gray-500 flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          {t.counterparty && <span className="truncate max-w-[180px]">{t.counterparty}</span>}
                          {t.channel && <span className="px-1.5 rounded bg-gray-100 text-gray-600 font-semibold">{FIN_CHANNEL_LABELS[t.channel]}</span>}
                          {t.series_id && (
                            <span className="inline-flex items-center gap-0.5 text-brand-600 font-semibold">
                              <Repeat size={10} />
                              {t.installment_total ? `${t.installment_no}/${t.installment_total}` : "recorrente"}
                            </span>
                          )}
                          {t.date_due && filters.date_field !== "due" && t.status === "pending" && <span>vence {shortDate(t.date_due)}</span>}
                          {t.status === "paid" && t.date_paid && <span>pago {shortDate(t.date_paid)}</span>}
                          {t.penalty_cents > 0 && <span className="text-amber-700">+{brl(t.penalty_cents)} juros (PF)</span>}
                          <span className="md:hidden">{propName(t.property_id) ?? "Geral"}</span>
                        </p>
                        {ded > 0 && (
                          <p className="text-[11px] text-gray-500 mt-0.5">
                            {(t.children || []).map((c) => `− ${c.description} ${brl(c.amount_cents)}`).join(" · ")} · <strong className="text-gray-700">líquido {brl(t.amount_cents - ded)}</strong>
                          </p>
                        )}
                      </button>
                      <span className="hidden md:block text-xs text-gray-600 truncate">{categoryPath(categories, t.category_id) || <span className="text-gray-300">Sem categoria</span>}</span>
                      <span className="hidden md:block text-xs text-gray-600 truncate">{propName(t.property_id) ?? <span className="text-gray-400">Geral</span>}</span>
                      <span className="hidden md:block"><StatusPill tx={t} onToggle={canEdit ? () => togglePaid(t) : undefined} /></span>
                      <span className={cn("text-right font-mono text-sm font-semibold whitespace-nowrap", isRev ? "text-green-700" : "text-rose-700")}>
                        {isRev ? "" : "−"}{brl(t.amount_cents)}
                        <span className="md:hidden block mt-1"><StatusPill tx={t} onToggle={canEdit ? () => togglePaid(t) : undefined} /></span>
                      </span>
                      {canEdit ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <button className="hidden md:inline-flex p-1.5 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100" aria-label="Ações"><MoreHorizontal size={16} /></button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem onClick={() => openEdit(t)}><Pencil size={14} /> Editar</DropdownMenuItem>
                            <DropdownMenuItem onClick={() => togglePaid(t)}><CheckCircle2 size={14} /> {t.status === "paid" ? "Voltar para pendente" : "Marcar como pago"}</DropdownMenuItem>
                            <DropdownMenuItem onClick={() => openDuplicate(t)}><Copy size={14} /> Duplicar</DropdownMenuItem>
                            <DropdownMenuSeparator />
                            <DropdownMenuItem className="text-rose-600" onClick={() => { setDeleteScope("this"); setDeleting(t); }}><Trash2 size={14} /> Excluir</DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : <span />}
                    </div>
                  );
                })}
              </div>
            );
          })
        )}
      </div>

      <ConfirmDialog
        open={!!deleting}
        onOpenChange={(o) => !o && setDeleting(null)}
        title="Excluir lançamento?"
        description={deleting ? `${deleting.description} · ${brl(deleting.amount_cents)}` : ""}
        confirmLabel="Excluir"
        variant="danger"
        onConfirm={doDelete}
      >
        {deleting?.series_id && (
          <div className="flex flex-wrap gap-2">
            <Chip active={deleteScope === "this"} onClick={() => setDeleteScope("this")}>Só este</Chip>
            <Chip active={deleteScope === "following"} onClick={() => setDeleteScope("following")}>Este e os próximos</Chip>
            <Chip active={deleteScope === "all"} onClick={() => setDeleteScope("all")}>Toda a série</Chip>
          </div>
        )}
      </ConfirmDialog>
      <ConfirmDialog
        open={bulkDelete}
        onOpenChange={setBulkDelete}
        title={`Excluir ${selected.size} lançamento(s)?`}
        description="As deduções vinculadas também saem. Não dá para desfazer."
        confirmLabel="Excluir"
        variant="danger"
        onConfirm={async () => { await bulk("delete"); setBulkDelete(false); }}
      />
    </div>
  );
}
