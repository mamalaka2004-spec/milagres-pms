/* eslint-disable @typescript-eslint/no-explicit-any */
// ===========================================================================
// Ponte WhatsApp ⇄ site da Mila.
// Cada conversa do WhatsApp de Reservas tem um código curto (site_code). Todo link do
// site que a Mila manda leva ?m=código; o site lê só o resumo do interesse (função
// mila_ponte no banco) e grava o código na sessão do chat do site. Na volta, a Mila do
// WhatsApp lê o que a pessoa fez no site por esse código.
// ===========================================================================
import { randomBytes } from "crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { SITE_URL } from "./knowledge";

const db = () => createAdminClient();
const ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

function newCode() {
  const b = randomBytes(10);
  return Array.from(b, (x) => ALPHABET[x % ALPHABET.length]).join("");
}

/** Código da conversa para os links do site (cria na primeira vez). */
export async function ensureSiteCode(conv: { id: string; site_code?: string | null }): Promise<string | null> {
  if (conv.site_code) return conv.site_code;
  for (let i = 0; i < 3; i++) {
    const code = newCode();
    const { error } = await (db().from("whatsapp_conversations") as any)
      .update({ site_code: code, site_code_at: new Date().toISOString() })
      .eq("id", conv.id)
      .is("site_code", null);
    if (!error) {
      const { data } = await (db().from("whatsapp_conversations") as any).select("site_code").eq("id", conv.id).maybeSingle();
      return data?.site_code ?? code;
    }
  }
  return null;
}

/** Renova a validade do código (7 dias) quando um link do site é enviado. */
export async function touchSiteCode(convId: string) {
  await (db().from("whatsapp_conversations") as any).update({ site_code_at: new Date().toISOString() }).eq("id", convId);
}

const SITE_RE = new RegExp(`${SITE_URL.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}[^\\s<>"')\\]*]*`, "g");

/** Coloca o código da conversa (e a origem WhatsApp) em todo link do site no texto. */
export function withSiteCode(text: string, code?: string | null, medium: "reservas" | "vendas" = "reservas"): string {
  if (!code || !text) return text;
  return text.replace(SITE_RE, (raw) => {
    const tail = raw.match(/[.,;:!?]+$/)?.[0] ?? "";
    const link = tail ? raw.slice(0, -tail.length) : raw;
    try {
      const u = new URL(link);
      u.searchParams.set("m", code);
      if (!u.searchParams.get("utm_source")) {
        u.searchParams.set("utm_source", "whatsapp");
        u.searchParams.set("utm_medium", medium);
      }
      return u.toString() + tail;
    } catch {
      return raw;
    }
  });
}

export const hasSiteLink = (text: string) => text.includes(SITE_URL);

const when = (iso: string) =>
  new Date(iso).toLocaleString("pt-BR", { timeZone: "America/Maceio", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

/** O que a pessoa fez no site depois de abrir um link da Mila (para o contexto da IA). */
export async function siteActivity(code?: string | null): Promise<{ text: string; sessionId: string } | null> {
  if (!code) return null;
  const { data: sessions } = await (db().from("site_chat_sessions") as any)
    .select("id, created_at, last_at, first_page, last_page, avail_checked, price_checked, wa_clicked")
    .eq("wa_code", code)
    .gte("last_at", new Date(Date.now() - 30 * 86_400_000).toISOString())
    .order("last_at", { ascending: false })
    .limit(2);
  if (!sessions?.length) return null;
  const parts: string[] = [];
  for (const s of sessions as any[]) {
    const { data: msgs } = await (db().from("site_chat_messages") as any)
      .select("role, content, meta")
      .eq("session_id", s.id)
      .order("id", { ascending: true })
      .limit(80);
    const lines = ((msgs ?? []) as any[])
      .filter((m) => m.role !== "event" || ["price", "wa", "platform"].includes(m.meta?.event) || ["video", "agenda", "photos"].includes(m.meta?.data?.ui))
      .slice(-14)
      .map((m) => `${m.role === "user" ? "Pessoa" : m.role === "assistant" ? "Mila (site)" : "Clique"}: ${String(m.content).replace(/\s+/g, " ").slice(0, 220)}`);
    parts.push(
      `Visita ao site em ${when(s.created_at)} (páginas: ${[s.first_page, s.last_page].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).join(" → ") || "início"})` +
        (lines.length ? `\n${lines.join("\n")}` : "\n(só navegou, sem conversar no chat)")
    );
  }
  return { text: parts.join("\n\n"), sessionId: (sessions as any[])[0].id };
}
