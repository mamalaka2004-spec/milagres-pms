/* eslint-disable @typescript-eslint/no-explicit-any */
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { extractListings, geckoExtract, GeckoApiError } from "@/lib/gecko/client";
import { logActivity } from "@/lib/audit/log";
import { loadUnits, norm, resolveUnit, type Unit } from "../resolve";
import { defineTool, ToolError, type ToolContext } from "./types";

/**
 * Ferramentas que leem os anúncios no Airbnb pela GeckoAPI (token já configurado
 * no PMS). Cada chamada consome créditos da Gecko: 1 por anúncio (pdp) e 1 por
 * página de busca (plp).
 */

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use AAAA-MM-DD");

function requireManager(ctx: ToolContext) {
  if (!["admin", "manager"].includes(ctx.user.role)) throw new ToolError("Disponível só para administradores e gerentes.");
}

function listingIdFromUrl(url: string | null): string | null {
  const m = (url || "").match(/rooms\/(\d+)/);
  return m ? m[1] : null;
}

function nights(a: string, b: string) {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}

async function geckoError<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof GeckoApiError) {
      if (/not configured/i.test(err.message)) throw new ToolError("A GeckoAPI não está configurada no PMS (GECKOAPI_TOKEN).");
      throw new ToolError(`A GeckoAPI recusou a consulta: ${err.message}`);
    }
    throw err;
  }
}

/** Procura, em qualquer nível do JSON, campos com cara de preço/estadia mínima (para descobrir o que a Gecko devolve). */
function findPriceLike(obj: unknown, path = "", out: Record<string, unknown> = {}, depth = 0): Record<string, unknown> {
  if (depth > 6 || obj == null) return out;
  if (Array.isArray(obj)) {
    obj.slice(0, 5).forEach((v, i) => findPriceLike(v, `${path}[${i}]`, out, depth + 1));
    return out;
  }
  if (typeof obj === "object") {
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      const p = path ? `${path}.${k}` : k;
      if (/price|preco|total|fee|cleaning|limpeza|minnight|min_night|minimumstay|nightly|rate|discount/i.test(k) && (v == null || typeof v !== "object")) {
        out[p] = v;
      } else if (/price|fee|calendar|pricing/i.test(k) && v && typeof v === "object") {
        out[p] = JSON.stringify(v).slice(0, 600);
      } else {
        findPriceLike(v, p, out, depth + 1);
      }
      if (Object.keys(out).length > 40) break;
    }
  }
  return out;
}

const UNAVAILABLE = /indispon|não disponível|nao disponivel|unavailable|not available|não inclu/i;

function cleanAmenities(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const raw of list) {
    const s = typeof raw === "string" ? raw : raw && typeof raw === "object" ? String((raw as any).title ?? (raw as any).name ?? "") : "";
    const t = s.replace(/\s+/g, " ").trim();
    if (!t || t.length > 80 || UNAVAILABLE.test(t)) continue;
    if (!out.some((x) => norm(x) === norm(t))) out.push(t);
  }
  return out;
}

function amenityCategory(name: string): string {
  const n = norm(name);
  if (/cozinha|geladeira|micro|fogao|forno|cafeteira|chaleira|louca|talher|liquidific|torradeira|freezer|lava louca|panela|utensil|vinho|copo/.test(n)) return "kitchen";
  if (/banheiro|toalha|secador de cabelo|xampu|shampoo|condicionador|sabonete|agua quente|banheira|chuveiro|roupao|bide/.test(n)) return "bathroom";
  if (/cama|travesseiro|cabide|roupa de cama|berco|blackout|guarda roupa|armario|comoda|cortina/.test(n)) return "bedroom";
  if (/piscina|churrasq|jardim|quintal|varanda|patio|praia|rede|espreguic|mobilia externa|area externa|fogueira|deck|lounge|terraco|rooftop/.test(n)) return "outdoor";
  if (/detector|extintor|primeiros socorros|camera|seguranca|alarme|cofre|portaria/.test(n)) return "safety";
  if (/tv|televis|som|alto falante|livro|jogo|streaming|netflix|videogame|piano/.test(n)) return "entertainment";
  if (/acessib|sem degrau|sem escada|elevador|cadeira de rodas/.test(n)) return "accessibility";
  return "general";
}

async function fetchListing(unit: Unit, extra: Record<string, unknown> = {}) {
  if (!unit.airbnb_url) throw new ToolError(`O ${unit.nome} não tem link do Airbnb cadastrado.`);
  const raw: any = await geckoError(() =>
    geckoExtract({ target: "airbnb.com.br", type: "pdp", url: unit.airbnb_url, ...extra })
  );
  const l = raw?.data?.data ?? raw?.data ?? raw;
  return { raw, l };
}

/* ───────────────────────────── ler anúncio ───────────────────────────── */

