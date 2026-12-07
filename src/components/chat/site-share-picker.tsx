"use client";

import { useEffect, useRef, useState } from "react";
import { Globe, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils/cn";

/** Endereço do site que já funciona (troque quando o domínio próprio estiver no ar). */
export const SITE_SHARE_URL = (process.env.NEXT_PUBLIC_SITE_SHARE_URL || "https://milagres-site.vercel.app").replace(/\/+$/, "");

export interface SiteShareItem {
  slug: string;
  name: string;
  detail: string;
  image: string;
  url: string;
  caption: string;
}

/**
 * Botão "Enviar site": lista o site e cada imóvel (vindos de /api/compartilhar do site) com a foto.
 * Ao escolher, o composer anexa a foto e preenche a legenda com o link, para a atendente revisar e enviar.
 * Foto com legenda sempre aparece no WhatsApp, ao contrário da prévia automática de link.
 */
export function SiteSharePicker({ onPick, accent = "brand" }: { onPick: (item: SiteShareItem) => void; accent?: "brand" | "amber" }) {
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<SiteShareItem[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    function onDocClick(e: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    }
    if (open) document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [open]);

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next && items === null) {
      setLoading(true);
      setFailed(false);
      try {
        const res = await fetch(`${SITE_SHARE_URL}/api/compartilhar`);
        const json = (await res.json()) as { items?: SiteShareItem[] };
        setItems(json.items || []);
      } catch {
        setFailed(true);
      } finally {
        setLoading(false);
      }
    }
  }

  const accentText = accent === "amber" ? "text-amber-600" : "text-brand-600";

  return (
    <div ref={wrapRef} className="relative">
      <button
        type="button"
        onClick={toggle}
        aria-label="Enviar site (foto + link)"
        title="Enviar site (foto + link)"
        className={cn(
          "p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40",
          open && accentText
        )}
      >
        <Globe size={18} aria-hidden="true" />
      </button>

      {open && (
        <div className="absolute bottom-full left-0 mb-2 w-80 bg-white border border-gray-200 rounded-xl shadow-lg z-30 overflow-hidden">
          <div className="px-3 py-2 border-b border-gray-100">
            <div className="text-[10px] uppercase tracking-wider text-gray-400 font-semibold">Enviar site · foto + link</div>
            <div className="text-[11px] text-gray-500 mt-0.5">Escolha o site ou a casa certa para este hóspede.</div>
          </div>
          <div className="max-h-80 overflow-y-auto scrollbar-thin p-1">
            {loading ? (
              <div className="p-4 flex justify-center text-gray-400"><Loader2 size={16} className="animate-spin" aria-hidden="true" /></div>
            ) : failed ? (
              <div className="p-4 text-center text-[11px] text-gray-400">Não consegui carregar o site agora. Tente de novo.</div>
            ) : (items || []).length === 0 ? (
              <div className="p-4 text-center text-[11px] text-gray-400">Nenhum item.</div>
            ) : (
              (items || []).map((it) => (
                <button
                  key={it.slug}
                  type="button"
                  onClick={() => { onPick(it); setOpen(false); }}
                  className="w-full text-left p-1.5 rounded-lg hover:bg-gray-50 transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40 cursor-pointer flex items-center gap-2.5"
                >
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={it.image} alt="" loading="lazy" className="w-16 h-[34px] rounded-md object-cover bg-gray-100 shrink-0" />
                  <span className="min-w-0">
                    <span className="block text-xs font-semibold text-gray-800 truncate">{it.name}</span>
                    <span className="block text-[10px] text-gray-400 truncate">{it.detail}</span>
                  </span>
                </button>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
}
