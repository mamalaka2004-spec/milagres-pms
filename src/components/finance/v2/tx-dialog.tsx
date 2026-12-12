"use client";

// ===========================================================================
// Financeiro v2 — diálogo de lançamento (novo / editar / duplicar)
// Pensado para ser rápido: valor primeiro, atalhos de canal e de dedução,
// repetição e parcelamento na mesma tela, "Salvar e novo" e Ctrl+Enter.
// ===========================================================================

import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, Plus, Repeat, X } from "lucide-react";
import { Button, Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui";
import { cn } from "@/lib/utils/cn";
import { api } from "@/lib/chat/utils";
import { toast } from "@/components/ui/use-toast";
import { addStep, describeRule, splitInstallments } from "@/lib/finance/series";
import {
  FIN_CHANNEL_LABELS,
  FIN_METHOD_LABELS,
  type FinChannel,
  type FinFreq,
  type FinPaymentMethod,
  type FinTransaction,
  type FinTransactionType,
  type SeriesScope,
} from "@/types/finance";
import {
  brl,
  CategoryOptions,
  Chip,
  fullDate,
  inputCls,
  labelCls,
  moneyInput,
  parseMoney,
  todayYmd,
  useFinance,
  type NewTxPreset,
} from "./fin-ui";

type RepeatMode = "none" | "recurring" | "installment";
type EndMode = "never" | "date" | "count";

interface DeductionRow {
  key: string;
  id?: string;
  description: string;
  value: string; // "15%" ou "137,85"
  category_id: string | null;
}

export interface TxDialogState {
  open: boolean;
  mode: "new" | "edit" | "duplicate";
  tx?: FinTransaction | null;
  preset?: NewTxPreset;
}

let keySeq = 0;
const k = () => `d${++keySeq}`;

export function TxDialog({ state, onClose }: { state: TxDialogState; onClose: () => void }) {
  const { categories, properties, accounts, costCenters, bump } = useFinance();
  const amountRef = useRef<HTMLInputElement>(null);
  const editing = state.mode === "edit" ? state.tx ?? null : null;
  const source = state.mode !== "new" ? state.tx ?? null : null;

  const [type, setType] = useState<FinTransactionType>("expense");
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [propertyId, setPropertyId] = useState<string>("");
  const [categoryId, setCategoryId] = useState<string>("");
  const [dateRef, setDateRef] = useState(todayYmd());
  const [dateDue, setDateDue] = useState(todayYmd());
  const [dueTouched, setDueTouched] = useState(false);
  const [paid, setPaid] = useState(false);
  const [datePaid, setDatePaid] = useState(todayYmd());
  const [accountId, setAccountId] = useState<string>("");
  const [method, setMethod] = useState<string>("");
  const [counterparty, setCounterparty] = useState("");
  const [costCenterId, setCostCenterId] = useState("");
  const [channel, setChannel] = useState<FinChannel | "">("");
  const [notes, setNotes] = useState("");
  const [planned, setPlanned] = useState("");
  const [penalty, setPenalty] = useState("");
  const [deductions, setDeductions] = useState<DeductionRow[]>([]);
  const [repeatMode, setRepeatMode] = useState<RepeatMode>("none");
  const [freq, setFreq] = useState<FinFreq>("month");
  const [interval, setIntervalN] = useState(1);
  const [endMode, setEndMode] = useState<EndMode>("never");
  const [endDate, setEndDate] = useState("");
  const [count, setCount] = useState(12);
  const [installments, setInstallments] = useState(3);
  const [amountIs, setAmountIs] = useState<"total" | "each">("total");
  const [scope, setScope] = useState<SeriesScope>("this");
  const [more, setMore] = useState(false);
  const [saving, setSaving] = useState(false);

  // carrega estado ao abrir
  useEffect(() => {
    if (!state.open) return;
    const t = source;
    const p = state.preset || {};
    const d = todayYmd();
    setType(t?.type ?? p.type ?? "expense");
    setAmount(t ? moneyInput(t.amount_cents) : "");
    setDescription(t?.description ?? "");
    setPropertyId(t?.property_id ?? p.property_id ?? "");
    setCategoryId(t?.category_id ?? p.category_id ?? "");
    const ref = state.mode === "duplicate" ? d : t?.date_ref ?? p.date_ref ?? d;
    setDateRef(ref);
    setDateDue(state.mode === "duplicate" ? d : t?.date_due ?? ref);
    setDueTouched(!!t?.date_due && t.date_due !== t.date_ref);
    setPaid(state.mode === "edit" ? t?.status === "paid" : false);
    setDatePaid(t?.date_paid ?? d);
    setAccountId(t?.bank_account_id ?? (accounts.length === 1 ? accounts[0].id : ""));
    setMethod(t?.payment_method ?? "");
    setCounterparty(t?.counterparty ?? "");
    setCostCenterId(t?.cost_center_id ?? "");
    setChannel((t?.channel as FinChannel) ?? "");
    setNotes(t?.notes ?? "");
    setPlanned(t?.planned_amount_cents != null ? moneyInput(t.planned_amount_cents) : "");
    setPenalty(t?.penalty_cents ? moneyInput(t.penalty_cents) : "");
    setDeductions(
      (t?.children ?? []).map((c) => ({
        key: k(),
        id: state.mode === "edit" ? c.id : undefined,
        description: c.description,
        value: moneyInput(c.amount_cents),
        category_id: c.category_id,
      }))
    );
    setRepeatMode("none");
    setFreq("month");
    setIntervalN(1);
    setEndMode("never");
    setEndDate("");
    setCount(12);
    setInstallments(3);
    setAmountIs("total");
    setScope("this");
    setMore(!!(t?.counterparty || t?.notes || t?.planned_amount_cents || t?.penalty_cents || t?.cost_center_id));
    setTimeout(() => amountRef.current?.focus(), 60);
  }, [state.open]); // eslint-disable-line react-hooks/exhaustive-deps

  // vencimento acompanha competência até o usuário mexer
  useEffect(() => {
    if (!dueTouched) setDateDue(dateRef);
  }, [dateRef, dueTouched]);

  const amountNum = parseMoney(amount) ?? 0;

  const catByName = (parentName: string, name: string) => {
    const parent = categories.find((c) => !c.parent_id && c.name === parentName && c.type === type);
    return categories.find((c) => c.parent_id === parent?.id && c.name === name)?.id ?? "";
  };

  // canal → categoria de receita automática
  const pickChannel = (ch: FinChannel) => {
    const next = channel === ch ? "" : ch;
    setChannel(next);
    if (type === "revenue" && next) {
      const name = next === "airbnb" ? "Airbnb" : next === "booking" ? "Booking" : next === "direto" ? "Reserva direta" : "";
      const id = name ? catByName("Hospedagem", name) : "";
      if (id) setCategoryId(id);
    }
  };

  const dedCents = (row: DeductionRow): number => {
    const v = row.value.trim();
    if (v.endsWith("%")) {
      const pct = parseMoney(v.slice(0, -1)) ?? 0;
      return Math.round(amountNum * 100 * (pct / 100));
    }
    return Math.round((parseMoney(v) ?? 0) * 100);
  };
  const totalDed = deductions.reduce((s, d) => s + dedCents(d), 0);

  const addDeduction = (kind: "channel" | "commission" | "tax" | "other") => {
    const expense = (parent: string, name: string) => {
      const p = categories.find((c) => !c.parent_id && c.name === parent && c.type === "expense");
      return categories.find((c) => c.parent_id === p?.id && c.name === name)?.id ?? null;
    };
    let row: DeductionRow;
    if (kind === "channel") {
      const isBooking = channel === "booking";
      row = {
        key: k(),
        description: `Comissão ${isBooking ? "Booking" : channel === "airbnb" ? "Airbnb" : "canal"}`,
        value: isBooking ? "15%" : "",
        category_id: expense("Canais e impostos", isBooking ? "Comissão Booking" : "Comissão Airbnb"),
      };
    } else if (kind === "commission") {
      row = { key: k(), description: "Comissão de reservas", value: "3%", category_id: expense("Comissões e bonificações", "Comissão de reservas") };
    } else if (kind === "tax") {
      row = { key: k(), description: "ISS / imposto", value: "5%", category_id: expense("Canais e impostos", "ISS e impostos") };
    } else {
      row = { key: k(), description: "", value: "", category_id: null };
    }
    setDeductions((d) => [...d, row]);
  };

  const preview = useMemo(() => {
    if (repeatMode === "none" || !amountNum) return null;
    const start = dateDue || dateRef;
    if (repeatMode === "installment") {
      const totalCents = Math.round(amountNum * 100) * (amountIs === "each" ? installments : 1);
      const parts = splitInstallments(totalCents, installments);
      const last = addStep(start, freq, (installments - 1) * interval);
      return `${installments}x de ${brl(parts[parts.length - 1])} · total ${brl(totalCents)} · de ${fullDate(start)} a ${fullDate(last)}`;
    }
    const rule = describeRule("recurring", freq, interval);
    const end = endMode === "date" && endDate ? `até ${fullDate(endDate)}` : endMode === "count" ? `${count} vezes` : "sem data para acabar";
    return `${rule} · ${brl(Math.round(amountNum * 100))} · começa em ${fullDate(start)} · ${end}`;
  }, [repeatMode, amountNum, dateDue, dateRef, installments, amountIs, freq, interval, endMode, endDate, count]);

  const valid = amountNum > 0 && description.trim().length > 0 && !!dateRef;

  const save = async (keepOpen: boolean) => {
    if (!valid || saving) return;
    setSaving(true);
    try {
      const body: Record<string, unknown> = {
        type,
        amount: amountNum,
        description: description.trim(),
        property_id: propertyId || null,
        category_id: categoryId || null,
        date_ref: dateRef,
        date_due: dateDue || null,
        status: paid ? "paid" : editing?.status === "canceled" ? "canceled" : "pending",
        date_paid: paid ? datePaid : null,
        bank_account_id: accountId || null,
        payment_method: (method as FinPaymentMethod) || null,
        counterparty: counterparty.trim() || null,
        cost_center_id: costCenterId || null,
        channel: type === "revenue" ? channel || null : null,
        notes: notes.trim() || null,
        planned_amount: planned.trim() ? parseMoney(planned) : null,
        penalty: penalty.trim() ? parseMoney(penalty) ?? 0 : 0,
      };
      const ded = deductions
        .filter((d) => d.description.trim() && dedCents(d) > 0)
        .map((d) => ({ id: d.id, description: d.description.trim(), amount: dedCents(d) / 100, category_id: d.category_id }));
      if (type === "revenue" || ded.length || editing?.children?.length) body.deductions = ded;

      if (editing) {
        if (editing.series_id) body.scope = scope;
        await api(`/api/finance/transactions/${editing.id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        toast({ title: "Lançamento atualizado" });
      } else {
        if (repeatMode !== "none") {
          body.repeat =
            repeatMode === "installment"
              ? { kind: "installment", freq, interval_n: interval, occurrences: installments, amount_is: amountIs }
              : {
                  kind: "recurring",
                  freq,
                  interval_n: interval,
                  end_date: endMode === "date" ? endDate || null : null,
                  occurrences: endMode === "count" ? count : null,
                };
        }
        await api("/api/finance/transactions", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        toast({ title: repeatMode === "none" ? "Lançamento criado" : repeatMode === "installment" ? `${installments} parcelas criadas` : "Lançamento recorrente criado" });
      }
      bump();
      if (keepOpen && !editing) {
        setAmount("");
        setDescription("");
        setPlanned("");
        setPenalty("");
        setDeductions((d) => d.map((x) => ({ ...x, key: k(), id: undefined })));
        setRepeatMode("none");
        setTimeout(() => amountRef.current?.focus(), 30);
      } else {
        onClose();
      }
    } catch (e) {
      toast({ title: "Não deu para salvar", description: e instanceof Error ? e.message : "", variant: "error" });
    } finally {
      setSaving(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      void save(false);
    }
  };

  const isRevenue = type === "revenue";
  const title = editing ? "Editar lançamento" : state.mode === "duplicate" ? "Duplicar lançamento" : isRevenue ? "Nova entrada" : "Nova saída";

  return (
    <Dialog open={state.open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-2xl" onKeyDown={onKeyDown}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-5">
          {/* Tipo */}
          <div className="grid grid-cols-2 gap-1 rounded-xl bg-gray-100 p-1">
            {(["revenue", "expense"] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => {
                  setType(t);
                  if (t !== type) setCategoryId("");
                }}
                className={cn(
                  "h-9 rounded-lg text-sm font-semibold transition",
                  type === t ? (t === "revenue" ? "bg-white text-green-700 shadow-sm" : "bg-white text-rose-700 shadow-sm") : "text-gray-500 hover:text-gray-700"
                )}
              >
                {t === "revenue" ? "↓ Entrada" : "↑ Saída"}
              </button>
            ))}
          </div>

          {/* Valor + descrição */}
          <div className="grid grid-cols-1 sm:grid-cols-[180px_1fr] gap-3">
            <div>
              <label className={labelCls} htmlFor="fin-amount">
                {repeatMode === "installment" ? (amountIs === "total" ? "Valor total" : "Valor da parcela") : "Valor"}
              </label>
              <div className="relative">
                <span className="absolute left-3 top-1/2 -translate-y-1/2 text-sm text-gray-400">R$</span>
                <input
                  id="fin-amount"
                  ref={amountRef}
                  inputMode="decimal"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  onBlur={() => amountNum > 0 && setAmount(moneyInput(Math.round(amountNum * 100)))}
                  placeholder="0,00"
                  className={cn(inputCls, "pl-9 text-lg font-bold font-mono h-11", isRevenue ? "text-green-700" : "text-rose-700")}
                />
              </div>
            </div>
            <div>
              <label className={labelCls} htmlFor="fin-desc">Descrição</label>
              <input
                id="fin-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={isRevenue ? "Ex.: Reserva Booking — Larissa" : "Ex.: Condomínio novembro"}
                className={cn(inputCls, "h-11")}
              />
            </div>
          </div>

          {/* Canal (entradas) */}
          {isRevenue && (
            <div>
              <span className={labelCls}>Canal</span>
              <div className="flex flex-wrap gap-2">
                {(Object.keys(FIN_CHANNEL_LABELS) as FinChannel[]).map((ch) => (
                  <Chip key={ch} active={channel === ch} onClick={() => pickChannel(ch)}>
                    {FIN_CHANNEL_LABELS[ch]}
                  </Chip>
                ))}
              </div>
            </div>
          )}

          {/* Imóvel + categoria */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelCls} htmlFor="fin-prop">Imóvel</label>
              <select id="fin-prop" value={propertyId} onChange={(e) => setPropertyId(e.target.value)} className={inputCls}>
                <option value="">Geral (empresa)</option>
                {properties.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="fin-cat">Categoria</label>
              <select id="fin-cat" value={categoryId} onChange={(e) => setCategoryId(e.target.value)} className={inputCls}>
                <option value="">Sem categoria</option>
                <CategoryOptions categories={categories} type={type} keepId={categoryId} />
              </select>
            </div>
          </div>

          {/* Datas + pago */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 items-end">
            <div>
              <label className={labelCls} htmlFor="fin-ref" title={isRevenue ? "Mês do check-out" : "Mês de referência"}>
                {isRevenue ? "Competência" : "Referência"}
              </label>
              <input id="fin-ref" type="date" value={dateRef} onChange={(e) => setDateRef(e.target.value)} className={inputCls} />
            </div>
            <div>
              <label className={labelCls} htmlFor="fin-due">Vencimento</label>
              <input
                id="fin-due"
                type="date"
                value={dateDue}
                onChange={(e) => {
                  setDateDue(e.target.value);
                  setDueTouched(true);
                }}
                className={inputCls}
              />
            </div>
            <div className="col-span-2 flex items-center gap-3 h-10">
              <button
                type="button"
                role="switch"
                aria-checked={paid}
                onClick={() => setPaid((v) => !v)}
                className={cn("relative w-10 h-6 rounded-full transition shrink-0", paid ? "bg-green-600" : "bg-gray-300")}
              >
                <span className={cn("absolute top-0.5 w-5 h-5 rounded-full bg-white shadow transition", paid ? "left-[18px]" : "left-0.5")} />
              </button>
              <span className="text-sm font-medium text-gray-700 shrink-0">{isRevenue ? "Recebido" : "Pago"}</span>
              {paid && (
                <input type="date" aria-label="Data do pagamento" value={datePaid} onChange={(e) => setDatePaid(e.target.value)} className={cn(inputCls, "min-w-0")} />
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className={labelCls} htmlFor="fin-acc">Conta</label>
              <select id="fin-acc" value={accountId} onChange={(e) => setAccountId(e.target.value)} className={inputCls}>
                <option value="">—</option>
                {accounts.filter((a) => a.is_active || a.id === accountId).map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls} htmlFor="fin-method">Forma de pagamento</label>
              <select id="fin-method" value={method} onChange={(e) => setMethod(e.target.value)} className={inputCls}>
                <option value="">—</option>
                {(Object.keys(FIN_METHOD_LABELS) as FinPaymentMethod[]).map((m) => (
                  <option key={m} value={m}>{FIN_METHOD_LABELS[m]}</option>
                ))}
              </select>
            </div>
          </div>

          {/* Deduções */}
          {(isRevenue || deductions.length > 0) && (
            <div className="rounded-xl border border-gray-200 bg-gray-50/60 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-semibold text-gray-600">Deduções vinculadas (saem da receita)</span>
                <div className="flex gap-1.5 flex-wrap">
                  <Chip onClick={() => addDeduction("channel")}><Plus size={12} /> Taxa do canal</Chip>
                  <Chip onClick={() => addDeduction("commission")}><Plus size={12} /> Comissão</Chip>
                  <Chip onClick={() => addDeduction("tax")}><Plus size={12} /> Imposto</Chip>
                  <Chip onClick={() => addDeduction("other")}><Plus size={12} /> Outra</Chip>
                </div>
              </div>
              {deductions.map((d) => (
                <div key={d.key} className="grid grid-cols-[1fr_110px_auto] sm:grid-cols-[1fr_200px_110px_auto] gap-2 items-center">
                  <input
                    value={d.description}
                    onChange={(e) => setDeductions((l) => l.map((x) => (x.key === d.key ? { ...x, description: e.target.value } : x)))}
                    placeholder="Descrição"
                    className={cn(inputCls, "h-9")}
                  />
                  <select
                    value={d.category_id ?? ""}
                    onChange={(e) => setDeductions((l) => l.map((x) => (x.key === d.key ? { ...x, category_id: e.target.value || null } : x)))}
                    className={cn(inputCls, "h-9 hidden sm:block")}
                    aria-label="Categoria da dedução"
                  >
                    <option value="">Sem categoria</option>
                    <CategoryOptions categories={categories} type="expense" keepId={d.category_id} />
                  </select>
                  <input
                    value={d.value}
                    onChange={(e) => setDeductions((l) => l.map((x) => (x.key === d.key ? { ...x, value: e.target.value } : x)))}
                    placeholder="15% ou 137,85"
                    title={d.value.endsWith("%") ? brl(dedCents(d)) : undefined}
                    className={cn(inputCls, "h-9 font-mono text-right")}
                  />
                  <button type="button" onClick={() => setDeductions((l) => l.filter((x) => x.key !== d.key))} className="p-2 text-gray-400 hover:text-rose-600" aria-label="Remover dedução">
                    <X size={14} />
                  </button>
                </div>
              ))}
              {deductions.length > 0 && amountNum > 0 && (
                <div className="flex justify-end gap-4 text-xs text-gray-600 pt-1">
                  <span>Deduções: <strong className="font-mono text-rose-700">−{brl(totalDed)}</strong></span>
                  <span>Líquido: <strong className="font-mono text-gray-900">{brl(Math.round(amountNum * 100) - totalDed)}</strong></span>
                </div>
              )}
              {deductions.length === 0 && (
                <p className="text-xs text-gray-400">Taxa do Booking, comissão da equipe de reservas, ISS… Ficam ligadas a esta entrada e aparecem separadas no DRE.</p>
              )}
            </div>
          )}

          {/* Repetição / parcelamento */}
          {!editing ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 flex-wrap">
                <Repeat size={14} className="text-gray-400" />
                <Chip active={repeatMode === "none"} onClick={() => setRepeatMode("none")}>Não repete</Chip>
                <Chip active={repeatMode === "recurring"} onClick={() => setRepeatMode("recurring")}>Repetir</Chip>
                <Chip active={repeatMode === "installment"} onClick={() => setRepeatMode("installment")}>Parcelar</Chip>
              </div>
              {repeatMode !== "none" && (
                <div className="rounded-xl border border-brand-200 bg-brand-50/50 p-3 space-y-3">
                  <div className="flex items-center gap-2 flex-wrap text-sm text-gray-700">
                    {repeatMode === "installment" ? (
                      <>
                        <input type="number" min={2} max={120} value={installments} onChange={(e) => setInstallments(Math.max(2, Number(e.target.value) || 2))} className={cn(inputCls, "w-20 h-9")} aria-label="Número de parcelas" />
                        <span>parcelas, uma a cada</span>
                      </>
                    ) : (
                      <span>A cada</span>
                    )}
                    <input type="number" min={1} max={365} value={interval} onChange={(e) => setIntervalN(Math.max(1, Number(e.target.value) || 1))} className={cn(inputCls, "w-16 h-9")} aria-label="Intervalo" />
                    <select value={freq} onChange={(e) => setFreq(e.target.value as FinFreq)} className={cn(inputCls, "w-auto h-9")} aria-label="Frequência">
                      <option value="day">{interval > 1 ? "dias" : "dia"}</option>
                      <option value="week">{interval > 1 ? "semanas" : "semana"}</option>
                      <option value="month">{interval > 1 ? "meses" : "mês"}</option>
                      <option value="year">{interval > 1 ? "anos" : "ano"}</option>
                    </select>
                  </div>
                  {repeatMode === "installment" ? (
                    <div className="flex gap-2">
                      <Chip active={amountIs === "total"} onClick={() => setAmountIs("total")}>O valor é o total</Chip>
                      <Chip active={amountIs === "each"} onClick={() => setAmountIs("each")}>O valor é de cada parcela</Chip>
                    </div>
                  ) : (
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-semibold text-gray-500">Termina:</span>
                      <Chip active={endMode === "never"} onClick={() => setEndMode("never")}>Nunca</Chip>
                      <Chip active={endMode === "date"} onClick={() => setEndMode("date")}>Em uma data</Chip>
                      <Chip active={endMode === "count"} onClick={() => setEndMode("count")}>Após N vezes</Chip>
                      {endMode === "date" && <input type="date" value={endDate} onChange={(e) => setEndDate(e.target.value)} className={cn(inputCls, "w-auto h-8")} aria-label="Data final" />}
                      {endMode === "count" && <input type="number" min={2} max={400} value={count} onChange={(e) => setCount(Math.max(2, Number(e.target.value) || 2))} className={cn(inputCls, "w-20 h-8")} aria-label="Número de vezes" />}
                    </div>
                  )}
                  {preview && <p className="text-xs text-brand-700 font-medium">{preview}</p>}
                </div>
              )}
            </div>
          ) : editing.series_id ? (
            <div className="rounded-xl border border-brand-200 bg-brand-50/50 p-3 space-y-2">
              <p className="text-xs text-brand-700 font-medium">
                <Repeat size={12} className="inline mr-1" />
                {editing.installment_total
                  ? `Parcela ${editing.installment_no}/${editing.installment_total}`
                  : `Lançamento recorrente${editing.series ? ` · ${describeRule(editing.series.kind, editing.series.freq, editing.series.interval_n)}` : ""}`}
                . Aplicar as mudanças em:
              </p>
              <div className="flex gap-2 flex-wrap">
                <Chip active={scope === "this"} onClick={() => setScope("this")}>Só neste</Chip>
                <Chip active={scope === "following"} onClick={() => setScope("following")}>Neste e nos próximos</Chip>
                <Chip active={scope === "all"} onClick={() => setScope("all")}>Em todos</Chip>
              </div>
              <p className="text-[11px] text-gray-500">Datas e status mudam só neste lançamento.</p>
            </div>
          ) : null}

          {/* Mais opções */}
          <button type="button" onClick={() => setMore((v) => !v)} className="flex items-center gap-1 text-xs font-semibold text-gray-500 hover:text-gray-800">
            <ChevronDown size={14} className={cn("transition", more && "rotate-180")} /> Mais opções
          </button>
          {more && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={labelCls} htmlFor="fin-cp">{isRevenue ? "Cliente / hóspede" : "Fornecedor"}</label>
                <input id="fin-cp" value={counterparty} onChange={(e) => setCounterparty(e.target.value)} className={inputCls} />
              </div>
              <div>
                <label className={labelCls} htmlFor="fin-cc">Centro de custo</label>
                <select id="fin-cc" value={costCenterId} onChange={(e) => setCostCenterId(e.target.value)} className={inputCls}>
                  <option value="">—</option>
                  {costCenters.filter((c) => c.is_active || c.id === costCenterId).map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls} htmlFor="fin-planned" title="Valor orçado/esperado, para o previsto × realizado">Valor previsto (opcional)</label>
                <input id="fin-planned" inputMode="decimal" value={planned} onChange={(e) => setPlanned(e.target.value)} placeholder="igual ao valor" className={cn(inputCls, "font-mono")} />
              </div>
              {!isRevenue && (
                <div>
                  <label className={labelCls} htmlFor="fin-pen" title="Multa e juros por atraso pagos pela pessoa física — não entram no resultado do imóvel">
                    Multa/juros fora do imóvel
                  </label>
                  <input id="fin-pen" inputMode="decimal" value={penalty} onChange={(e) => setPenalty(e.target.value)} placeholder="0,00" className={cn(inputCls, "font-mono")} />
                </div>
              )}
              <div className="sm:col-span-2">
                <label className={labelCls} htmlFor="fin-notes">Observações / fonte</label>
                <textarea id="fin-notes" value={notes} onChange={(e) => setNotes(e.target.value)} rows={3} className={cn(inputCls, "h-auto py-2")} />
              </div>
            </div>
          )}
        </DialogBody>
        <DialogFooter className="flex-wrap gap-2">
          <span className="hidden sm:block mr-auto text-[11px] text-gray-400">Ctrl + Enter para salvar</span>
          {!editing && (
            <Button variant="secondary" onClick={() => save(true)} disabled={!valid} loading={saving}>
              Salvar e novo
            </Button>
          )}
          <Button onClick={() => save(false)} disabled={!valid} loading={saving}>
            {editing ? "Salvar" : "Lançar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

