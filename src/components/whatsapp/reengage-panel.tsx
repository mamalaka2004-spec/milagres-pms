"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { formatDistanceToNowStrict, format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { CalendarClock, Check, Flame, Loader2, MessageSquare, RefreshCw, Send, ShieldCheck, Sparkles, Undo2, X } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { api } from "@/lib/chat/utils";
import { ReengageCampaigns } from "./reengage-campaigns";

type Item = {
  id: string;
  conversation_id: string | null;
  campaign_id: string | null;
  campaign: { id: string; nome: string } | null;
  fonte: string | null;
  contact_phone: string | null;
  status: "sugerido" | "sem_oportunidade" | "aguardando" | "agendado" | "enviando" | "enviado" | "descartado" | "pulado" | "erro";
  tipo: "retomar" | "retorno" | "venda" | "campanha";
  triado_at: string | null;
  temperatura: "quente" | "morna" | "fria" | null;
  nome: string | null;
  interesse: string | null;
  imoveis: string[] | null;
  checkin: string | null;
  checkout: string | null;
  hospedes: number | null;
  motivo: string | null;
  agenda: string | null;
  mensagem: string | null;
  lembrete: string | null;
  lembrete_status: "enviado" | "pulado" | null;
  lembrete_sent_at: string | null;
  idioma: string | null;
  prioridade: number | null;
  scheduled_for: string | null;
  sent_at: string | null;
  replied_at: string | null;
  error: string | null;
  conv: { id: string; contact_name: string | null; contact_phone: string; last_message_at: string | null; last_message_text: string | null } | null;
};
type Followup = { id: string; name: string | null; phone: string; due_at: string; attempt: number; last: string | null };
type Data = { rules: { dailyLimit: number; minGapMin: number; maxGapMin: number; windowStart: string; windowEnd: string; periodDays: number }; remaining: number; sent_today: number; items: Item[]; followups: Followup[] };

const TABS = [
  { id: "sugerido", label: "Para revisar" },
  { id: "campanhas", label: "Por período" },
  { id: "agendado", label: "Na fila" },
  { id: "enviado", label: "Enviadas" },
  { id: "venda", label: "Venda (aguardando)" },
  { id: "followups", label: "Follow-ups" },
  { id: "outros", label: "Descartadas e sem oportunidade" },
] as const;
type Tab = (typeof TABS)[number]["id"];

const TEMP: Record<string, { label: string; cls: string }> = {
  quente: { label: "Quente", cls: "bg-red-50 text-red-700 ring-red-100" },
  morna: { label: "Morna", cls: "bg-amber-50 text-amber-700 ring-amber-100" },
  fria: { label: "Fria", cls: "bg-sky-50 text-sky-700 ring-sky-100" },
};
const PROP: Record<string, string> = {
  "cobertura-mar-bella": "Mar Bella",
  "cobertura-rota-206": "Rota 206",
  "duplex-kanui-116": "Duplex 116",
  "villa-green": "Villa Green",
  "tamona-18": "Tamoná 18",
  "tamona-07": "Tamoná 07",
  "cotinguiba-08": "Cotinguiba 08",
};
const FONTE: Record<string, string> = {
  hospede_reveillon: "Passou o Réveillon",
  hospede_periodo: "Já se hospedou nessa época",
  consulta: "Conversou sobre o período",
};
const br = (d: string | null) => (d ? d.split("-").reverse().slice(0, 2).join("/") : "");
const ago = (d: string | null) => (d ? formatDistanceToNowStrict(new Date(d), { locale: ptBR, addSuffix: true }) : "");
const at = (d: string | null) => (d ? format(new Date(d), "EEE dd/MM 'às' HH:mm", { locale: ptBR }) : "");

