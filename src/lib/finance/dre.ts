// ===========================================================================
// Financeiro v2 — DRE (demonstrativo do resultado), lógica pura
//
// Estrutura:
//   Receita bruta
//   (−) Deduções (comissão OTA, impostos, taxas)
//   = Receita líquida
//   (−) Custos operacionais · (−) Comissões e bonificações
//   = Resultado operacional
//   (−) Despesas administrativas · (+) Outras receitas
//   (−) Despesas financeiras · (−) Outras despesas
//   = Resultado líquido
//   (−) Investimentos e melhorias
//   = Resultado após investimentos
//   (−) Repasses e distribuições  → = Saldo final
//
// Cada célula traz três números: previsto, lançado (competência) e realizado
// (pago/recebido). Multa/juros por atraso ficam em penalty_cents e NÃO entram.
// ===========================================================================
import {
  DRE_GROUP_LABELS,
  plannedCents,
  type DreCell,
  type DreGroup,
  type DreLine,
  type FinCategory,
  type FinTransaction,
} from "@/types/finance";

export type DreColumnsMode = "month" | "property";
export type DreRegime = "competencia" | "caixa";

type TxLite = Pick<
  FinTransaction,
  | "type"
  | "status"
  | "amount_cents"
  | "planned_amount_cents"
  | "date_ref"
  | "date_due"
  | "date_paid"
  | "category_id"
  | "property_id"
>;

const SIGN: Record<DreGroup, 1 | -1> = {
  receita_bruta: 1,
  deducoes: -1,
  custos_operacionais: -1,
  comissoes: -1,
  despesas_adm: -1,
  outras_receitas: 1,
  despesas_financeiras: -1,
  investimentos: -1,
  repasses: -1,
  outras_despesas: -1,
};

const zero = (): DreCell => ({ planned: 0, booked: 0, paid: 0 });
function add(c: DreCell, d: DreCell) {
  c.planned += d.planned;
  c.booked += d.booked;
  c.paid += d.paid;
}

export function categoryGroup(
  categoryId: string | null,
  type: "revenue" | "expense",
  byId: Map<string, FinCategory>
): DreGroup {
  const cat = categoryId ? byId.get(categoryId) : undefined;
  if (cat?.dre_group) return cat.dre_group;
  const parent = cat?.parent_id ? byId.get(cat.parent_id) : undefined;
  if (parent?.dre_group) return parent.dre_group;
  return type === "revenue" ? "receita_bruta" : "outras_despesas";
}

export function columnKeyFor(t: TxLite, mode: DreColumnsMode, regime: DreRegime): string {
  if (mode === "property") return t.property_id || "_none";
  const d = regime === "caixa" ? t.date_paid || t.date_due || t.date_ref : t.date_ref;
  return String(d).slice(0, 7);
}

