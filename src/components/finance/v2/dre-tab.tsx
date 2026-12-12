"use client";

// ===========================================================================
// Financeiro v2 — DRE (demonstrativo do resultado do exercício)
// Geral ou por imóvel · colunas por mês ou por imóvel · competência ou caixa
// · lançado, realizado (pago) ou previsto × realizado · divisão entre sócios.
// ===========================================================================

import { Fragment, useCallback, useEffect, useMemo, useState, type ReactElement } from "react";
import { ChevronRight, Download, Info, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { api } from "@/lib/chat/utils";
import { toast } from "@/components/ui/use-toast";
import type { DreCell, DreLine, DreReport } from "@/types/finance";
import { brl, Chip, monthName, shiftMonth, todayYmd, useFinance } from "./fin-ui";

type ValueMode = "booked" | "paid" | "pvr";
type Preset = "month" | "last" | "quarter" | "year" | "custom";

function lastDay(ym: string) {
  const [y, m] = ym.split("-").map(Number);
  return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, "0")}`;
}

export function DreTab() {
  const { properties, version, openNew } = useFinance();
  const cur = todayYmd().slice(0, 7);
  const [preset, setPreset] = useState<Preset>("quarter");
  const [fromYm, setFromYm] = useState(shiftMonth(cur, -2));
  const [toYm, setToYm] = useState(cur);
  const [propertyId, setPropertyId] = useState("");
  const [mode, setMode] = useState<"month" | "property">("month");
  const [regime, setRegime] = useState<"competencia" | "caixa">("competencia");
  const [valueMode, setValueMode] = useState<ValueMode>("booked");
  const [report, setReport] = useState<DreReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState<Set<string>>(new Set(["receita_bruta", "deducoes", "custos_operacionais"]));

  const applyPreset = (p: Preset) => {
    setPreset(p);
    if (p === "month") { setFromYm(cur); setToYm(cur); }
    if (p === "last") { setFromYm(shiftMonth(cur, -1)); setToYm(shiftMonth(cur, -1)); }
    if (p === "quarter") { setFromYm(shiftMonth(cur, -2)); setToYm(cur); }
    if (p === "year") { setFromYm(`${cur.slice(0, 4)}-01`); setToYm(cur); }
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const p = new URLSearchParams({ from: `${fromYm}-01`, to: lastDay(toYm), mode: propertyId ? "month" : mode, regime });
      if (propertyId) p.set("property_id", propertyId);
      setReport(await api<DreReport>(`/api/finance/dre?${p}`));
    } catch (e) {
      toast({ title: "Erro ao montar o DRE", description: e instanceof Error ? e.message : "", variant: "error" });
    } finally {
      setLoading(false);
    }
  }, [fromYm, toYm, propertyId, mode, regime]);

  useEffect(() => {
    void load();
  }, [load, version]);

  const pick = (c: DreCell | undefined) => (c ? (valueMode === "paid" ? c.paid : c.booked) : 0);
  const gross = report?.lines.find((l) => l.key === "receita_bruta")?.total;
  const grossVal = gross ? pick(gross) : 0;

  const csv = useMemo(() => {
    if (!report) return "";
    const head = ["Linha", ...(valueMode === "pvr" ? ["Previsto", "Lançado", "Diferença"] : [...report.columns.map((c) => c.label), "Total"])];
    const rows: string[][] = [head];
    const fmt = (v: number) => (v / 100).toFixed(2).replace(".", ",");
    const push = (l: DreLine, indent = "") => {
      const sign = l.kind === "total" ? 1 : l.sign;
      if (valueMode === "pvr") rows.push([indent + l.label, fmt(l.total.planned * sign), fmt(l.total.booked * sign), fmt((l.total.booked - l.total.planned) * sign)]);
      else rows.push([indent + l.label, ...report.columns.map((c) => fmt(pick(l.values[c.key]) * sign)), fmt(pick(l.total) * sign)]);
      for (const ch of l.children || []) push(ch, indent + "  ");
    };
    report.lines.forEach((l) => push(l));
    return rows.map((r) => r.map((x) => `"${x.replace(/"/g, '""')}"`).join(";")).join("\n");
  }, [report, valueMode]); // eslint-disable-line react-hooks/exhaustive-deps

  const download = () => {
    const blob = new Blob(["﻿" + csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    const prop = propertyId ? properties.find((p) => p.id === propertyId)?.name ?? "imovel" : "geral";
    a.download = `DRE ${prop} ${fromYm} a ${toYm}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const toggle = (key: string) => setOpen((s) => { const n = new Set(s); if (n.has(key)) n.delete(key); else n.add(key); return n; });

  const cellCls = (v: number, total = false) => cn("px-3 py-2 text-right font-mono whitespace-nowrap", total && "font-bold", v < 0 ? "text-rose-700" : v > 0 ? "text-gray-900" : "text-gray-300");

  const renderLine = (l: DreLine, depth = 0): ReactElement => {
    const isTotal = l.kind === "total";
    const sign = isTotal ? 1 : l.sign;
    const hasKids = (l.children?.length ?? 0) > 0;
    const expanded = open.has(l.key);
    const rowCls = isTotal
      ? "bg-brand-50/70 border-y border-brand-100"
      : l.kind === "group"
        ? "bg-white hover:bg-gray-50"
        : "bg-white text-gray-600 hover:bg-gray-50";
    const label = (
      <td className={cn("sticky left-0 z-[1] px-3 py-2 whitespace-nowrap", isTotal ? "bg-brand-50 font-bold text-brand-800" : "bg-inherit", l.kind === "category" && "pl-9 text-xs")}>
        {l.kind === "group" ? (
          <button type="button" onClick={() => hasKids && toggle(l.key)} className="inline-flex items-center gap-1 font-semibold text-gray-800">
            <ChevronRight size={14} className={cn("transition text-gray-400", expanded && "rotate-90", !hasKids && "opacity-0")} />
            {l.sign < 0 ? "(−) " : "(+) "}
            {l.label}
          </button>
        ) : isTotal ? (
          <span>= {l.label}</span>
        ) : (
          l.label
        )}
      </td>
    );
    let cells: ReactElement;
    if (valueMode === "pvr") {
      const pv = l.total.planned * sign;
      const rv = l.total.booked * sign;
      const diff = rv - pv;
      cells = (
        <>
          <td className={cellCls(pv, isTotal)}>{brl(pv)}</td>
          <td className={cellCls(rv, isTotal)}>{brl(rv)}</td>
          <td className={cn(cellCls(diff, isTotal), diff === 0 && "text-gray-300")}>{diff === 0 ? "—" : brl(diff, { sign: true })}</td>
          <td className="px-3 py-2 text-right text-xs text-gray-500">{pv ? `${Math.round((rv / pv) * 100)}%` : "—"}</td>
        </>
      );
    } else {
      const tv = pick(l.total) * sign;
      cells = (
        <>
          {report!.columns.map((c) => {
            const v = pick(l.values[c.key]) * sign;
            return <td key={c.key} className={cellCls(v, isTotal)}>{v ? brl(v) : "—"}</td>;
          })}
          {report!.columns.length > 1 && <td className={cn(cellCls(tv, true), "bg-gray-50/80")}>{brl(tv)}</td>}
          <td className="px-3 py-2 text-right text-xs text-gray-400 whitespace-nowrap">{grossVal ? `${((Math.abs(tv) / grossVal) * 100).toFixed(1)}%` : ""}</td>
        </>
      );
    }
    return (
      <Fragment key={l.key + depth}>
        <tr className={cn(rowCls, "border-b border-gray-50")}>{label}{cells}</tr>
        {hasKids && expanded && l.children!.map((ch) => renderLine(ch, depth + 1))}
      </Fragment>
    );
  };

  const result = report?.lines.find((l) => l.key === "resultado_pos_invest") || report?.lines.find((l) => l.key === "resultado_liquido");
  const propLabel = propertyId ? properties.find((p) => p.id === propertyId)?.name : null;

  return (
    <div className="space-y-4">
      {/* Controles */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-3 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <Chip active={preset === "month"} onClick={() => applyPreset("month")}>Este mês</Chip>
          <Chip active={preset === "last"} onClick={() => applyPreset("last")}>Mês passado</Chip>
          <Chip active={preset === "quarter"} onClick={() => applyPreset("quarter")}>Últimos 3 meses</Chip>
          <Chip active={preset === "year"} onClick={() => applyPreset("year")}>Ano</Chip>
          <span className="flex items-center gap-1 text-xs text-gray-500">
            <input type="month" value={fromYm} onChange={(e) => { setPreset("custom"); setFromYm(e.target.value); }} className="h-8 px-2 rounded-lg border border-gray-200 text-sm" aria-label="Mês inicial" />
            até
            <input type="month" value={toYm} onChange={(e) => { setPreset("custom"); setToYm(e.target.value); }} className="h-8 px-2 rounded-lg border border-gray-200 text-sm" aria-label="Mês final" />
          </span>
          <button type="button" onClick={download} disabled={!report} className="ml-auto inline-flex items-center gap-1.5 h-8 px-3 rounded-lg border border-gray-200 text-xs font-semibold text-gray-600 hover:bg-gray-50">
            <Download size={14} /> CSV
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select value={propertyId} onChange={(e) => setPropertyId(e.target.value)} className={cn("h-8 px-2 rounded-full border text-xs font-semibold", propertyId ? "border-brand-500 bg-brand-50 text-brand-700" : "border-gray-200 bg-white text-gray-600")} aria-label="Imóvel">
            <option value="">Consolidado (todos)</option>
            {properties.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            <option value="none">Geral (sem imóvel)</option>
          </select>
          {!propertyId && (
            <>
              <Chip active={mode === "month"} onClick={() => setMode("month")}>Colunas por mês</Chip>
              <Chip active={mode === "property"} onClick={() => setMode("property")}>Colunas por imóvel</Chip>
            </>
          )}
          <span className="w-px h-5 bg-gray-200" />
          <Chip active={regime === "competencia"} onClick={() => setRegime("competencia")}>Competência</Chip>
          <Chip active={regime === "caixa"} onClick={() => setRegime("caixa")}>Caixa</Chip>
          <span className="w-px h-5 bg-gray-200" />
          <Chip active={valueMode === "booked"} onClick={() => setValueMode("booked")}>Lançado</Chip>
          <Chip active={valueMode === "paid"} onClick={() => setValueMode("paid")}>Só o pago</Chip>
          <Chip active={valueMode === "pvr"} onClick={() => setValueMode("pvr")}>Previsto × realizado</Chip>
        </div>
        <p className="text-[11px] text-gray-400 flex items-start gap-1">
          <Info size={12} className="mt-0.5 shrink-0" />
          {regime === "competencia"
            ? "Competência: entradas pelo mês do check-out, despesas pelo mês de referência."
            : "Caixa: pela data em que o dinheiro entrou ou saiu (pendentes pela data de vencimento)."}{" "}
          {valueMode === "booked" ? "Lançado = tudo o que foi lançado, pago ou não." : valueMode === "paid" ? "Só o que já foi pago/recebido." : "Previsto = valor previsto de cada lançamento (ou o próprio valor, se não houver)."}
        </p>
      </div>

      {/* Resumo */}
      {report && result && (
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
          {[
            { k: "receita_bruta", label: "Receita bruta" },
            { k: "receita_liquida", label: "Receita líquida" },
            { k: "resultado_operacional", label: "Resultado operacional" },
            { k: result.key, label: result.label },
          ].map(({ k: key, label }) => {
            const l = report.lines.find((x) => x.key === key);
            const v = l ? pick(l.total) * (l.kind === "total" ? 1 : l.sign) : 0;
            return (
              <div key={key} className="rounded-xl border border-gray-200 bg-white px-4 py-3">
                <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">{label}</p>
                <p className={cn("font-mono font-bold text-lg", v < 0 ? "text-rose-700" : "text-gray-900")}>{brl(v)}</p>
                {grossVal > 0 && key !== "receita_bruta" && <p className="text-[11px] text-gray-500">{((v / grossVal) * 100).toFixed(1)}% da receita</p>}
              </div>
            );
          })}
        </div>
      )}

      {/* Tabela */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto">
        {loading ? (
          <div className="flex justify-center py-12 text-gray-400"><Loader2 className="animate-spin" size={20} /></div>
        ) : !report || report.lines.every((l) => (l.kind === "group" ? !l.children?.length : true)) ? (
          <div className="py-14 text-center text-sm text-gray-500">
            Sem lançamentos neste período.{" "}
            <button className="text-brand-600 font-semibold" onClick={() => openNew({})}>Lançar agora</button>
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 text-[11px] font-semibold uppercase tracking-wider text-gray-500">
                <th className="sticky left-0 z-[1] bg-white px-3 py-2 text-left min-w-[240px]">
                  {propLabel ? `DRE · ${propLabel}` : "DRE · consolidado"} <span className="normal-case font-normal text-gray-400">{monthName(fromYm, true)}{fromYm !== toYm ? ` – ${monthName(toYm, true)}` : ""}</span>
                </th>
                {valueMode === "pvr" ? (
                  <>
                    <th className="px-3 py-2 text-right">Previsto</th>
                    <th className="px-3 py-2 text-right">Lançado</th>
                    <th className="px-3 py-2 text-right">Diferença</th>
                    <th className="px-3 py-2 text-right">%</th>
                  </>
                ) : (
                  <>
                    {report.columns.map((c) => <th key={c.key} className="px-3 py-2 text-right whitespace-nowrap">{c.label}</th>)}
                    {report.columns.length > 1 && <th className="px-3 py-2 text-right bg-gray-50/80">Total</th>}
                    <th className="px-3 py-2 text-right">% rec.</th>
                  </>
                )}
              </tr>
            </thead>
            <tbody>{report.lines.map((l) => renderLine(l))}</tbody>
          </table>
        )}
      </div>

      {/* Sócios e encargos */}
      {report && (report.owners.length > 0 || report.penalty_cents > 0 || propertyId) && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          {propertyId && (
            <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-4">
              <p className="text-sm font-semibold text-gray-800 mb-2">Divisão entre sócios</p>
              {report.owners.length === 0 ? (
                <p className="text-xs text-gray-500">Nenhum sócio cadastrado para este imóvel (Proprietários › participação).</p>
              ) : (
                <ul className="space-y-1.5">
                  {report.owners.map((o) => {
                    const v = valueMode === "paid" ? o.paid : o.booked;
                    return (
                      <li key={o.owner_id} className="flex items-center justify-between text-sm">
                        <span className="text-gray-700">{o.name} <span className="text-xs text-gray-400">{o.share}%</span></span>
                        <span className={cn("font-mono font-semibold", v < 0 ? "text-rose-700" : "text-gray-900")}>{brl(v)}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          )}
          {report.penalty_cents > 0 && (
            <div className="bg-amber-50 rounded-xl border border-amber-200 p-4">
              <p className="text-sm font-semibold text-amber-800">Multa e juros fora do imóvel</p>
              <p className="font-mono font-bold text-amber-800 text-lg">{brl(report.penalty_cents)}</p>
              <p className="text-xs text-amber-700">Encargos por atraso pagos pela pessoa física. Não entram no resultado nem na divisão com o sócio.</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