const airbnbAnuncio = defineTool({
  name: "airbnb_anuncio",
  title: "Ler anúncio no Airbnb (Gecko)",
  description:
    "Lê o anúncio do imóvel no Airbnb pela GeckoAPI (1 crédito): título, tipo, capacidade, nota e avaliações, lista completa de comodidades, política de cancelamento e destaques. Com check_in/check_out, tenta trazer também os campos de preço que a Gecko devolver para essas datas.",
  input: z.object({
    imovel: z.string().min(2),
    check_in: date.optional(),
    check_out: date.optional(),
    hospedes: z.number().int().min(1).max(16).optional(),
  }),
  write: false,
  openWorld: true,
  handler: async (a, ctx) => {
    requireManager(ctx);
    const unit = await resolveUnit(ctx.companyId, a.imovel);
    const extra: Record<string, unknown> = {};
    if (a.check_in && a.check_out) {
      extra.startDate = a.check_in;
      extra.endDate = a.check_out;
      extra.checkIn = a.check_in;
      extra.checkOut = a.check_out;
      extra.currency = "BRL";
      if (a.hospedes) extra.numAdults = a.hospedes;
    }
    const { raw, l } = await fetchListing(unit, extra);
    return {
      imovel: unit.nome,
      titulo: l?.name ?? l?.title ?? null,
      tipo: l?.propertyType ?? l?.roomType ?? null,
      capacidade: l?.personCapacity ?? null,
      nota: l?.aggregateRating?.rating ?? null,
      avaliacoes: l?.aggregateRating?.reviewCount ?? null,
      superhost: l?.isSuperhost ?? l?.host?.isSuperhost ?? null,
      politica_cancelamento: l?.cancellationPolicy ?? null,
      destaques: Array.isArray(l?.highlights) ? l.highlights.slice(0, 10) : [],
      comodidades: cleanAmenities(l?.amenities),
      campos_de_preco: findPriceLike(raw),
      chaves_disponiveis: l && typeof l === "object" ? Object.keys(l).slice(0, 60) : [],
    };
  },
});

/* ───────────────────────────── sincronizar comodidades e nota ───────────────────────────── */

const sincronizarAirbnb = defineTool({
  name: "sincronizar_airbnb",
  title: "Sincronizar comodidades e nota com o Airbnb",
  description:
    "Busca no Airbnb (Gecko, 1 crédito por imóvel em cada etapa) a lista completa de comodidades e a nota de cada anúncio. Na prévia mostra o que entra no PMS; ao confirmar, cadastra as comodidades que faltam (sem remover as existentes) e grava nota/avaliações na página de vendas. Capacidade, quartos e preços não são alterados.",
  input: z.object({
    imovel: z.string().optional().describe("Vazio = todos os imóveis ativos"),
    confirmar: z.boolean().optional().describe("Omitido/false: só prévia. true: aplica (após aprovação do usuário)."),
  }),
  write: true,
  openWorld: true,
  handler: async (a, ctx) => {
    requireManager(ctx);
    const units = a.imovel ? [await resolveUnit(ctx.companyId, a.imovel)] : (await loadUnits(ctx.companyId)).filter((u) => u.airbnb_url);
    const db = createAdminClient() as any;
    const { data: catalog } = await db
      .from("amenities")
      .select("id, name, name_pt")
      .or(`company_id.eq.${ctx.companyId},company_id.is.null`);
    const cat = ((catalog ?? []) as any[]).map((c) => ({ ...c, key: norm(c.name_pt || c.name) }));

    const results: any[] = [];
    for (const u of units) {
      try {
        const { l } = await fetchListing(u);
        const list = cleanAmenities(l?.amenities);
        const { data: current } = await db.from("property_amenities").select("amenity_id").eq("property_id", u.property_id);
        const have = new Set(((current ?? []) as any[]).map((r) => r.amenity_id));
        const novas: string[] = [];
        const ligar: Array<{ nome: string; id: string | null }> = [];
        for (const name of list) {
          const found = cat.find((c) => c.key === norm(name) || norm(c.name) === norm(name));
          if (found && have.has(found.id)) continue;
          ligar.push({ nome: name, id: found?.id ?? null });
          if (!found) novas.push(name);
        }
        results.push({
          u,
          airbnb_total: list.length,
          adicionar: ligar,
          novas_no_catalogo: novas,
          nota: l?.aggregateRating?.rating ?? null,
          avaliacoes: l?.aggregateRating?.reviewCount ?? null,
        });
      } catch (err) {
        results.push({ u, erro: err instanceof Error ? err.message : "falha" });
      }
    }

    const resumo = results.map((r) =>
      r.erro
        ? { imovel: r.u.nome, erro: r.erro }
        : {
            imovel: r.u.nome,
            comodidades_no_airbnb: r.airbnb_total,
            a_adicionar: r.adicionar.length,
            exemplos: r.adicionar.slice(0, 12).map((x: any) => x.nome).join(", "),
            nota: r.nota,
            avaliacoes: r.avaliacoes,
          }
    );

    if (!a.confirmar) {
      return {
        previa: true,
        nada_foi_alterado: true,
        resumo: `Adicionar ${results.reduce((s, r) => s + (r.adicionar?.length || 0), 0)} comodidades vindas do Airbnb em ${results.filter((r) => !r.erro).length} imóvel(is) e atualizar nota/avaliações na página de vendas.`,
        imoveis: resumo,
        proximo_passo: "Mostre a prévia. Se aprovado, chame de novo com confirmar: true (consome os créditos de novo).",
      };
    }

    let added = 0;
    for (const r of results) {
      if (r.erro) continue;
      for (const item of r.adicionar as Array<{ nome: string; id: string | null }>) {
        let id = item.id;
        if (!id) {
          const existing = cat.find((c) => c.key === norm(item.nome));
          if (existing) id = existing.id;
          else {
            const { data: ins } = await db
              .from("amenities")
              .insert({ company_id: ctx.companyId, name: item.nome, name_pt: item.nome, category: amenityCategory(item.nome) })
              .select("id")
              .single();
            id = ins?.id ?? null;
            if (id) cat.push({ id, name: item.nome, name_pt: item.nome, key: norm(item.nome) });
          }
        }
        if (!id) continue;
        const { error } = await db.from("property_amenities").upsert({ property_id: r.u.property_id, amenity_id: id }, { onConflict: "property_id,amenity_id", ignoreDuplicates: true });
        if (!error) added++;
      }
      if (r.nota != null || r.avaliacoes != null) {
        await db
          .from("imoveis_milagres")
          .update({ airbnb_nota: r.nota, airbnb_avaliacoes: r.avaliacoes, updated_at: new Date().toISOString() })
          .eq("property_id", r.u.property_id);
      }
    }
    await logActivity({
      user: ctx.user,
      action: "property.airbnb_sync",
      entityType: "property",
      details: { label: a.imovel || "todos", comodidades_adicionadas: added, via: "mcp" },
    });
    return { feito: true, comodidades_adicionadas: added, imoveis: resumo.map((x: any) => ({ imovel: x.imovel, nota: x.nota, avaliacoes: x.avaliacoes, erro: x.erro })) };
  },
});

