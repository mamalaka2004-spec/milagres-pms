// ===========================================================================
// Financeiro v2 — recorrência e parcelamento (lógica pura, sem banco)
// Datas sempre em "YYYY-MM-DD" e calculadas em UTC para não escorregar de dia.
// ===========================================================================
import type { FinFreq } from "@/types/finance";

export function parseYmd(s: string): Date {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

export function toYmd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function daysInMonth(y: number, m0: number): number {
  return new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
}

/**
 * Soma `n` passos de `freq` a uma data. Para mês/ano o dia é preso ao último
 * dia do mês (31/01 + 1 mês = 28/02), sempre a partir da data de início — assim
 * a série volta para o dia 31 nos meses que têm 31.
 */
export function addStep(start: string, freq: FinFreq, n: number): string {
  const d = parseYmd(start);
  if (freq === "day") {
    d.setUTCDate(d.getUTCDate() + n);
    return toYmd(d);
  }
  if (freq === "week") {
    d.setUTCDate(d.getUTCDate() + n * 7);
    return toYmd(d);
  }
  const months = freq === "month" ? n : n * 12;
  const y = d.getUTCFullYear();
  const m0 = d.getUTCMonth() + months;
  const ty = y + Math.floor(m0 / 12);
  const tm = ((m0 % 12) + 12) % 12;
  const day = Math.min(d.getUTCDate(), daysInMonth(ty, tm));
  return toYmd(new Date(Date.UTC(ty, tm, day)));
}

/** Diferença em dias entre duas datas YYYY-MM-DD (b − a). */
export function diffDays(a: string, b: string): number {
  return Math.round((parseYmd(b).getTime() - parseYmd(a).getTime()) / 86400000);
}

export interface SeriesRule {
  freq: FinFreq;
  interval_n: number;
  start_date: string;
  end_date?: string | null;
  occurrences?: number | null;
}

/** Quantas ocorrências gerar de uma vez quando a série não tem fim. */
export const OPEN_SERIES_HORIZON_MONTHS = 12;
/** Teto de segurança para não criar milhares de linhas por engano. */
export const MAX_OCCURRENCES = 400;

/**
 * Datas das ocorrências de índice `fromIndex` em diante até o fim da regra
 * (ou até `horizon`, quando a série é aberta). Índice 0 = start_date.
 */
export function occurrenceDates(rule: SeriesRule, fromIndex = 0, horizon?: string): Array<{ index: number; date: string }> {
  const out: Array<{ index: number; date: string }> = [];
  const limitCount = rule.occurrences ?? null;
  const limitDate = rule.end_date ?? null;
  const open = !limitCount && !limitDate;
  const hz = horizon ?? addStep(rule.start_date, "month", OPEN_SERIES_HORIZON_MONTHS);
  for (let i = fromIndex; i < fromIndex + MAX_OCCURRENCES; i++) {
    if (limitCount && i >= limitCount) break;
    const date = addStep(rule.start_date, rule.freq, i * rule.interval_n);
    if (limitDate && date > limitDate) break;
    if (open && date > hz) break;
    out.push({ index: i, date });
  }
  return out;
}

/**
 * Divide um total em `n` parcelas inteiras (centavos). A diferença de
 * arredondamento vai para a primeira parcela, como no cartão.
 */
export function splitInstallments(totalCents: number, n: number): number[] {
  const base = Math.floor(totalCents / n);
  const rest = totalCents - base * n;
  return Array.from({ length: n }, (_, i) => (i === 0 ? base + rest : base));
}

/** Texto curto da regra: "Mensal", "A cada 2 semanas", "12x". */
export function describeRule(kind: "recurring" | "installment", freq: FinFreq, interval: number, occurrences?: number | null): string {
  if (kind === "installment") return `${occurrences ?? "?"}x`;
  const names: Record<FinFreq, [string, string, string]> = {
    day: ["Diária", "dia", "dias"],
    week: ["Semanal", "semana", "semanas"],
    month: ["Mensal", "mês", "meses"],
    year: ["Anual", "ano", "anos"],
  };
  const [single, , plural] = names[freq];
  return interval === 1 ? single : `A cada ${interval} ${plural}`;
}
