// Base de conhecimento compartilhada com a Mila do site (mesma fonte: milagres-site).
// O site monta o texto a partir dos dados das hospedagens; mudou lá, muda aqui (cache de 1 h).

export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_SHARE_URL || "https://milagres-site.vercel.app").replace(/\/+$/, "");

let cache: { text: string; at: number } | null = null;

export async function siteKnowledge(): Promise<string> {
  if (cache && Date.now() - cache.at < 60 * 60_000) return cache.text;
  try {
    const res = await fetch(`${SITE_URL}/api/agente/base`, { next: { revalidate: 3600 }, signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    cache = { text, at: Date.now() };
    return text;
  } catch (e) {
    console.error("[reservas-ai] base do site indisponível:", e instanceof Error ? e.message : e);
    return cache?.text ?? "";
  }
}

let salesCache: { text: string; at: number } | null = null;

/** Base dos imóveis à venda (mesma da página de vendas e da Mila de Vendas do site), cache de 1 h. */
export async function siteSalesKnowledge(): Promise<string> {
  if (salesCache && Date.now() - salesCache.at < 60 * 60_000) return salesCache.text;
  try {
    const res = await fetch(`${SITE_URL}/api/agente/base-vendas`, { next: { revalidate: 3600 }, signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = await res.text();
    salesCache = { text, at: Date.now() };
    return text;
  } catch (e) {
    console.error("[mila-vendas] base de vendas do site indisponível:", e instanceof Error ? e.message : e);
    return salesCache?.text ?? "";
  }
}

export type SiteAvail = {
  checkin: string;
  checkout: string;
  noites: number;
  hospedes?: number;
  aviso?: string;
  erro?: string;
  itens: { slug: string; nome: string; status: "livre" | "ocupado" | "sem_agenda" | "erro"; alternativas: { checkin: string; checkout: string }[] }[];
};

export async function siteAvailability(q: { checkin: string; checkout: string; hospedes?: number; imoveis?: string[] }): Promise<SiteAvail | { erro: string }> {
  const p = new URLSearchParams({ checkin: q.checkin, checkout: q.checkout });
  if (q.hospedes) p.set("hospedes", String(q.hospedes));
  if (q.imoveis?.length) p.set("imoveis", q.imoveis.join(","));
  try {
    const res = await fetch(`${SITE_URL}/api/agente/disponibilidade?${p}`, { cache: "no-store", signal: AbortSignal.timeout(12000) });
    const data = await res.json();
    if (!res.ok) return { erro: data?.erro ?? `HTTP ${res.status}` };
    return data as SiteAvail;
  } catch (e) {
    return { erro: `agenda indisponível agora (${e instanceof Error ? e.message : "erro"})` };
  }
}

/** Link da página do imóvel para mandar no WhatsApp (marcado como origem WhatsApp no site). */
export const pageLink = (slug?: string) => `${SITE_URL}${slug ? `/imoveis/${slug}` : "/"}?utm_source=whatsapp&utm_medium=reservas`;