/* ───────────────────────────── preço no Airbnb ───────────────────────────── */

const precoAirbnb = defineTool({
  name: "preco_airbnb",
  title: "Preço do anúncio no Airbnb",
  description:
    "Consulta quanto o anúncio do imóvel custa no Airbnb para um período (como o hóspede vê na busca): total, preço riscado quando há desconto e média por noite. Usa a busca da GeckoAPI ao redor do imóvel (1 crédito por página, até 3). Se o imóvel estiver ocupado nas datas, ele não aparece na busca.",
  input: z.object({
    imovel: z.string().min(2),
    check_in: date,
    check_out: date,
    hospedes: z.number().int().min(1).max(16).optional().describe("Padrão: 2"),
  }),
  write: false,
  openWorld: true,
  handler: async (a, ctx) => {
    requireManager(ctx);
    if (a.check_out <= a.check_in) throw new ToolError("check_out precisa ser depois de check_in.");
    const unit = await resolveUnit(ctx.companyId, a.imovel);
    const id = listingIdFromUrl(unit.airbnb_url);
    if (!id) throw new ToolError(`O ${unit.nome} não tem link do Airbnb cadastrado.`);
    const db = createAdminClient() as any;
    const { data: p } = await db.from("properties").select("city, state, latitude, longitude").eq("id", unit.property_id).maybeSingle();
    const place = [p?.city, p?.state, "Brasil"].filter(Boolean).join(", ");
    const slug = encodeURIComponent((p?.city || "Sao Miguel dos Milagres").trim().replace(/\s+/g, "-"));
    const n = nights(a.check_in, a.check_out);
    let credits = 0;
    for (let page = 1; page <= 3; page++) {
      const resp = await geckoError(() =>
        extractListings({
          source: "airbnb",
          url: `https://www.airbnb.com.br/s/${slug}/homes`,
          page,
          address: place,
          startDate: a.check_in,
          endDate: a.check_out,
          numAdults: a.hospedes ?? 2,
          latitude: p?.latitude ?? undefined,
          longitude: p?.longitude ?? undefined,
          lang: "pt-br",
          currency: "BRL",
        })
      );
      credits++;
      const item: any = (resp.data.items || []).find((it: any) => String(it.listingId) === id);
      if (item) {
        return {
          imovel: unit.nome,
          periodo: { check_in: a.check_in, check_out: a.check_out, noites: n },
          hospedes: a.hospedes ?? 2,
          total_brl: item.price ?? null,
          total_sem_desconto_brl: item.regularPrice ?? null,
          media_por_noite_brl: item.price != null && n > 0 ? Math.round((item.price / n) * 100) / 100 : null,
          rotulo_airbnb: item.totalPriceLabel ?? null,
          creditos_gecko: credits,
          observacao: "Total como aparece na busca do Airbnb para o hóspede (inclui taxa de limpeza; pode incluir taxa de serviço do Airbnb).",
        };
      }
      if (!resp.data.nextPage) break;
    }
    return {
      imovel: unit.nome,
      periodo: { check_in: a.check_in, check_out: a.check_out, noites: n },
      encontrado: false,
      creditos_gecko: credits,
      observacao: "O anúncio não apareceu na busca dessas datas (pode estar ocupado, bloqueado ou exigir estadia mínima maior).",
    };
  },
});

export const AIRBNB_TOOLS = [airbnbAnuncio, sincronizarAirbnb, precoAirbnb];
