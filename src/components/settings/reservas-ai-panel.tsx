"use client";

import { useState } from "react";
import { Bot, FlaskConical, Image as ImageIcon, Loader2, RotateCcw, Send, UserRound, Users } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { DEFAULT_BEHAVIOR, resolveBehavior, type Behavior, type DayKey } from "@/lib/reservas-ai/behavior";

const DAYS: [DayKey, string][] = [
  ["mon", "Seg"], ["tue", "Ter"], ["wed", "Qua"], ["thu", "Qui"], ["fri", "Sex"], ["sat", "Sáb"], ["sun", "Dom"],
];
const REASONS: [string, string][] = [
  ["valor", "Valor"], ["reserva", "Fechar reserva"], ["comprovante", "Comprovante"], ["acesso", "Dados de acesso"],
  ["problema", "Problema"], ["reclamacao", "Reclamação"], ["excecao", "Exceção"], ["pedido", "Pediu pessoa"], ["duvida", "Dúvida sem resposta"], ["venda", "Quer comprar imóvel"],
];

const box = "rounded-lg border border-gray-200 bg-white px-2 py-1.5 text-sm focus:border-brand-400 focus:outline-none disabled:bg-gray-50";

/** Regras da IA de Reservas no WhatsApp: prioridade humana, pausa, retomada e follow-up. */
export function BehaviorEditor({ value, disabled, onChange }: { value: unknown; disabled: boolean; onChange: (b: Behavior) => void }) {
  const b = resolveBehavior(value);
  const set = (patch: Partial<Behavior>) => onChange({ ...b, ...patch });
  const num = (v: string) => (v === "" ? 0 : Number(v));
  return (
    <div className="space-y-4 rounded-xl border border-brand-200 bg-brand-50/30 p-4">
      <div>
        <h3 className="text-sm font-semibold text-gray-900">Regras no WhatsApp</h3>
        <p className="text-[11px] text-gray-500">Valem quando este agente atende uma linha pela plataforma. Ferramentas são fixas e seguras: disponibilidade, perfil, conversa do site, minha reserva, guia público, base da região e passar para a equipe. Nunca Wi-Fi, senhas, códigos ou endereço exato.</p>
      </div>

      <section className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Prioridade da equipe</h4>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" className="h-4 w-4 accent-brand-500" disabled={disabled} checked={b.human_priority.enabled} onChange={(e) => set({ human_priority: { ...b.human_priority, enabled: e.target.checked } })} />
          No horário comercial, esperar
          <input type="number" min={0} max={60} className={cn(box, "w-16")} disabled={disabled} value={b.human_priority.delay_minutes} onChange={(e) => set({ human_priority: { ...b.human_priority, delay_minutes: num(e.target.value) } })} />
          min para alguém da equipe responder antes da IA
        </label>
        <div className="flex flex-wrap gap-2">
          {DAYS.map(([d, label]) => {
            const slot = b.human_priority.hours[d];
            return (
              <div key={d} className="flex items-center gap-1 rounded-lg border border-gray-200 bg-white px-2 py-1 text-xs">
                <input type="checkbox" className="h-3.5 w-3.5 accent-brand-500" disabled={disabled} checked={!!slot} onChange={(e) => set({ human_priority: { ...b.human_priority, hours: { ...b.human_priority.hours, [d]: e.target.checked ? { open: "08:00", close: "20:00" } : null } } })} />
                <span className="w-7 font-medium">{label}</span>
                {slot && (
                  <>
                    <input type="time" className="w-[84px] rounded border border-gray-200 px-1" disabled={disabled} value={slot.open} onChange={(e) => set({ human_priority: { ...b.human_priority, hours: { ...b.human_priority.hours, [d]: { ...slot, open: e.target.value } } } })} />
                    –
                    <input type="time" className="w-[84px] rounded border border-gray-200 px-1" disabled={disabled} value={slot.close} onChange={(e) => set({ human_priority: { ...b.human_priority, hours: { ...b.human_priority.hours, [d]: { ...slot, close: e.target.value } } } })} />
                  </>
                )}
              </div>
            );
          })}
        </div>
        <p className="text-[11px] text-gray-500">Fora desse horário a IA responde em cerca de {b.debounce_seconds} s (junta mensagens seguidas numa resposta só).</p>
      </section>

      <section className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Quando alguém da equipe responde</h4>
        <p className="text-[11px] text-gray-500">Pelo celular ou pelo painel, com a IA ligada: a IA pausa na hora nessa conversa.</p>
        <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
          <select className={box} disabled={disabled} value={b.on_human_reply.mode} onChange={(e) => set({ on_human_reply: { ...b.on_human_reply, mode: e.target.value as "auto" | "manual" } })}>
            <option value="auto">Pausar e voltar sozinha</option>
            <option value="manual">Pausar até alguém reativar</option>
          </select>
          {b.on_human_reply.mode === "auto" && (
            <>
              <span>depois de</span>
              <input type="number" min={1} max={168} className={cn(box, "w-16")} disabled={disabled} value={b.on_human_reply.resume_after_hours} onChange={(e) => set({ on_human_reply: { ...b.on_human_reply, resume_after_hours: num(e.target.value) } })} />
              <span>h sem mensagem da equipe</span>
            </>
          )}
        </div>
      </section>

      <section className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Quando a IA passa para a equipe</h4>
        <p className="text-[11px] text-gray-500">Marcados: pausa sem retomada (só a equipe reativa). Os outros voltam sozinhos depois de {b.handoff.resume_after_hours} h.</p>
        <div className="flex flex-wrap gap-1.5">
          {REASONS.map(([k, label]) => {
            const on = b.handoff.manual_reasons.includes(k);
            return (
              <button key={k} type="button" disabled={disabled} onClick={() => set({ handoff: { ...b.handoff, manual_reasons: on ? b.handoff.manual_reasons.filter((r) => r !== k) : [...b.handoff.manual_reasons, k] } })} className={cn("rounded-full px-2.5 py-1 text-xs font-medium ring-1", on ? "bg-brand-500 text-white ring-brand-500" : "bg-white text-gray-600 ring-gray-200 hover:bg-gray-50")}>
                {label}
              </button>
            );
          })}
        </div>
        <label className="flex items-center gap-2 text-sm text-gray-700">
          Retomada dos demais em
          <input type="number" min={1} max={168} className={cn(box, "w-16")} disabled={disabled} value={b.handoff.resume_after_hours} onChange={(e) => set({ handoff: { ...b.handoff, resume_after_hours: num(e.target.value) } })} />
          h
        </label>
      </section>

      <section className="space-y-2">
        <h4 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Follow-up de leads</h4>
        <label className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
          <input type="checkbox" className="h-4 w-4 accent-brand-500" disabled={disabled} checked={b.followup.enabled} onChange={(e) => set({ followup: { ...b.followup, enabled: e.target.checked } })} />
          Até
          <input type="number" min={0} max={3} className={cn(box, "w-14")} disabled={disabled} value={b.followup.max} onChange={(e) => set({ followup: { ...b.followup, max: num(e.target.value) } })} />
          tentativas: a 1ª
          <input type="number" min={1} max={72} className={cn(box, "w-14")} disabled={disabled} value={b.followup.first_after_hours} onChange={(e) => set({ followup: { ...b.followup, first_after_hours: num(e.target.value) } })} />
          h depois, a seguinte
          <input type="number" min={1} max={168} className={cn(box, "w-14")} disabled={disabled} value={b.followup.second_after_hours} onChange={(e) => set({ followup: { ...b.followup, second_after_hours: num(e.target.value) } })} />
          h depois, só entre
          <input type="time" className={box} disabled={disabled} value={b.followup.window_start} onChange={(e) => set({ followup: { ...b.followup, window_start: e.target.value } })} />
          e
          <input type="time" className={box} disabled={disabled} value={b.followup.window_end} onChange={(e) => set({ followup: { ...b.followup, window_end: e.target.value } })} />
        </label>
        <p className="text-[11px] text-gray-500">Só para leads, só se a última mensagem for da IA, sem resposta do contato e sem ninguém da equipe ter entrado. Antes de mandar, a IA relê a conversa e pode desistir.</p>
      </section>

      <section className="grid gap-3 sm:grid-cols-3">
        <label className="text-xs text-gray-600">
          Mensagens lidas por resposta
          <input type="number" min={10} max={60} className={cn(box, "mt-1 w-full")} disabled={disabled} value={b.history_messages} onChange={(e) => set({ history_messages: num(e.target.value) })} />
        </label>
        <label className="text-xs text-gray-600">
          Resumir conversas com mais de
          <input type="number" min={20} max={200} className={cn(box, "mt-1 w-full")} disabled={disabled} value={b.summary_after_messages} onChange={(e) => set({ summary_after_messages: num(e.target.value) })} />
        </label>
        <label className="flex items-end gap-2 pb-2 text-xs text-gray-600">
          <input type="checkbox" className="h-4 w-4 accent-brand-500" disabled={disabled} checked={b.transcribe_audio} onChange={(e) => set({ transcribe_audio: e.target.checked })} />
          Transcrever áudios
        </label>
      </section>
      <button type="button" disabled={disabled} onClick={() => onChange(DEFAULT_BEHAVIOR)} className="inline-flex items-center gap-1 text-xs text-gray-500 hover:text-gray-700">
        <RotateCcw size={12} /> Voltar ao padrão
      </button>
    </div>
  );
}