/** Reengajar: oportunidades em conversas antigas, com aprovação da equipe antes de qualquer envio. */
export function ReengagePanel({ onOpenConversation }: { onOpenConversation: (id: string) => void }) {
  const [data, setData] = useState<Data | null>(null);
  const [tab, setTab] = useState<Tab>("sugerido");
  const [err, setErr] = useState<string | null>(null);
  const [analyzing, setAnalyzing] = useState<{ done: number; left: number } | null>(null);
  const [triaging, setTriaging] = useState<{ done: number; left: number } | null>(null);
  // Filtro por campanha nas listas ("" = todas, "none" = reengajamento normal).
  const [camp, setCamp] = useState("");

  const load = useCallback(async () => {
    try {
      setData(await api<Data>("/api/whatsapp/reengage"));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha ao carregar");
    }
  }, []);
  useEffect(() => {
    load();
    const t = window.setInterval(load, 30_000);
    return () => window.clearInterval(t);
  }, [load]);

  const analyze = async () => {
    let done = 0;
    setAnalyzing({ done, left: data?.remaining ?? 0 });
    try {
      for (let i = 0; i < 40; i++) {
        const r = await api<{ analyzed: number; failed: number; remaining: number }>("/api/whatsapp/reengage/analyze", { method: "POST" });
        done += r.analyzed + r.failed;
        setAnalyzing({ done, left: r.remaining });
        await load();
        if (!r.remaining || r.analyzed + r.failed === 0) break;
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha na análise");
    } finally {
      setAnalyzing(null);
      load();
    }
  };

  const triage = async () => {
    let done = 0;
    setTriaging({ done, left: untriaged });
    try {
      for (let i = 0; i < 40; i++) {
        const r = await api<{ done: number; remaining: number }>("/api/whatsapp/reengage/triage", { method: "POST" });
        done += r.done;
        setTriaging({ done, left: r.remaining });
        await load();
        if (!r.remaining || !r.done) break;
      }
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha na revisão");
    } finally {
      setTriaging(null);
      load();
    }
  };

  const items = data?.items ?? [];
  const untriaged = items.filter((i) => i.status === "sem_oportunidade" && !i.triado_at).length;
  const byTab = useMemo(() => {
    const order = { quente: 0, morna: 1, fria: 2 } as Record<string, number>;
    const f = (s: Item["status"][]) =>
      items.filter((i) => s.includes(i.status) && (!camp || (camp === "none" ? !i.campaign_id : i.campaign_id === camp)));
    return {
      sugerido: f(["sugerido", "pulado", "erro"]).sort((a, b) => (b.prioridade ?? -1) - (a.prioridade ?? -1) || (order[a.temperatura ?? "fria"] ?? 3) - (order[b.temperatura ?? "fria"] ?? 3) || (b.conv?.last_message_at ?? "").localeCompare(a.conv?.last_message_at ?? "")),
      agendado: f(["agendado", "enviando"]).sort((a, b) => (a.scheduled_for ?? "").localeCompare(b.scheduled_for ?? "")),
      enviado: f(["enviado"]).sort((a, b) => (b.sent_at ?? "").localeCompare(a.sent_at ?? "")),
      venda: f(["aguardando"]),
      outros: f(["descartado", "sem_oportunidade"]),
      campanhas: [] as Item[],
    };
  }, [items, camp]);
  const campaignsInItems = useMemo(() => {
    const m = new Map<string, string>();
    for (const i of items) if (i.campaign) m.set(i.campaign.id, i.campaign.nome);
    return [...m.entries()];
  }, [items]);
  const replied = byTab.enviado.filter((i) => i.replied_at).length;
  const count = (t: Tab) => (t === "followups" ? data?.followups.length ?? 0 : t === "campanhas" ? campaignsInItems.length : byTab[t].length);

  const act = async (id: string, body: Record<string, unknown>) => {
    try {
      const fresh = await api<Item>(`/api/whatsapp/reengage/${id}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      setData((d) => (d ? { ...d, items: d.items.map((i) => (i.id === id ? fresh : i)) } : d));
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha");
    }
  };
  // Aprovar em lote os quentes da campanha filtrada (cada um entra na fila com as regras de sempre).
  const [bulk, setBulk] = useState<{ done: number; total: number } | null>(null);
  const hotOfCampaign = camp && camp !== "none" ? byTab.sugerido.filter((i) => i.status === "sugerido" && i.temperatura === "quente" && i.mensagem) : [];
  const approveHot = async () => {
    const list = hotOfCampaign;
    setBulk({ done: 0, total: list.length });
    for (const [n, i] of list.entries()) {
      await act(i.id, { action: "approve", mensagem: i.mensagem, ...(i.lembrete ? { lembrete: i.lembrete } : {}) });
      setBulk({ done: n + 1, total: list.length });
    }
    setBulk(null);
    load();
  };
  const cancelFollowup = async (convId: string) => {
    try {
      await api(`/api/whatsapp/conversations/${convId}/ai`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "cancel_followup" }) });
      load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha");
    }
  };

  if (!data && !err) return <div className="flex flex-1 items-center justify-center text-gray-400"><Loader2 className="animate-spin" size={20} /></div>;
  const r = data?.rules;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto rounded-2xl border border-gray-200 bg-white p-3 shadow-sm lg:p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-sm font-bold text-gray-900"><Sparkles size={15} className="text-brand-600" /> Reengajar conversas</h2>
          <p className="mt-0.5 max-w-2xl text-xs text-gray-500">
            A Mila lê as conversas dos últimos {r?.periodDays ?? 60} dias que pediram datas, valor ou disponibilidade e pararam, confere a agenda e sugere uma mensagem. Nada é enviado sem a aprovação da equipe.
          </p>
        </div>
        <button
          onClick={analyze}
          disabled={!!analyzing || !data?.remaining}
          className="inline-flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-2 text-xs font-semibold text-white hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {analyzing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
          {analyzing ? `Analisando… ${analyzing.done} feitas, ${analyzing.left} na fila` : data?.remaining ? `Analisar ${data.remaining} conversas` : "Tudo analisado"}
        </button>
      </div>

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Stat label="Para revisar" value={byTab.sugerido.length} />
        <Stat label="Na fila" value={byTab.agendado.length} />
        <Stat label={`Enviadas hoje (máx. ${r?.dailyLimit ?? 20})`} value={data?.sent_today ?? 0} />
        <Stat label="Responderam" value={`${replied}/${byTab.enviado.length}`} />
      </div>
      {r && (
        <div className="flex items-start gap-2 rounded-xl bg-emerald-50/60 px-3 py-2 text-[11px] text-emerald-800 ring-1 ring-emerald-100">
          <ShieldCheck size={14} className="mt-px shrink-0" />
          <span>
            Envio seguro: uma mensagem a cada {r.minGapMin} a {r.maxGapMin} min (sorteado), das {r.windowStart} às {r.windowEnd}, até {r.dailyLimit} por dia, com &ldquo;digitando…&rdquo; antes. Pula quem voltou a conversar ou pediu para não ser contatado. Quando a pessoa responde, a Mila assume, e a equipe continua com prioridade.
          </span>
        </div>
      )}
      {err && <div className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700">{err}</div>}

      <div className="flex flex-wrap gap-1">
        {TABS.map((t) => (
          <button key={t.id} onClick={() => setTab(t.id)} className={cn("rounded-full px-3 py-1 text-xs font-medium", tab === t.id ? "bg-brand-600 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200")}>
            {t.label} <span className="opacity-70">{count(t.id)}</span>
          </button>
        ))}
      </div>

      {tab !== "campanhas" && tab !== "followups" && campaignsInItems.length > 0 && (
        <div className="flex items-center gap-2 text-xs">
          <span className="text-gray-500">Mostrar:</span>
          <select value={camp} onChange={(e) => setCamp(e.target.value)} className="rounded-lg border border-gray-200 px-2 py-1 text-xs">
            <option value="">Tudo</option>
            <option value="none">Só reengajamento de conversas</option>
            {campaignsInItems.map(([id, nome]) => (
              <option key={id} value={id}>Campanha: {nome}</option>
            ))}
          </select>
          {tab === "sugerido" && hotOfCampaign.length > 0 && (
            <button
              onClick={() => {
                if (window.confirm(`Aprovar e colocar na fila as ${hotOfCampaign.length} mensagens quentes desta campanha? Elas saem aos poucos, até ${data?.rules.dailyLimit ?? 20} por dia.`)) approveHot();
              }}
              disabled={!!bulk}
              className="inline-flex items-center gap-1 rounded-lg bg-red-600 px-2.5 py-1 font-semibold text-white disabled:opacity-60"
            >
              {bulk ? <Loader2 size={12} className="animate-spin" /> : <Flame size={12} />}
              {bulk ? `Aprovando… ${bulk.done}/${bulk.total}` : `Aprovar os ${hotOfCampaign.length} quentes`}
            </button>
          )}
        </div>
      )}
      {tab === "outros" && (untriaged > 0 || triaging) && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-amber-100">
          <span>A Mila pode reler estas conversas para achar quem ficou sem vaga (volta a ser oportunidade), quem quer comprar um imóvel (fica guardado para Vendas) e quem já se hospedou (mensagem de &ldquo;volte para Milagres&rdquo;). Nada é enviado.</span>
          <button onClick={triage} disabled={!!triaging} className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-2.5 py-1.5 font-semibold text-white disabled:opacity-60">
            {triaging ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
            {triaging ? `Revisando… ${triaging.done} feitas, ${triaging.left} na fila` : `Revisar ${untriaged} conversas`}
          </button>
        </div>
      )}
      {tab === "campanhas" ? (
        <ReengageCampaigns
          onChanged={load}
          onReview={(id) => {
            setCamp(id);
            setTab("sugerido");
          }}
        />
      ) : tab === "followups" ? (
        <FollowupList list={data?.followups ?? []} onOpen={onOpenConversation} onCancel={cancelFollowup} />
      ) : byTab[tab].length === 0 ? (
        <div className="py-10 text-center text-sm text-gray-400">
          {tab === "sugerido" ? (data?.remaining ? "Clique em Analisar para a Mila montar as sugestões." : "Nada para revisar agora.") : tab === "venda" ? "Quem perguntou sobre comprar um imóvel aparece aqui, guardado para a abordagem de Vendas." : "Nada por aqui."}
        </div>
      ) : (
        <div className="grid gap-3 xl:grid-cols-2">
          {byTab[tab].map((i) => (
            <Card key={i.id} item={i} onAct={act} onOpen={onOpenConversation} />
          ))}
        </div>
      )}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-xl border border-gray-100 bg-gray-50/60 px-3 py-2">
      <div className="text-lg font-bold text-gray-900">{value}</div>
      <div className="text-[11px] text-gray-500">{label}</div>
    </div>
  );
}

function Card({ item: i, onAct, onOpen }: { item: Item; onAct: (id: string, b: Record<string, unknown>) => Promise<void>; onOpen: (id: string) => void }) {
  const [msg, setMsg] = useState(i.mensagem ?? "");
  const [rem, setRem] = useState(i.lembrete ?? "");
  const [busy, setBusy] = useState<string | null>(null);
  useEffect(() => setMsg(i.mensagem ?? ""), [i.mensagem]);
  useEffect(() => setRem(i.lembrete ?? ""), [i.lembrete]);
  const run = async (key: string, body: Record<string, unknown>) => {
    setBusy(key);
    await onAct(i.id, body);
    setBusy(null);
  };
  const name = i.nome || i.conv?.contact_name || i.conv?.contact_phone || i.contact_phone || "Contato";
  const editable = ["sugerido", "pulado", "erro", "agendado"].includes(i.status);
  const changed = msg.trim() !== (i.mensagem ?? "").trim() || rem.trim() !== (i.lembrete ?? "").trim();
  const lembreteBody = i.lembrete !== null || rem.trim() ? { lembrete: rem.trim() } : {};
  const t = i.temperatura ? TEMP[i.temperatura] : null;

  return (
    <div className="flex flex-col gap-2 rounded-xl border border-gray-200 p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="truncate text-sm font-semibold text-gray-900">{name}</span>
            {t && <span className={cn("inline-flex items-center gap-0.5 rounded-full px-1.5 py-0.5 text-[10px] font-semibold ring-1", t.cls)}>{i.temperatura === "quente" && <Flame size={10} />}{t.label}</span>}
            {i.tipo === "retorno" && <span className="rounded-full bg-emerald-50 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 ring-1 ring-emerald-100">Volte para Milagres</span>}
            {i.tipo === "venda" && <span className="rounded-full bg-violet-50 px-1.5 py-0.5 text-[10px] font-semibold text-violet-700 ring-1 ring-violet-100">Quer comprar</span>}
            {i.campaign && <span className="rounded-full bg-brand-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-brand-700 ring-1 ring-brand-500/20">{i.campaign.nome}</span>}
            {i.fonte && <span className="rounded-full bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-600">{FONTE[i.fonte] ?? i.fonte}</span>}
            {i.idioma && !i.idioma.startsWith("pt") && <span className="rounded-full bg-amber-50 px-1.5 py-0.5 text-[10px] font-semibold uppercase text-amber-700 ring-1 ring-amber-100">{i.idioma}</span>}
            {i.status === "pulado" && <span className="rounded-full bg-gray-100 px-1.5 py-0.5 text-[10px] text-gray-600">Pulada: {i.error}</span>}
            {i.status === "erro" && <span className="rounded-full bg-red-50 px-1.5 py-0.5 text-[10px] text-red-700">Erro: {i.error}</span>}
          </div>
          <div className="text-[11px] text-gray-500">
            {i.conv?.contact_phone ?? i.contact_phone}
            {i.conv?.last_message_at ? ` · última conversa ${ago(i.conv.last_message_at)}` : i.campaign_id ? " · sem conversa no PMS (a conversa é criada no envio)" : ""}
          </div>
        </div>
        {i.conversation_id && (
          <button onClick={() => onOpen(i.conversation_id!)} className="inline-flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-brand-700 hover:bg-brand-50">
            <MessageSquare size={12} /> Abrir conversa
          </button>
        )}
      </div>

      {i.interesse && <p className="text-xs text-gray-700">{i.interesse}</p>}
      <div className="flex flex-wrap gap-1 text-[11px]">
        {i.checkin && i.checkout && <span className="rounded-full bg-gray-100 px-2 py-0.5 text-gray-700">{br(i.checkin)} → {br(i.checkout)}</span>}
        {i.hospedes && <span className="rounded-full bg-gray-100 px-2 py-0.5 text-gray-700">{i.hospedes} pessoas</span>}
        {(i.imoveis ?? []).map((s) => (
          <span key={s} className="rounded-full bg-brand-500/10 px-2 py-0.5 text-brand-700">{PROP[s] ?? s}</span>
        ))}
      </div>
      {i.motivo && <p className="text-[11px] text-gray-500"><b className="font-semibold text-gray-600">{i.status === "sem_oportunidade" ? "Sem oportunidade:" : i.tipo === "venda" ? "Interesse:" : i.tipo === "retorno" ? "Histórico:" : i.tipo === "campanha" ? "Por que chamar:" : "Por que parou:"}</b> {i.motivo}</p>}
      {i.agenda && i.status !== "sem_oportunidade" && <p className="text-[11px] text-gray-500"><b className="font-semibold text-gray-600">Agenda hoje:</b> {i.agenda}</p>}

      {!["sem_oportunidade", "aguardando"].includes(i.status) && (
        editable ? (
          <textarea
            value={msg}
            onChange={(e) => setMsg(e.target.value)}
            rows={4}
            maxLength={800}
            className="w-full resize-y rounded-lg border border-gray-200 bg-emerald-50/40 p-2 text-sm text-gray-800 focus:border-brand-400 focus:outline-none focus:ring-2 focus:ring-brand-400/20"
          />
        ) : (
          <div className="whitespace-pre-wrap rounded-lg bg-emerald-50/60 p-2 text-sm text-gray-800">{i.mensagem}</div>
        )
      )}

      {(i.lembrete || (editable && i.campaign_id)) && !["sem_oportunidade", "aguardando"].includes(i.status) && (
        <div className="space-y-1">
          <div className="text-[11px] font-semibold text-gray-600">
            Lembrete 2 dias depois, com uma foto da casa (só se não responder)
            {i.lembrete_status === "enviado" && <span className="ml-1 font-normal text-emerald-700">· enviado {ago(i.lembrete_sent_at)}</span>}
            {i.lembrete_status === "pulado" && <span className="ml-1 font-normal text-gray-500">· não foi preciso</span>}
          </div>
          {editable ? (
            <textarea value={rem} onChange={(e) => setRem(e.target.value)} rows={2} maxLength={500} placeholder="Sem lembrete" className="w-full resize-y rounded-lg border border-gray-200 bg-sky-50/40 p-2 text-[13px] text-gray-700 focus:border-brand-400 focus:outline-none" />
          ) : (
            <div className="whitespace-pre-wrap rounded-lg bg-sky-50/60 p-2 text-[13px] text-gray-700">{i.lembrete}</div>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        {["sugerido", "pulado", "erro"].includes(i.status) && (
          <>
            <button disabled={!!busy || msg.trim().length < 2} onClick={() => run("approve", { action: "approve", mensagem: msg.trim(), ...lembreteBody })} className="inline-flex items-center gap-1 rounded-lg bg-brand-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-brand-700 disabled:opacity-50">
              {busy === "approve" ? <Loader2 size={12} className="animate-spin" /> : <Send size={12} />} Aprovar e agendar
            </button>
            <button disabled={!!busy} onClick={() => run("discard", { action: "discard" })} className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-100 disabled:opacity-50">
              <X size={12} /> Descartar
            </button>
          </>
        )}
        {i.status === "agendado" && (
          <>
            <span className="inline-flex items-center gap-1 rounded-lg bg-amber-50 px-2 py-1 text-[11px] font-medium text-amber-800"><CalendarClock size={12} /> Envio {at(i.scheduled_for)}</span>
            {changed && (
              <button disabled={!!busy} onClick={() => run("edit", { action: "edit", mensagem: msg.trim(), ...lembreteBody })} className="inline-flex items-center gap-1 rounded-lg bg-brand-600 px-2.5 py-1.5 text-xs font-semibold text-white disabled:opacity-50">
                <Check size={12} /> Salvar texto
              </button>
            )}
            <button disabled={!!busy} onClick={() => run("unschedule", { action: "unschedule" })} className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-100 disabled:opacity-50">
              <Undo2 size={12} /> Tirar da fila
            </button>
          </>
        )}
        {i.status === "enviando" && <span className="inline-flex items-center gap-1 text-[11px] text-gray-500"><Loader2 size={12} className="animate-spin" /> Enviando…</span>}
        {i.status === "enviado" && (
          <span className={cn("inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium", i.replied_at ? "bg-emerald-50 text-emerald-700" : "bg-gray-100 text-gray-600")}>
            <Check size={12} /> Enviada {ago(i.sent_at)}{i.replied_at ? ` · respondeu ${ago(i.replied_at)}` : " · sem resposta ainda"}
          </span>
        )}
        {["descartado", "sem_oportunidade"].includes(i.status) && (
          <button disabled={!!busy} onClick={() => run("reanalyze", { action: "reanalyze" })} className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-gray-600 hover:bg-gray-100 disabled:opacity-50">
            {busy === "reanalyze" ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Analisar de novo
          </button>
        )}
      </div>
    </div>
  );
}

function FollowupList({ list, onOpen, onCancel }: { list: Followup[]; onOpen: (id: string) => void; onCancel: (id: string) => void }) {
  if (!list.length) return <div className="py-10 text-center text-sm text-gray-400">Nenhum follow-up automático agendado.</div>;
  return (
    <div className="divide-y divide-gray-100 rounded-xl border border-gray-200">
      <p className="px-3 py-2 text-[11px] text-gray-500">
        Follow-ups automáticos da Mila com leads que pararam de responder: até 2 tentativas, só em horário comercial. Antes de mandar, ela relê a conversa e desiste se a equipe entrou.
      </p>
      {list.map((f) => (
        <div key={f.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2">
          <div className="min-w-0">
            <div className="text-sm font-medium text-gray-900">{f.name || f.phone}</div>
            <div className="truncate text-[11px] text-gray-500">{f.attempt}ª tentativa {at(f.due_at)} · última: {f.last}</div>
          </div>
          <div className="flex gap-1">
            <button onClick={() => onOpen(f.id)} className="rounded-lg px-2 py-1 text-[11px] font-medium text-brand-700 hover:bg-brand-50">Abrir</button>
            <button onClick={() => onCancel(f.id)} className="rounded-lg px-2 py-1 text-[11px] font-medium text-gray-600 hover:bg-gray-100">Cancelar</button>
          </div>
        </div>
      ))}
    </div>
  );
}
