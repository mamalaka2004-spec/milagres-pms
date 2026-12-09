"use client";

import { useCallback, useEffect, useState } from "react";
import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { CalendarRange, Loader2, Megaphone, Plus, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { api } from "@/lib/chat/utils";

type Stats = { total: number; sugerido: number; agendado: number; enviado: number; respondeu: number; sem_oportunidade: number; descartado: number };
export type Campaign = {
  id: string;
  nome: string;
  alvo_inicio: string;
  alvo_fim: string;
  reveillon: boolean;
  publicos: string[];
  meses: number[];
  palavras: string | null;
  excluir_dias: number;
  limite: number;
  created_at: string;
  stats: Stats;
};
type Preset = { id: string; nome: string; alvo_inicio: string; alvo_fim: string; reveillon: boolean; meses: number[]; palavras: string };
type Data = { presets: Preset[]; campaigns: Campaign[] };

const PUBLICOS = [
  { id: "hospedes_reveillon", label: "Hóspedes que passaram o Réveillon", hint: "Contatos com estadia na virada (ex.: 28/12 a 04/01)" },
  { id: "hospedes_periodo", label: "Hóspedes que ficaram nos meses escolhidos", hint: "Contatos de hóspedes com as datas da estadia no nome" },
  { id: "consultas", label: "Quem conversou sobre o período", hint: "Conversas do WhatsApp de Reservas com as palavras-chave ou datas nesses meses" },
];
const MESES = ["jan", "fev", "mar", "abr", "mai", "jun", "jul", "ago", "set", "out", "nov", "dez"];
const INP = "w-full rounded-lg border border-gray-200 px-2.5 py-1.5 text-[13px] focus:border-brand-400 focus:outline-none";
const br = (d: string) => d.split("-").reverse().join("/");
const empty = { nome: "", alvo_inicio: "", alvo_fim: "", reveillon: false, publicos: ["hospedes_reveillon", "hospedes_periodo", "consultas"], meses: [] as number[], palavras: "", excluir_dias: 45, limite: 150 };

/** Campanhas com parâmetros: qualquer pessoa da equipe cria e gera as mensagens, que caem em "Para revisar". */
export function ReengageCampaigns({ onReview, onChanged }: { onReview: (campaignId: string) => void; onChanged: () => void }) {
  const [data, setData] = useState<Data | null>(null);
  const [form, setForm] = useState<typeof empty | null>(null);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState<{ id: string; done: number; left: number } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<Data>("/api/whatsapp/reengage/campaigns"));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha ao carregar");
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  const usePreset = (p: Preset) =>
    setForm({ ...empty, nome: p.nome, alvo_inicio: p.alvo_inicio, alvo_fim: p.alvo_fim, reveillon: p.reveillon, meses: p.meses, palavras: p.palavras.replace(/\|/g, ", "), publicos: p.reveillon ? empty.publicos : ["hospedes_periodo", "consultas"] });

  const save = async () => {
    if (!form) return;
    setSaving(true);
    setErr(null);
    try {
      const c = await api<Campaign>("/api/whatsapp/reengage/campaigns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(form) });
      setForm(null);
      await load();
      generate(c.id);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Não consegui criar a campanha");
    } finally {
      setSaving(false);
    }
  };

  const generate = async (id: string) => {
    let done = 0;
    setRunning({ id, done, left: 0 });
    try {
      for (let i = 0; i < 100; i++) {
        const r = await api<{ done: number; remaining: number; total: number; limitReached: boolean }>(`/api/whatsapp/reengage/campaigns/${id}/generate`, { method: "POST" });
        done += r.done;
        setRunning({ id, done, left: r.remaining });
        if (i % 3 === 2) {
          load();
          onChanged();
        }
        if (!r.done || !r.remaining || r.limitReached) break;
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha ao gerar as mensagens");
    } finally {
      setRunning(null);
      load();
      onChanged();
    }
  };

  if (!data && !err) return <div className="flex justify-center py-10 text-gray-400"><Loader2 className="animate-spin" size={18} /></div>;

  return (
    <div className="space-y-3">
      <div className="rounded-xl bg-brand-500/5 px-3 py-2 text-[11px] text-gray-600 ring-1 ring-brand-500/10">
        Escolha o período que quer vender e quem chamar. A Mila confere a agenda de todas as casas nesse período e escreve uma mensagem para cada pessoa, que cai em <b>Para revisar</b>. Nada sai sem aprovação, e o envio segue as mesmas regras seguras do Reengajar.
      </div>
      {err && <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{err}</div>}

      {!form ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-medium text-gray-500">Nova campanha:</span>
          {data?.presets.map((p) => (
            <button key={p.id} onClick={() => usePreset(p)} className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-200">
              <CalendarRange size={12} /> {p.nome}
            </button>
          ))}
          <button onClick={() => setForm({ ...empty })} className="inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-xs font-medium text-brand-700 hover:bg-brand-50">
            <Plus size={12} /> Personalizada
          </button>
        </div>
      ) : (
        <div className="space-y-3 rounded-xl border border-gray-200 p-3">
          <div className="grid gap-2 sm:grid-cols-[1fr_140px_140px]">
            <Field label="Nome da campanha">
              <input value={form.nome} onChange={(e) => setForm({ ...form, nome: e.target.value })} className={INP} placeholder="Ex.: Réveillon e Janeiro 2027" />
            </Field>
            <Field label="Vender de">
              <input type="date" value={form.alvo_inicio} onChange={(e) => setForm({ ...form, alvo_inicio: e.target.value })} className={INP} />
            </Field>
            <Field label="até">
              <input type="date" value={form.alvo_fim} onChange={(e) => setForm({ ...form, alvo_fim: e.target.value })} className={INP} />
            </Field>
          </div>
          <label className="flex items-center gap-2 text-xs text-gray-700">
            <input type="checkbox" checked={form.reveillon} onChange={(e) => setForm({ ...form, reveillon: e.target.checked })} /> O período inclui o Réveillon (a Mila diz se a virada ainda tem casa livre)
          </label>
          <div>
            <div className="mb-1 text-[11px] font-semibold text-gray-600">Quem chamar</div>
            <div className="grid gap-1.5 sm:grid-cols-3">
              {PUBLICOS.map((p) => {
                const on = form.publicos.includes(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => setForm({ ...form, publicos: on ? form.publicos.filter((x) => x !== p.id) : [...form.publicos, p.id] })}
                    className={cn("rounded-lg border px-2.5 py-2 text-left text-xs", on ? "border-brand-400 bg-brand-50 text-brand-800" : "border-gray-200 text-gray-600 hover:bg-gray-50")}
                  >
                    <b className="block font-semibold">{p.label}</b>
                    <span className="text-[11px] opacity-80">{p.hint}</span>
                  </button>
                );
              })}
            </div>
          </div>
          <div>
            <div className="mb-1 text-[11px] font-semibold text-gray-600">Meses da estadia ou da consulta</div>
            <div className="flex flex-wrap gap-1">
              {MESES.map((m, i) => {
                const n = i + 1;
                const on = form.meses.includes(n);
                return (
                  <button key={m} type="button" onClick={() => setForm({ ...form, meses: on ? form.meses.filter((x) => x !== n) : [...form.meses, n].sort((a, b) => a - b) })} className={cn("rounded-full px-2.5 py-1 text-xs font-medium", on ? "bg-brand-600 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200")}>
                    {m}
                  </button>
                );
              })}
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-[1fr_150px_150px]">
            <Field label="Palavras-chave nas conversas (separe por vírgula)">
              <input value={form.palavras} onChange={(e) => setForm({ ...form, palavras: e.target.value })} className={INP} placeholder="réveillon, ano novo, janeiro" />
            </Field>
            <Field label="Pular quem recebeu nos últimos">
              <div className="flex items-center gap-1">
                <input type="number" min={0} max={365} value={form.excluir_dias} onChange={(e) => setForm({ ...form, excluir_dias: Number(e.target.value) })} className={INP} />
                <span className="text-[11px] text-gray-500">dias</span>
              </div>
            </Field>
            <Field label="Máximo de pessoas">
              <input type="number" min={1} max={500} value={form.limite} onChange={(e) => setForm({ ...form, limite: Number(e.target.value) })} className={INP} />
            </Field>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={save}
              disabled={saving || form.nome.trim().length < 2 || !form.alvo_inicio || !form.alvo_fim || !form.publicos.length}
              className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-2 text-xs font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
            >
              {saving ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />} Criar e gerar mensagens
            </button>
            <button onClick={() => setForm(null)} className="rounded-lg px-3 py-2 text-xs font-medium text-gray-600 hover:bg-gray-100">Cancelar</button>
          </div>
        </div>
      )}

      {data?.campaigns.length ? (
        <div className="grid gap-2 xl:grid-cols-2">
          {data.campaigns.map((c) => {
            const isRun = running?.id === c.id;
            return (
              <div key={c.id} className="space-y-2 rounded-xl border border-gray-200 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 text-sm font-semibold text-gray-900"><Megaphone size={14} className="text-brand-600" /> {c.nome}</div>
                    <div className="text-[11px] text-gray-500">
                      Vender de {br(c.alvo_inicio)} a {br(c.alvo_fim)}{c.reveillon ? " · com Réveillon" : ""} · criada {format(new Date(c.created_at), "dd/MM 'às' HH:mm", { locale: ptBR })}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-1 text-[10px]">
                      {c.publicos.map((p) => (
                        <span key={p} className="rounded-full bg-gray-100 px-1.5 py-0.5 text-gray-600">{PUBLICOS.find((x) => x.id === p)?.label ?? p}</span>
                      ))}
                      {c.meses.length > 0 && <span className="rounded-full bg-gray-100 px-1.5 py-0.5 text-gray-600">meses: {c.meses.map((m) => MESES[m - 1]).join(", ")}</span>}
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-4 gap-1.5 text-center">
                  <Mini label="Para revisar" v={c.stats.sugerido} />
                  <Mini label="Na fila" v={c.stats.agendado} />
                  <Mini label="Enviadas" v={c.stats.enviado} />
                  <Mini label="Responderam" v={c.stats.respondeu} />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button onClick={() => generate(c.id)} disabled={!!running} className="inline-flex items-center gap-1 rounded-lg bg-brand-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-brand-700 disabled:opacity-50">
                    {isRun ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />}
                    {isRun ? `Gerando… ${running.done} prontas${running.left ? `, ${running.left}+ na fila` : ""}` : c.stats.total ? "Buscar mais pessoas" : "Gerar mensagens"}
                  </button>
                  {c.stats.sugerido > 0 && (
                    <button onClick={() => onReview(c.id)} className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-brand-700 hover:bg-brand-50">
                      Revisar {c.stats.sugerido}
                    </button>
                  )}
                  <span className="text-[11px] text-gray-400">{c.stats.total}/{c.limite} pessoas · {c.stats.sem_oportunidade} sem oportunidade</span>
                </div>
              </div>
            );
          })}
        </div>
      ) : (
        <p className="py-6 text-center text-sm text-gray-400">Nenhuma campanha ainda. Escolha um modelo acima.</p>
      )}
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1 block text-[11px] font-semibold text-gray-600">{label}</span>
      {children}
    </label>
  );
}

function Mini({ label, v }: { label: string; v: number }) {
  return (
    <div className="rounded-lg bg-gray-50 px-1 py-1.5">
      <div className="text-sm font-bold text-gray-900">{v}</div>
      <div className="text-[10px] text-gray-500">{label}</div>
    </div>
  );
}