type TMsg = { from: "contato" | "ia" | "equipe"; text: string; type: "text" | "image" | "document" };
type TOut = { text: string; skipped?: string; handoff?: { motivo: string; resumo: string }; profile: Record<string, unknown>; tools: { name: string; args: string }[]; model: string; tokens: number };

/** Conversa de teste com o agente salvo (não usa WhatsApp, não grava nada). */
export function AgentSandbox({ agentId }: { agentId: string }) {
  const [msgs, setMsgs] = useState<TMsg[]>([]);
  const [input, setInput] = useState("");
  const [as, setAs] = useState<TMsg["from"]>("contato");
  const [phone, setPhone] = useState("");
  const [profile, setProfile] = useState<Record<string, unknown>>({});
  const [last, setLast] = useState<TOut | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  async function run(next: TMsg[], mode: "reply" | "followup" = "reply") {
    setBusy(true);
    setErr(null);
    try {
      const res = await fetch(`/api/ai/agents/${agentId}/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: next, profile, phone: phone || undefined, mode }),
      });
      const json = await res.json();
      if (!res.ok || json.success === false) throw new Error(json.error || "Falha no teste");
      const out = json.data as TOut;
      setLast(out);
      setProfile(out.profile ?? {});
      setMsgs(out.text ? [...next, { from: "ia", text: out.text, type: "text" }] : next);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha");
    } finally {
      setBusy(false);
    }
  }

  const add = (type: TMsg["type"] = "text") => {
    const text = type === "text" ? input.trim() : type === "image" ? input.trim() || "(print da reserva)" : input.trim();
    if (type === "text" && !text) return;
    const next = [...msgs, { from: as, text, type }];
    setInput("");
    if (as === "contato") run(next);
    else setMsgs(next);
  };

  return (
    <div className="space-y-3 rounded-xl border border-gray-200 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-semibold text-gray-900"><FlaskConical size={15} /> Testar o agente</h3>
        <div className="flex items-center gap-2 text-xs">
          <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="Telefone do contato (opcional)" className={cn(box, "w-48 text-xs")} />
          <button type="button" onClick={() => { setMsgs([]); setProfile({}); setLast(null); }} className="text-gray-500 hover:text-gray-700">Limpar</button>
        </div>
      </div>
      <p className="text-[11px] text-gray-500">Usa o prompt, as regras e as ferramentas salvos, com a agenda e a base reais do site. Nada é enviado no WhatsApp nem gravado. Salve o agente antes de testar mudanças.</p>
      <div className="max-h-80 min-h-24 space-y-1.5 overflow-y-auto rounded-lg bg-gray-50 p-3">
        {msgs.length === 0 && <p className="text-xs text-gray-400">Escreva como se fosse o contato. Ex.: &quot;Oi, vi vocês no Instagram, tem casa para 8 pessoas no Carnaval?&quot;</p>}
        {msgs.map((m, i) => (
          <div key={i} className={cn("flex", m.from === "contato" ? "justify-start" : "justify-end")}>
            <div className={cn("max-w-[85%] whitespace-pre-wrap rounded-2xl px-3 py-1.5 text-sm", m.from === "contato" ? "bg-white ring-1 ring-gray-200" : m.from === "ia" ? "bg-amber-50 ring-1 ring-amber-200" : "bg-brand-500 text-white")}>
              <span className="mb-0.5 block text-[10px] font-semibold uppercase opacity-60">{m.from === "contato" ? "Contato" : m.from === "ia" ? "Mila (IA)" : "Equipe"}{m.type !== "text" ? ` · ${m.type === "image" ? "imagem" : "documento"}` : ""}</span>
              {m.text}
            </div>
          </div>
        ))}
        {busy && <div className="flex justify-end"><Loader2 size={16} className="animate-spin text-gray-400" /></div>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select value={as} onChange={(e) => setAs(e.target.value as TMsg["from"])} className={cn(box, "text-xs")} aria-label="Quem escreve">
          <option value="contato">Contato</option>
          <option value="equipe">Equipe</option>
        </select>
        <input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !busy && add()} placeholder={as === "contato" ? "Mensagem do contato" : "Mensagem da equipe (não chama a IA)"} className={cn(box, "min-w-0 flex-1")} />
        <button type="button" disabled={busy} onClick={() => add()} className="inline-flex items-center gap-1 rounded-lg bg-brand-500 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"><Send size={13} /> Enviar</button>
        <button type="button" disabled={busy || as !== "contato"} onClick={() => add("image")} title="Simular um print da reserva" className="inline-flex items-center gap-1 rounded-lg border border-gray-200 px-2 py-1.5 text-xs text-gray-600 disabled:opacity-50"><ImageIcon size={13} /> Imagem</button>
        <button type="button" disabled={busy || !msgs.length || msgs[msgs.length - 1].from !== "ia"} onClick={() => run(msgs, "followup")} title="Simular o follow-up (a IA decide se manda ou pula)" className="inline-flex items-center gap-1 rounded-lg border border-gray-200 px-2 py-1.5 text-xs text-gray-600 disabled:opacity-50"><Bot size={13} /> Follow-up</button>
      </div>
      {err && <p className="text-xs text-red-500">{err}</p>}
      {last && (
        <div className="space-y-1 rounded-lg bg-white p-2 text-[11px] text-gray-600 ring-1 ring-gray-100">
          {last.skipped && <p><b>Follow-up:</b> {last.skipped}</p>}
          {last.handoff && <p className="text-amber-700"><Users size={11} className="mr-1 inline" /><b>Passou para a equipe</b> ({last.handoff.motivo}): {last.handoff.resumo}</p>}
          {last.tools.length > 0 && <p><b>Ferramentas:</b> {last.tools.map((t) => t.name).join(", ")}</p>}
          {Object.keys(profile).length > 0 && <p><UserRound size={11} className="mr-1 inline" /><b>Perfil:</b> {JSON.stringify(profile)}</p>}
          <p className="text-gray-400">{last.model} · {last.tokens} tokens</p>
        </div>
      )}
    </div>
  );
}
