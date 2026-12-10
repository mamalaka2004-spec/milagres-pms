/* eslint-disable @typescript-eslint/no-explicit-any */
import { createAdminClient } from "@/lib/supabase/admin";
import { ToolError } from "./tools/types";

/**
 * Resolve um imóvel pelo jeito que a equipe fala ("Mar Bella", "Kanui 201",
 * "Villa Green", "tamona-18", código MIL-AB-…). Os imóveis no PMS têm o título
 * do anúncio do Airbnb como nome; o nome curto vem do guia da unidade.
 */

export interface Unit {
  property_id: string;
  nome: string; // nome curto (guia) ou do anúncio
  anuncio: string; // título do anúncio no PMS
  codigo: string;
  slug: string;
  unit_code: string | null;
  status: string;
  max_hospedes: number;
  quartos: number;
  banheiros: number;
  min_noites: number;
  airbnb_url: string | null;
  booking_url: string | null;
  foto: string | null;
}

/** Apelidos usados pela equipe que não aparecem no nome do guia. */
const ALIASES: Record<string, string> = {
  "mar bella": "kanui-201",
  marbella: "kanui-201",
  "cobertura mar bella": "kanui-201",
  "duplex 116": "duplex-kanui-116",
  "kanui 116": "duplex-kanui-116",
};

export function norm(s: string | null | undefined): string {
  return (s || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export async function loadUnits(companyId: string, opts: { includeInactive?: boolean } = {}): Promise<Unit[]> {
  const db = createAdminClient() as any;
  let pq = db
    .from("properties")
    .select("id, name, code, slug, status, max_guests, bedrooms, bathrooms, min_nights, airbnb_listing_url, booking_listing_url, cover_image_url")
    .eq("company_id", companyId)
    .is("deleted_at", null)
    .order("name");
  if (!opts.includeInactive) pq = pq.eq("status", "active");
  const [{ data: props }, { data: guides }] = await Promise.all([
    pq,
    db.from("property_guides").select("unit_code, name, property_id").eq("company_id", companyId).eq("active", true),
  ]);
  const guideByProp = new Map<string, { unit_code: string; name: string }>();
  for (const g of (guides ?? []) as any[]) if (g.property_id) guideByProp.set(g.property_id, g);
  return ((props ?? []) as any[]).map((p) => {
    const g = guideByProp.get(p.id);
    return {
      property_id: p.id,
      nome: g?.name || p.name,
      anuncio: p.name,
      codigo: p.code,
      slug: p.slug,
      unit_code: g?.unit_code ?? null,
      status: p.status,
      max_hospedes: p.max_guests,
      quartos: p.bedrooms,
      banheiros: p.bathrooms,
      min_noites: p.min_nights,
      airbnb_url: p.airbnb_listing_url ?? null,
      booking_url: p.booking_listing_url ?? null,
      foto: p.cover_image_url ?? null,
    };
  });
}

export function matchUnits(units: Unit[], query: string): Unit[] {
  const raw = query.trim();
  if (!raw) return [];
  const q = norm(raw);
  const alias = ALIASES[q];
  const exact = units.filter(
    (u) =>
      u.property_id === raw ||
      u.codigo.toLowerCase() === raw.toLowerCase() ||
      u.slug === raw ||
      (u.unit_code && (u.unit_code === raw || u.unit_code === alias || norm(u.unit_code) === q)) ||
      norm(u.nome) === q
  );
  if (exact.length) return exact;
  const tokens = q.split(" ").filter(Boolean);
  return units.filter((u) => {
    const hay = `${norm(u.nome)} ${norm(u.anuncio)} ${norm(u.unit_code)} ${norm(u.codigo)}`;
    return tokens.every((t) => hay.includes(t));
  });
}

export async function resolveUnit(companyId: string, query: string): Promise<Unit> {
  const units = await loadUnits(companyId, { includeInactive: true });
  const found = matchUnits(units, query);
  if (found.length === 1) return found[0];
  const options = (found.length ? found : units).map((u) => `${u.nome} (${u.codigo})`).join("; ");
  if (found.length === 0) throw new ToolError(`Imóvel "${query}" não encontrado no PMS. Imóveis cadastrados: ${options}`);
  throw new ToolError(`"${query}" corresponde a mais de um imóvel: ${options}. Especifique melhor.`);
}

export async function resolveReservationId(companyId: string, codeOrId: string): Promise<string> {
  const db = createAdminClient() as any;
  const v = codeOrId.trim();
  const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
  const { data } = await db
    .from("reservations")
    .select("id")
    .eq("company_id", companyId)
    .is("deleted_at", null)
    .eq(isUuid ? "id" : "booking_code", isUuid ? v : v.toUpperCase())
    .maybeSingle();
  if (!data) throw new ToolError(`Reserva "${v}" não encontrada.`);
  return data.id as string;
}

/** Dinheiro do banco (centavos) → número em reais com 2 casas. */
export function brl(cents: number | null | undefined): number | null {
  if (cents == null) return null;
  return Math.round(cents) / 100;
}

export function todayBR(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo" }).format(new Date());
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}
