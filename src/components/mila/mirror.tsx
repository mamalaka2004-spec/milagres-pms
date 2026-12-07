"use client";

/* eslint-disable @next/next/no-img-element */
// ===========================================================================
// Espelho do chat do site: mostra no PMS o que o visitante viu na tela —
// convite, respostas com negrito/listas/links, cartões de disponibilidade,
// cartões de imóvel, preço visto e cada clique (agenda, vídeo, Airbnb, WhatsApp).
// Os dados vêm de site_chat_messages.meta (gravado pelo site) e o catálogo
// (nome, foto, resumo) do endpoint público do site /api/compartilhar.
// ===========================================================================
import { useEffect, useState, type ReactNode } from "react";
import { format } from "date-fns";
import {
  CalendarDays, ExternalLink, Eye, Hand, MessageCircle, MousePointerClick, Play, Sparkles, Tag, X,
} from "lucide-react";
import { cn } from "@/lib/utils/cn";

export const SITE_URL = (process.env.NEXT_PUBLIC_SITE_SHARE_URL || "https://milagres-site.vercel.app").replace(/\/+$/, "");

export type MirrorMsg = {
  id: number;
  created_at: string;
  role: "user" | "assistant" | "event";
  content: string;
  page: string | null;
  meta: Record<string, unknown> | null;
};
type Item = { slug: string; name: string; detail?: string; image?: string; url?: string };
type Disp = { checkin: string; checkout: string; noites: number; hospedes?: number; itens: { slug: string; status: string; alternativas?: { checkin: string; checkout: string }[] }[] };

let catalogCache: Record<string, Item> | null = null;
export function useCatalog() {
  const [cat, setCat] = useState<Record<string, Item>>(catalogCache ?? {});
  useEffect(() => {
    if (catalogCache) return;
    fetch(`${SITE_URL}/api/compartilhar`)
      .then((r) => r.json())
      .then((j: { items?: Item[] }) => {
        catalogCache = Object.fromEntries((j.items ?? []).map((i) => [i.slug, i]));
        setCat(catalogCache);
      })
      .catch(() => {});
  }, []);
  return cat;
}

const br = (iso: string) => iso.split("-").reverse().slice(0, 2).join("/");
const brl = (n: number) => n.toLocaleString("pt-BR", { style: "currency", currency: "BRL", maximumFractionDigits: 0 });
const reveillon = (a: string, b: string) => [Number(a.slice(0, 4)), Number(a.slice(0, 4)) + 1].some((y) => `${y}-12-31` >= a && `${y}-12-31` < b);
const nameOf = (cat: Record<string, Item>, slug?: unknown) => (typeof slug === "string" ? cat[slug]?.name ?? slug : "");

/** Markdown leve das respostas da Mila: **negrito**, [texto](link), links soltos e listas. */
export function Md({ text }: { text: string }) {
  const inline = (s: string, k: string): ReactNode[] =>
    s.split(/(\*\*[^*]+\*\*|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s)]+)/g).map((part, i) => {
      if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={k + i}>{part.slice(2, -2)}</strong>;
      const md = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
      if (md) return <a key={k + i} href={md[2]} target="_blank" rel="noopener noreferrer" className="underline">{md[1]}</a>;
      if (/^https?:\/\//.test(part)) return <a key={k + i} href={part} target="_blank" rel="noopener noreferrer" className="underline break-all">{part.replace(/^https?:\/\//, "").replace(/\?.*$/, "")}</a>;
      return part;
    });
  const blocks = text.split(/\n{2,}/);
  return (
    <>
      {blocks.map((b, bi) => {
        const lines = b.split("\n");
        if (lines.every((l) => /^\s*([-•*]|\d+[.)])\s+/.test(l)))
          return (
            <ul key={bi} className="my-1 list-disc space-y-0.5 pl-4">
              {lines.map((l, li) => <li key={li}>{inline(l.replace(/^\s*([-•*]|\d+[.)])\s+/, ""), `${bi}-${li}-`)}</li>)}
            </ul>
          );
        return (
          <p key={bi} className={bi ? "mt-2" : ""}>
            {lines.map((l, li) => (
              <span key={li}>{li ? <br /> : null}{inline(l, `${bi}-${li}-`)}</span>
            ))}
          </p>
        );
      })}
    </>
  );
}

const Btn = ({ children, wa }: { children: ReactNode; wa?: boolean }) => (
  <span className={cn("rounded-full border px-2 py-0.5 text-[10.5px] font-medium", wa ? "border-emerald-600 bg-emerald-600 text-white" : "border-gray-300 bg-white text-gray-600")}>{children}</span>
);

