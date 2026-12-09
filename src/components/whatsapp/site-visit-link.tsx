"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Globe } from "lucide-react";
import { createClient } from "@/lib/supabase/client";

/**
 * "Esteve no site": liga a conversa do WhatsApp à conversa do chat do site
 * (pelo código dos links que a Mila manda ou pela sessão que ela já leu).
 */
export function SiteVisitLink({ conv }: { conv: { id: string; site_code?: string | null; ai_profile?: Record<string, unknown> | null } }) {
  const supabase = useMemo(() => createClient(), []);
  const db = supabase as unknown as { from: (t: string) => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const [session, setSession] = useState<{ id: string; msg_count: number } | null>(null);
  const known = typeof conv.ai_profile?.site_sessao === "string" ? (conv.ai_profile.site_sessao as string) : null;

  useEffect(() => {
    let off = false;
    setSession(null);
    (async () => {
      if (conv.site_code) {
        const { data } = await db.from("site_chat_sessions").select("id, msg_count").eq("wa_code", conv.site_code).order("last_at", { ascending: false }).limit(1);
        if (!off && data?.[0]) return setSession(data[0]);
      }
      if (known) {
        const { data } = await db.from("site_chat_sessions").select("id, msg_count").eq("id", known).maybeSingle();
        if (!off && data) setSession(data);
      }
    })();
    return () => {
      off = true;
    };
  }, [db, conv.id, conv.site_code, known]);

  if (!session) return null;
  return (
    <Link
      href={`/mila?s=${session.id}`}
      title="Abrir a conversa desta pessoa no chat do site"
      className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-sky-50 px-2 py-1.5 text-xs font-medium text-sky-700 ring-1 ring-sky-100 hover:bg-sky-100"
    >
      <Globe size={14} />
      <span className="hidden sm:inline">Esteve no site</span>
    </Link>
  );
}
