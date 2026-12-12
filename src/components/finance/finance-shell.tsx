"use client";

// ===========================================================================
// Financeiro — shell com abas (v2)
//   Painel · Lançamentos · A pagar/receber · DRE · Fluxo de caixa ·
//   Transferências · Cadastros · Reservas
// Um único diálogo de lançamento para todas as abas (contexto), atalho "N".
// ===========================================================================

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  ArrowDownUp,
  ArrowLeftRight,
  BedDouble,
  CalendarClock,
  FileBarChart,
  LayoutDashboard,
  Landmark,
  Loader2,
  Plus,
  Wallet,
} from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { api } from "@/lib/chat/utils";
import { toast } from "@/components/ui/use-toast";
import type { BankAccountWithBalance, CostCenter, FinCategory, FinTransaction, FinTransactionType } from "@/types/finance";
import { CashFlowTab } from "@/components/finance/cashflow-tab";
import { TransfersTab } from "@/components/finance/transfers-tab";
import { RegistryTab } from "@/components/finance/registry-tab";
import { FinanceContext, type FinanceCtx, type NewTxPreset, type PropertyLabel } from "@/components/finance/v2/fin-ui";
import { TxDialog, type TxDialogState } from "@/components/finance/v2/tx-dialog";
import { PainelTab } from "@/components/finance/v2/painel-tab";
import { LancamentosTab } from "@/components/finance/v2/lancamentos-tab";
import { ContasTab } from "@/components/finance/v2/contas-tab";
import { DreTab } from "@/components/finance/v2/dre-tab";

/** Mantido por compatibilidade com componentes antigos. */
export type PropertyLite = PropertyLabel;

type TabId = "painel" | "lancamentos" | "contas" | "dre" | "fluxo" | "transferencias" | "cadastros" | "reservas";

const TABS: Array<{ id: TabId; label: string; icon: typeof Wallet }> = [
  { id: "painel", label: "Painel", icon: LayoutDashboard },
  { id: "lancamentos", label: "Lançamentos", icon: ArrowDownUp },
  { id: "contas", label: "A pagar / receber", icon: CalendarClock },
  { id: "dre", label: "DRE", icon: FileBarChart },
  { id: "fluxo", label: "Fluxo de caixa", icon: Wallet },
  { id: "transferencias", label: "Transferências", icon: ArrowLeftRight },
  { id: "cadastros", label: "Cadastros", icon: Landmark },
  { id: "reservas", label: "Reservas", icon: BedDouble },
];

interface FinanceShellProps {
  /** Conteúdo server-rendered da visão de reservas/pagamentos. */
  overviewSlot: ReactNode;
  initialTab?: string;
  canEdit?: boolean;
}