/** Cartão de disponibilidade, como apareceu no chat do site. */
export function DispCard({ d, cat }: { d: Disp; cat: Record<string, Item> }) {
  const rev = reveillon(d.checkin, d.checkout);
  return (
    <div className="w-full max-w-[420px] rounded-2xl border border-gray-200 bg-white p-3 text-xs shadow-sm">
      <div className="mb-1.5 flex items-baseline justify-between border-b border-gray-100 pb-1.5">
        <span className="font-semibold text-gray-800">{br(d.checkin)} → {br(d.checkout)}</span>
        <span className="text-[11px] text-gray-500">{d.noites} noites{d.hospedes ? ` · ${d.hospedes} hóspedes` : ""}</span>
      </div>
      {d.itens.map((it) => {
        const p = cat[it.slug];
        const tag = it.status === "livre" ? ["Livre", "bg-emerald-50 text-emerald-700"] : it.status === "ocupado" ? ["Ocupado", "bg-gray-100 text-gray-500"] : ["Confirmar", "bg-amber-50 text-amber-700"];
        return (
          <div key={it.slug} className="grid grid-cols-[44px_minmax(0,1fr)] gap-2 border-b border-gray-50 py-1.5 last:border-0">
            {p?.image ? <img src={p.image} alt="" className="h-11 w-11 rounded-lg object-cover" loading="lazy" /> : <div className="h-11 w-11 rounded-lg bg-gray-100" />}
            <div className="min-w-0">
              <div className="flex items-center justify-between gap-2">
                <span className="truncate font-semibold text-gray-800">{p?.name ?? it.slug}</span>
                <span className={cn("shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold", tag[1])}>{tag[0]}</span>
              </div>
              {it.status === "livre" && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {rev ? <Btn wa>Consultar pacote de Réveillon</Btn> : <><Btn wa>Reservar estas datas</Btn><Btn>Ver preço</Btn></>}
                </div>
              )}
              {it.status === "ocupado" && (it.alternativas?.length ?? 0) > 0 && (
                <div className="mt-1 flex flex-wrap items-center gap-1 text-[10.5px] text-gray-500">
                  Livre em: {it.alternativas!.map((a) => <Btn key={a.checkin}>{br(a.checkin)} → {br(a.checkout)}</Btn>)}
                </div>
              )}
              {it.status !== "livre" && it.status !== "ocupado" && <div className="mt-1"><Btn>Confirmar com a equipe</Btn></div>}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Cartões de imóvel que o chat mostrou abaixo da resposta. */
export function PropCards({ slugs, cat }: { slugs: string[]; cat: Record<string, Item> }) {
  return (
    <div className="grid w-full max-w-[520px] grid-cols-1 gap-2 sm:grid-cols-2">
      {slugs.map((s) => {
        const p = cat[s];
        return (
          <div key={s} className="overflow-hidden rounded-xl border border-gray-200 bg-white text-xs shadow-sm">
            {p?.image ? <img src={p.image} alt="" className="h-24 w-full object-cover" loading="lazy" /> : <div className="h-24 bg-gray-100" />}
            <div className="space-y-1 p-2">
              <div className="font-semibold text-gray-800">{p?.name ?? s}</div>
              {p?.detail && <div className="text-[11px] text-gray-500">{p.detail}</div>}
              <div className="flex flex-wrap gap-1"><Btn>Agenda</Btn><Btn>Vídeo tour</Btn><Btn>Fotos e detalhes</Btn><Btn wa>Reservar</Btn></div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** Um clique ou ação do visitante dentro do chat. */
export function EventRow({ m, cat }: { m: MirrorMsg; cat: Record<string, Item> }) {
  const meta = (m.meta ?? {}) as Record<string, unknown>;
  const data = (meta.data ?? {}) as Record<string, unknown>;
  const ui = String(data.ui ?? "");
  const time = format(new Date(m.created_at), "HH:mm");

  if (ui === "nudge")
    return (
      <div className="flex justify-start">
        <div className="max-w-[85%] rounded-2xl rounded-bl-md border border-dashed border-brand-300 bg-white px-3 py-2 text-sm text-gray-700">
          <span className="mb-0.5 flex items-center gap-1 text-[10px] font-semibold uppercase text-brand-600"><Sparkles size={11} /> Convite automático da Mila</span>
          {String(data.text ?? m.content)}
          <div className="mt-1 text-[10px] text-gray-400">{time}{m.page ? ` · ${m.page === "inicio" ? "página inicial" : m.page}` : ""}</div>
        </div>
      </div>
    );

  if (meta.event === "price" && typeof data.total === "number") {
    const bd = Array.isArray(data.breakdown) ? (data.breakdown as { description: string; value: number }[]) : [];
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <span className="flex items-center gap-1 font-semibold"><Tag size={12} /> Tocou em Ver preço · {nameOf(cat, data.slug)}</span>
          <div className="mt-1 text-base font-bold text-gray-900">{brl(data.total)} <span className="text-xs font-normal text-gray-500">total no Airbnb</span></div>
          {typeof data.checkin === "string" && typeof data.checkout === "string" && <div>{br(data.checkin)} → {br(data.checkout)}</div>}
          {bd.map((b) => <div key={b.description}>{b.description}</div>)}
          <div className="mt-0.5 text-[10px] text-amber-700/70">{time}</div>
        </div>
      </div>
    );
  }

  const icon =
    ui === "open" ? <Hand size={11} /> :
    ui === "nudge_close" ? <X size={11} /> :
    ui === "video" ? <Play size={11} /> :
    ui === "agenda" ? <CalendarDays size={11} /> :
    ui === "photos" ? <Eye size={11} /> :
    meta.event === "wa" ? <MessageCircle size={11} /> :
    meta.event === "platform" ? <ExternalLink size={11} /> :
    <MousePointerClick size={11} />;
  const tone = meta.event === "wa" ? "bg-emerald-50 text-emerald-800 ring-emerald-200" : ui === "nudge_close" ? "bg-gray-50 text-gray-500 ring-gray-200" : "bg-amber-50 text-amber-800 ring-amber-200";
  return (
    <div className="flex justify-center">
      <span className={cn("inline-flex max-w-[92%] items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] ring-1", tone)}>
        {icon}
        <span className="truncate">{m.content}</span>
        <span className="opacity-60">· {time}</span>
      </span>
    </div>
  );
}