export function buildDre(
  txs: TxLite[],
  categories: FinCategory[],
  columns: Array<{ key: string; label: string }>,
  mode: DreColumnsMode,
  regime: DreRegime
): DreLine[] {
  const byId = new Map(categories.map((c) => [c.id, c]));
  const colKeys = columns.map((c) => c.key);

  // group → categoryKey → cell per column
  const groups = new Map<DreGroup, Map<string, { label: string; values: Record<string, DreCell> }>>();

  for (const t of txs) {
    if (t.status === "canceled") continue;
    const group = categoryGroup(t.category_id, t.type, byId);
    const col = columnKeyFor(t, mode, regime);
    if (!colKeys.includes(col)) continue;
    const cat = t.category_id ? byId.get(t.category_id) : undefined;
    const parent = cat?.parent_id ? byId.get(cat.parent_id) : undefined;
    const catKey = cat ? `cat:${cat.id}` : `none:${t.type}`;
    const catLabel = cat ? (parent ? cat.name : cat.name) : "Sem categoria";
    if (!groups.has(group)) groups.set(group, new Map());
    const g = groups.get(group)!;
    if (!g.has(catKey)) g.set(catKey, { label: catLabel, values: {} });
    const row = g.get(catKey)!;
    const cell = (row.values[col] ||= zero());
    const planned = plannedCents(t);
    cell.planned += planned;
    cell.booked += t.amount_cents;
    if (t.status === "paid") cell.paid += t.amount_cents;
  }

  const groupLine = (group: DreGroup): DreLine => {
    const cats = groups.get(group) || new Map();
    const children: DreLine[] = [];
    const values: Record<string, DreCell> = {};
    const total = zero();
    for (const k of colKeys) values[k] = zero();
    for (const [key, row] of cats) {
      const ct = zero();
      const vals: Record<string, DreCell> = {};
      for (const k of colKeys) {
        vals[k] = row.values[k] || zero();
        add(ct, vals[k]);
        add(values[k], vals[k]);
      }
      add(total, ct);
      children.push({ key, label: row.label, kind: "category", group, sign: SIGN[group], values: vals, total: ct });
    }
    children.sort((a, b) => b.total.booked - a.total.booked);
    return { key: group, label: DRE_GROUP_LABELS[group], kind: "group", group, sign: SIGN[group], values, total, children };
  };

  const totalLine = (key: string, label: string, parts: DreLine[]): DreLine => {
    const values: Record<string, DreCell> = {};
    const total = zero();
    for (const k of colKeys) values[k] = zero();
    for (const p of parts) {
      for (const k of colKeys) {
        const v = p.kind === "total" ? p.values[k] : { planned: p.values[k].planned * p.sign, booked: p.values[k].booked * p.sign, paid: p.values[k].paid * p.sign };
        add(values[k], v);
      }
    }
    for (const k of colKeys) add(total, values[k]);
    return { key, label, kind: "total", sign: 1, values, total };
  };

  const rb = groupLine("receita_bruta");
  const ded = groupLine("deducoes");
  const rl = totalLine("receita_liquida", "Receita líquida", [rb, ded]);
  const co = groupLine("custos_operacionais");
  const com = groupLine("comissoes");
  const ro = totalLine("resultado_operacional", "Resultado operacional", [rl, co, com]);
  const adm = groupLine("despesas_adm");
  const outR = groupLine("outras_receitas");
  const fin = groupLine("despesas_financeiras");
  const outD = groupLine("outras_despesas");
  const rlq = totalLine("resultado_liquido", "Resultado líquido", [ro, adm, outR, fin, outD]);
  const inv = groupLine("investimentos");
  const rai = totalLine("resultado_pos_invest", "Resultado após investimentos", [rlq, inv]);
  const rep = groupLine("repasses");
  const sf = totalLine("saldo_final", "Saldo após repasses", [rai, rep]);

  const hasAny = (l: DreLine) => (l.children?.length ?? 0) > 0;
  const lines: DreLine[] = [rb, ded, rl, co, com, ro];
  for (const l of [adm, outR, fin, outD]) if (hasAny(l)) lines.push(l);
  lines.push(rlq);
  if (hasAny(inv)) lines.push(inv, rai);
  if (hasAny(rep)) lines.push(rep, sf);
  return lines;
}

/** Linha de resultado usada para a divisão entre sócios. */
export function resultLine(lines: DreLine[]): DreLine | undefined {
  return (
    lines.find((l) => l.key === "resultado_pos_invest") ||
    lines.find((l) => l.key === "resultado_liquido")
  );
}

/** Meses YYYY-MM entre duas datas (inclusive). */
export function monthsBetween(from: string, to: string): string[] {
  const out: string[] = [];
  let y = Number(from.slice(0, 4));
  let m = Number(from.slice(5, 7));
  const ty = Number(to.slice(0, 4));
  const tm = Number(to.slice(5, 7));
  while (y < ty || (y === ty && m <= tm)) {
    out.push(`${y}-${String(m).padStart(2, "0")}`);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
    if (out.length > 60) break;
  }
  return out;
}

const MONTHS_PT = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
export function monthLabel(ym: string): string {
  return `${MONTHS_PT[Number(ym.slice(5, 7)) - 1]}/${ym.slice(2, 4)}`;
}
