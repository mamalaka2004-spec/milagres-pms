"use client";

import { useEffect, useRef, useState } from "react";
import { Bot, BotOff, Clock, Hand, Loader2, Play, UserRound } from "lucide-react";
import { cn } from "@/lib/utils/cn";

/** Campos da IA de Reservas na conversa (migration 043; fora dos tipos gerados). */
export interface AiConvFields {
  id: string;
  ai_active: boolean;
  ai_pause_mode?: "auto" | "manual" | null;
  ai_resume_at?: string | null;
  ai_paused_reason?: string | null;
  ai_reply_due_at?: string | null;
  ai_followup_due_at?: string | null;
  ai_profile?: Record<string, unknown> | null;
}

const TIPO: Record<string, string> = {
  lead: "Lead",
  diz_ter_reserva: "Diz ter reserva",
  hospede_confirmado: "Hóspede confirmado",
  hospedado: "Hospedado agora",
  pos_estadia: "Pós-estadia",
  outro: "Outro",
};
const ORIGEM: Record<string, string> = {
  direto: "Direto",
  indicacao: "Indicação",
  instagram: "Instagram",
  site_mila: "Site (Mila)",
  airbnb: "Airbnb",
  booking: "Booking",
  google: "Google",
  outro: "Outra origem",
};
const hhmm = (iso: string) =>
  new Date(iso).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

async function post(id: string, body: unknown) {
  const res = await fetch(`/api/whatsapp/conversations/${id}/ai`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || json.success === false) throw new Error(json.error || "Falha ao atualizar a IA");
  return json.data;
}

/** Botão da IA no topo da conversa: pausar com retomada, pausar sem retomada ou reativar. */
export function AiControl({ conv, onChanged }: { conv: AiConvFields; onChanged: () => void }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    if (open) document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [open]);

  const act = async (body: unknown) => {
    setBusy(true);
    setErr(null);
    try {
      await post(conv.id, body);
      setOpen(false);
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={conv.ai_active ? "IA ativa: opções" : "IA pausada: opções"}
        className={cn(
          "inline-flex items-center gap-1.5 px-2.5 h-8 rounded-lg text-xs font-semibold transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40",
          conv.ai_active ? "bg-brand-500/10 text-brand-600" : "bg-gray-100 text-gray-500 hover:bg-gray-200"
        )}
      >
        {busy ? <Loader2 size={15} className="animate-spin" /> : conv.ai_active ? <Bot size={15} /> : <BotOff size={15} />}
        <span className="hidden sm:inline">{conv.ai_active ? "IA ativa" : "Manual"}</span>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-9 z-30 w-64 rounded-xl border border-gray-200 bg-white p-1.5 shadow-lg">
          {conv.ai_active ? (
            <>
              <MenuItem icon={<Clock size={14} />} title="Pausar por 12 h" hint="Volta sozinha depois, se ninguém da equipe falar" onClick={() => act({ action: "pause", hours: 12 })} />
              <MenuItem icon={<Clock size={14} />} title="Pausar por 24 h" hint="Volta sozinha amanhã" onClick={() => act({ action: "pause", hours: 24 })} />
              <MenuItem icon={<Hand size={14} />} title="Pausar até eu reativar" hint="Sem retomada automática" onClick={() => act({ action: "pause", hours: null })} />
            </>
          ) : (
            <MenuItem icon={<Play size={14} />} title="Reativar a IA" hint="Ela responde a próxima mensagem do contato, lendo a conversa" onClick={() => act({ action: "resume" })} />
          )}
          {err && <p className="px-2 py-1 text-[11px] text-red-500">{err}</p>}
        </div>
      )}
    </div>
  );
}

function MenuItem({ icon, title, hint, onClick }: { icon: React.ReactNode; title: string; hint: string; onClick: () => void }) {
  return (
    <button role="menuitem" onClick={onClick} className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40">
      <span className="mt-0.5 text-gray-500">{icon}</span>
      <span>
        <span className="block text-xs font-semibold text-gray-800">{title}</span>
        <span className="block text-[11px] text-gray-500">{hint}</span>
      </span>
    </button>
  );
}

/** Faixa abaixo do topo: estado da IA, perfil do contato e o motivo da passagem para a equipe. */
export function AiBanner({ conv, onChanged }: { conv: AiConvFields; onChanged: () => void }) {
  const p = (conv.ai_profile ?? {}) as Record<string, unknown>;
  const handoff = p.handoff as { motivo?: string; resumo?: string } | undefined;
  const chips = [
    p.tipo ? TIPO[String(p.tipo)] ?? String(p.tipo) : null,
    p.origem ? ORIGEM[String(p.origem)] ?? String(p.origem) : null,
    p.indicado_por ? `Indicado por ${p.indicado_por}` : null,
    p.checkin && p.checkout ? `${String(p.checkin).split("-").reverse().slice(0, 2).join("/")} → ${String(p.checkout).split("-").reverse().slice(0, 2).join("/")}` : null,
    p.adultos || p.criancas ? `${Number(p.adultos ?? 0)} adultos${p.criancas ? ` + ${p.criancas} crianças` : ""}` : null,
    p.aguardando_comprovante ? "Aguardando comprovante" : null,
    p.nao_contatar ? "Pediu para não contatar" : null,
  ].filter(Boolean) as string[];

  const [busy, setBusy] = useState(false);
  const resume = async () => {
    setBusy(true);
    try {
      await post(conv.id, { action: "resume" });
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  if (conv.ai_active && !chips.length && !conv.ai_reply_due_at && !conv.ai_followup_due_at) return null;
  return (
    <div className="space-y-1 border-b border-gray-100 bg-gray-50 px-4 py-2 text-xs text-gray-600">
      {!conv.ai_active ? (
        <div className="flex items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5">
            <BotOff size={13} className="shrink-0" />
            <span className="truncate">
              IA pausada{conv.ai_paused_reason ? ` · ${conv.ai_paused_reason}` : ""}
              {conv.ai_pause_mode === "auto" && conv.ai_resume_at ? ` · volta ${hhmm(conv.ai_resume_at)}` : " · só volta quando alguém reativar"}
            </span>
          </span>
          <button onClick={resume} disabled={busy} className="inline-flex shrink-0 items-center gap-1 font-semibold text-brand-600 hover:underline">
            {busy ? <Loader2 size={11} className="animate-spin" /> : <Play size={11} />} Reativar
          </button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          {conv.ai_reply_due_at && (
            <span className="flex items-center gap-1 text-brand-700">
              <Bot size={12} /> IA responde às {hhmm(conv.ai_reply_due_at).slice(-5)} se ninguém da equipe responder antes
            </span>
          )}
          {conv.ai_followup_due_at && (
            <span className="flex items-center gap-1">
              <Clock size={12} /> Follow-up previsto {hhmm(conv.ai_followup_due_at)}
            </span>
          )}
        </div>
      )}
      {(chips.length > 0 || handoff) && (
        <div className="flex flex-wrap items-center gap-1">
          <UserRound size={12} className="text-gray-400" />
          {chips.map((c) => (
            <span key={c} className="rounded-full bg-white px-2 py-0.5 text-[11px] font-medium text-gray-700 ring-1 ring-gray-200">
              {c}
            </span>
          ))}
          {handoff?.resumo && !conv.ai_active && (
            <span className="w-full text-[11px] text-gray-500">Resumo da IA: {handoff.resumo}</span>
          )}
        </div>
      )}
    </div>
  );
}