export function FinanceShell({ overviewSlot, initialTab, canEdit = true }: FinanceShellProps) {
  const legacy: Record<string, TabId> = { transacoes: "lancamentos" };
  const start = (legacy[initialTab || ""] || initialTab) as TabId;
  const [tab, setTab] = useState<TabId>(TABS.some((t) => t.id === start) ? start : "painel");
  const [contasType, setContasType] = useState<FinTransactionType>("expense");
  const [loading, setLoading] = useState(true);
  const [accounts, setAccounts] = useState<BankAccountWithBalance[]>([]);
  const [costCenters, setCostCenters] = useState<CostCenter[]>([]);
  const [categories, setCategories] = useState<FinCategory[]>([]);
  const [properties, setProperties] = useState<PropertyLabel[]>([]);
  const [version, setVersion] = useState(0);
  const [dialog, setDialog] = useState<TxDialogState>({ open: false, mode: "new" });

  const loadAccounts = useCallback(async () => {
    setAccounts(await api<BankAccountWithBalance[]>("/api/finance/accounts"));
  }, []);
  const loadCostCenters = useCallback(async () => {
    setCostCenters(await api<CostCenter[]>("/api/finance/cost-centers"));
  }, []);
  const loadCategories = useCallback(async () => {
    setCategories(await api<FinCategory[]>("/api/finance/categories"));
  }, []);

  const bump = useCallback(() => {
    setVersion((v) => v + 1);
    void loadAccounts().catch(() => undefined);
  }, [loadAccounts]);

  useEffect(() => {
    Promise.all([
      loadAccounts(),
      loadCostCenters(),
      loadCategories(),
      api<PropertyLabel[]>("/api/finance/properties").then(setProperties),
    ])
      .catch(() => toast({ title: "Erro ao carregar o financeiro", variant: "error" }))
      .finally(() => setLoading(false));
  }, [loadAccounts, loadCostCenters, loadCategories]);

  // URL acompanha a aba (link direto / voltar do navegador)
  useEffect(() => {
    const url = new URL(window.location.href);
    url.searchParams.set("tab", tab);
    window.history.replaceState(null, "", url.toString());
  }, [tab]);

  const openNew = useCallback((preset?: NewTxPreset) => setDialog({ open: true, mode: "new", preset }), []);
  const openEdit = useCallback((tx: FinTransaction) => setDialog({ open: true, mode: "edit", tx }), []);
  const openDuplicate = useCallback((tx: FinTransaction) => setDialog({ open: true, mode: "duplicate", tx }), []);

  // atalho N = novo lançamento (fora de campos de texto)
  useEffect(() => {
    if (!canEdit) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === "n" || e.key === "N") {
        e.preventDefault();
        openNew({ type: "expense" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [canEdit, openNew]);

  const ctx: FinanceCtx = useMemo(
    () => ({ accounts, costCenters, categories, properties, version, bump, openNew, openEdit, openDuplicate, canEdit }),
    [accounts, costCenters, categories, properties, version, bump, openNew, openEdit, openDuplicate, canEdit]
  );

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16 text-gray-400">
        <Loader2 className="animate-spin" size={20} aria-hidden="true" />
      </div>
    );
  }

  return (
    <FinanceContext.Provider value={ctx}>
      <div className="space-y-5">
        <div className="flex items-center gap-2">
          <div className="flex flex-1 gap-1 overflow-x-auto rounded-lg border border-gray-200 bg-gray-50 p-1 scrollbar-thin">
            {TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={cn(
                  "flex shrink-0 items-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium transition-colors",
                  tab === t.id ? "bg-white text-gray-900 shadow-sm" : "text-gray-500 hover:text-gray-700"
                )}
              >
                <t.icon size={14} aria-hidden="true" />
                {t.label}
              </button>
            ))}
          </div>
          {canEdit && (
            <button
              type="button"
              onClick={() => openNew({ type: "expense" })}
              title="Novo lançamento (N)"
              className="shrink-0 inline-flex items-center gap-1.5 h-10 px-3 sm:px-4 rounded-lg bg-brand-500 text-white text-sm font-semibold shadow-sm hover:bg-brand-600"
            >
              <Plus size={16} /> <span className="hidden sm:inline">Lançar</span>
            </button>
          )}
        </div>

        {tab === "painel" && (
          <PainelTab
            onGo={(t, o) => {
              if (t === "contas" && o?.type) setContasType(o.type);
              setTab(t);
            }}
          />
        )}
        {tab === "lancamentos" && <LancamentosTab />}
        {tab === "contas" && <ContasTab key={contasType} initialType={contasType} />}
        {tab === "dre" && <DreTab />}
        {tab === "fluxo" && <CashFlowTab reloadKey={version} />}
        {tab === "transferencias" && <TransfersTab accounts={accounts} onChanged={bump} />}
        {tab === "cadastros" && (
          <RegistryTab
            accounts={accounts}
            costCenters={costCenters}
            categories={categories}
            onAccountsChanged={loadAccounts}
            onCostCentersChanged={loadCostCenters}
            onCategoriesChanged={loadCategories}
          />
        )}
        {tab === "reservas" && <div className="space-y-4 lg:space-y-6">{overviewSlot}</div>}
      </div>
      <TxDialog state={dialog} onClose={() => setDialog((d) => ({ ...d, open: false }))} />
    </FinanceContext.Provider>
  );
}
