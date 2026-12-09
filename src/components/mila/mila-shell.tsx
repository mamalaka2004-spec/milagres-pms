"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatDistanceToNowStrict, format } from "date-fns";
import { ptBR } from "date-fns/locale";
import {
  ArrowLeft, Bot, CalendarCheck, Loader2, Mail, MapPin, Monitor, MousePointerClick,
  Phone, Search, Smartphone, Tag, User, MessageCircle,
} from "lucide-react";
import { createClient } from "@/lib/supabase/client";
import { cn } from "@/lib/utils/cn";
import { DispCard, EventRow, Md, PropCards, useCatalog } from "@/components/mila/mirror";

type Session = {
  id: string;
  created_at: string;
  last_at: string;
  first_page: string | null;
  last_page: string | null;
  msg_count: number;
  handoff: boolean;
  avail_checked: boolean;
  price_checked: boolean | null;
  wa_clicked: boolean | null;
  source: string | null;
  medium: string | null;
  campaign: string | null;
  referrer: string | null;
  landing: string | null;
  device: string | null;
  city: string | null;
  region: string | null;
  country: string | null;
  lead_name: string | null;
  lead_phone: string | null;
  lead_email: string | null;
  nudge_seen?: boolean | null;
  chat_opened?: boolean | null;
  wa_code?: string | null;
  vendas?: boolean | null;
};
type Message = { id: number; session_id: string; created_at: string; role: "user" | "assistant" | "event"; content: string; page: string | null; meta: Record<string, unknown> | null };

const PERIODS = [
  { id: "1", label: "Hoje", days: 0 },
  { id: "7", label: "7 dias", days: 7 },
  { id: "30", label: "30 dias", days: 30 },
  { id: "90", label: "90 dias", days: 90 },
] as const;
const FILTERS = [
  ["all", "Conversas"],
  ["visits", "Todas as visitas"],
  ["live", "Ao vivo"],
  ["lead", "Com contato"],
  ["wa", "Foram ao WhatsApp"],
  ["vendas", "Vendas"],
] as const;
const LIVE_MS = 5 * 60_000;

const isLive = (s: Session) => Date.now() - new Date(s.last_at).getTime() < LIVE_MS;
const hasLead = (s: Session) => !!(s.lead_phone || s.lead_email);
const sourceLabel = (s: Session) => s.source || "Sem origem";
const place = (s: Session) => [s.city, s.region].filter(Boolean).join(" · ") || (s.country && s.country !== "BR" ? s.country : "");
const pageLabel = (p: string | null) => (!p || p === "inicio" ? "Página inicial" : p.replace(/-/g, " "));
const waLink = (phone: string) => {
  const d = phone.replace(/\D/g, "");
  return `https://wa.me/${d.length <= 11 ? `55${d}` : d}`;
};

function since(days: number) {
  const d = new Date();
  if (days === 0) d.setHours(0, 0, 0, 0);
  else d.setDate(d.getDate() - days);
  return d.toISOString();
}

export function MilaShell() {
  const supabase = useMemo(() => createClient(), []);
  // As tabelas do chat do site não estão nos tipos gerados do banco.
  const db = supabase as unknown as { from: (t: string) => any }; // eslint-disable-line @typescript-eslint/no-explicit-any
  const [period, setPeriod] = useState<(typeof PERIODS)[number]["id"]>("7");
  const [filter, setFilter] = useState<(typeof FILTERS)[number][0]>("all");
  const [search, setSearch] = useState("");
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileThread, setMobileThread] = useState(false);
  const [, tick] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const days = PERIODS.find((p) => p.id === period)!.days;

  // /mila?s=<id> abre direto uma conversa (ex.: vindo do Chat Reservas).
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("s");
    if (id && /^[0-9a-f-]{36}$/i.test(id)) {
      setPeriod("90");
      setFilter("visits");
      setSelectedId(id);
      setMobileThread(true);
    }
  }, []);

  const load = useCallback(async () => {
    const { data, error: err } = await db
      .from("site_chat_sessions")
      .select("*")
      .gte("last_at", since(days))
      .order("last_at", { ascending: false })
      .limit(1000);
    if (err) setError("Não foi possível carregar as conversas.");
    else {
      setError(null);
      setSessions((data ?? []) as Session[]);
    }
    setLoading(false);
  }, [db, days]);

  useEffect(() => {
    setLoading(true);
    load();
  }, [load]);

  // Tempo real (e uma checagem a cada 20 s, caso o tempo real caia).
  useEffect(() => {
    const later = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(load, 500);
    };
    const channel = supabase
      .channel("mila-sessions")
      .on("postgres_changes", { event: "*", schema: "public", table: "site_chat_sessions" }, later)
      .subscribe();
    const poll = setInterval(() => {
      load();
      tick((n) => n + 1);
    }, 20_000);
    return () => {
      if (timer.current) clearTimeout(timer.current);
      clearInterval(poll);
      supabase.removeChannel(channel);
    };
  }, [supabase, load]);

  const inPeriod = useMemo(() => {
    const from = since(days);
    return sessions.filter((s) => s.created_at >= from);
  }, [sessions, days]);

  const stats = useMemo(() => {
    const convs = inPeriod.filter((s) => s.msg_count > 0);
    const n = convs.length;
    const count = (f: (s: Session) => boolean) => convs.filter(f).length;
    const funnel = [
      { label: "Viram o convite da Mila", v: inPeriod.filter((s) => s.nudge_seen).length },
      { label: "Abriram o chat", v: inPeriod.filter((s) => s.chat_opened || s.msg_count > 0).length },
      { label: "Conversaram", v: n },
      { label: "Consultaram datas", v: convs.filter((s) => s.avail_checked).length },
      { label: "Deixaram contato", v: convs.filter(hasLead).length },
      { label: "Foram ao WhatsApp", v: inPeriod.filter((s) => s.wa_clicked).length },
    ];
    // Vendas: visitas e conversas no atendimento de compra (página /vendas ou Mila no modo vendas).
    const sales = inPeriod.filter((s) => s.vendas);
    const bySource = new Map<string, { total: number; leads: number; wa: number }>();
    for (const s of convs) {
      const k = sourceLabel(s);
      const v = bySource.get(k) ?? { total: 0, leads: 0, wa: 0 };
      v.total++;
      if (hasLead(s)) v.leads++;
      if (s.wa_clicked) v.wa++;
      bySource.set(k, v);
    }
    return {
      n,
      live: sessions.filter(isLive).length,
      leads: count(hasLead),
      named: count((s) => !!s.lead_name),
      wa: count((s) => !!s.wa_clicked),
      handoff: count((s) => s.handoff),
      price: count((s) => !!s.price_checked),
      avail: count((s) => s.avail_checked),
      sources: [...bySource.entries()].sort((a, b) => b[1].total - a[1].total),
      funnel,
      sales: { visits: sales.length, convs: sales.filter((s) => s.msg_count > 0).length, leads: sales.filter(hasLead).length, wa: sales.filter((s) => s.wa_clicked).length },
    };
  }, [inPeriod, sessions]);

  const list = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sessions.filter((s) => {
      if (filter !== "visits" && !s.msg_count && filter !== "live") return false;
      if (filter === "live" && !isLive(s)) return false;
      if (filter === "lead" && !hasLead(s)) return false;
      if (filter === "wa" && !s.wa_clicked) return false;
      if (filter === "vendas" && !s.vendas) return false;
      if (!q) return true;
      return [s.lead_name, s.lead_phone, s.lead_email, s.source, s.city, s.campaign].some((v) => v?.toLowerCase().includes(q));
    });
  }, [sessions, filter, search]);

  const selected = sessions.find((s) => s.id === selectedId) ?? null;
  const pct = (v: number) => (stats.n ? `${Math.round((v / stats.n) * 100)}%` : "—");

  return (
    <div className="space-y-3">
      {/* Período */}
      <div className="flex flex-wrap items-center gap-1.5">
        {PERIODS.map((p) => (
          <button
            key={p.id}
            onClick={() => setPeriod(p.id)}
            className={cn(
              "px-3 py-1.5 text-xs rounded-full font-medium transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40",
              period === p.id ? "bg-brand-500 text-white" : "bg-white border border-gray-200 text-gray-600 hover:bg-gray-50",
            )}
          >
            {p.label}
          </button>
        ))}
        <span className="ml-auto inline-flex items-center gap-1.5 text-xs text-gray-500">
          <span className="relative flex h-2 w-2">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-400 opacity-60" />
            <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
          </span>
          Atualiza sozinho
        </span>
      </div>

      {/* Números */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-6">
        <Kpi label="Conversas" value={stats.n} />
        <Kpi label="Ao vivo agora" value={stats.live} accent={stats.live > 0} />
        <Kpi label="Deixaram contato" value={stats.leads} hint={pct(stats.leads)} />
        <Kpi label="Clicaram no WhatsApp" value={stats.wa} hint={pct(stats.wa)} />
        <Kpi label="Consultaram datas" value={stats.avail} hint={pct(stats.avail)} />
        <Kpi label="Viram preço" value={stats.price} hint={pct(stats.price)} />
      </div>

      {/* Funil */}
      <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
        <h2 className="mb-2 text-sm font-bold text-gray-800">Do convite ao WhatsApp</h2>
        <ul className="space-y-1.5">
          {stats.funnel.map((f) => {
            const top = Math.max(1, stats.funnel[0].v, stats.funnel[1].v);
            return (
              <li key={f.label} className="grid grid-cols-[150px_1fr_auto] items-center gap-2 text-xs sm:grid-cols-[190px_1fr_auto]">
                <span className="truncate font-medium text-gray-700">{f.label}</span>
                <span className="h-2.5 overflow-hidden rounded-full bg-gray-100">
                  <span className="block h-full rounded-full bg-brand-500" style={{ width: `${Math.max(2, (f.v / top) * 100)}%` }} />
                </span>
                <span className="tabular-nums text-gray-600">{f.v}</span>
              </li>
            );
          })}
        </ul>
        <p className="mt-2 text-[11px] text-gray-400">Convite e abertura do chat contam desde 7/12/2026, quando o site passou a registrar esses cliques.</p>
      </div>

      {/* Vendas */}
      {stats.sales.visits > 0 && (
        <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
          <div className="mb-2 flex items-center justify-between">
            <h2 className="text-sm font-bold text-gray-800">Imóveis à venda</h2>
            <button onClick={() => setFilter("vendas")} className="text-[11px] font-medium text-brand-600 hover:underline">
              Ver conversas de vendas
            </button>
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <Kpi label="Visitas no atendimento de vendas" value={stats.sales.visits} />
            <Kpi label="Conversaram com a Mila" value={stats.sales.convs} />
            <Kpi label="Deixaram contato" value={stats.sales.leads} />
            <Kpi label="Foram ao WhatsApp de Vendas" value={stats.sales.wa} />
          </div>
        </div>
      )}

      {/* Origem */}
      <div className="rounded-xl border border-gray-200 bg-white p-4 shadow-sm">
        <div className="mb-2 flex items-center justify-between">
          <h2 className="text-sm font-bold text-gray-800">De onde vieram</h2>
          <span className="text-[11px] text-gray-400">conversas · contatos · WhatsApp</span>
        </div>
        {stats.sources.length === 0 ? (
          <p className="text-sm text-gray-400">Sem conversas no período.</p>
        ) : (
          <ul className="space-y-1.5">
            {stats.sources.map(([name, v]) => (
              <li key={name} className="grid grid-cols-[110px_1fr_auto] items-center gap-2 text-xs sm:grid-cols-[150px_1fr_auto]">
                <span className="truncate font-medium text-gray-700">{name}</span>
                <span className="h-2 overflow-hidden rounded-full bg-gray-100">
                  <span className="block h-full rounded-full bg-brand-500" style={{ width: `${Math.max(4, (v.total / stats.n) * 100)}%` }} />
                </span>
                <span className="tabular-nums text-gray-500">
                  {v.total} · {v.leads} · {v.wa}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Lista + conversa */}
      <div className="flex h-[70vh] min-h-[480px] overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm">
        <aside className={cn("w-full shrink-0 flex-col border-r border-gray-200 bg-gray-50/40 lg:flex lg:w-[340px] xl:w-[380px]", mobileThread ? "hidden" : "flex")}>
          <div className="space-y-2.5 border-b border-gray-100 bg-white p-3">
            <div className="relative">
              <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" aria-hidden="true" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                aria-label="Buscar por nome, telefone, e-mail, origem ou cidade"
                placeholder="Nome, telefone, e-mail, origem…"
                className="w-full rounded-lg border border-gray-200 bg-gray-50 py-2 pl-9 pr-3 text-sm transition-colors duration-200 focus:border-brand-500 focus:bg-white focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
              />
            </div>
            <div className="flex flex-wrap gap-1">
              {FILTERS.map(([id, lbl]) => (
                <button
                  key={id}
                  onClick={() => setFilter(id)}
                  className={cn(
                    "rounded-full px-2.5 py-1 text-[11px] font-medium transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40",
                    filter === id ? "bg-brand-500 text-white" : "text-gray-500 hover:bg-gray-100",
                  )}
                >
                  {lbl}
                </button>
              ))}
            </div>
          </div>
          <div className="flex-1 overflow-y-auto">
            {loading ? (
              <div className="flex justify-center p-4 text-gray-400"><Loader2 className="animate-spin" size={16} /></div>
            ) : error ? (
              <div className="p-4 text-sm text-red-500">{error}</div>
            ) : list.length === 0 ? (
              <div className="p-8 text-center text-sm text-gray-400">Nenhuma conversa</div>
            ) : (
              <ul>
                {list.map((s) => (
                  <li key={s.id}>
                    <button
                      onClick={() => {
                        setSelectedId(s.id);
                        setMobileThread(true);
                      }}
                      className={cn(
                        "w-full border-b border-gray-100 px-3 py-2.5 text-left transition-colors duration-150 hover:bg-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand-400/40",
                        selectedId === s.id && "bg-white",
                      )}
                    >
                      <div className="flex items-center gap-2">
                        <span className={cn("h-2 w-2 shrink-0 rounded-full", isLive(s) ? "bg-emerald-500" : "bg-gray-300")} aria-label={isLive(s) ? "Ao vivo" : undefined} />
                        <span className="truncate text-sm font-semibold text-gray-800">{s.lead_name || "Visitante"}</span>
                        <span className="ml-auto shrink-0 text-[11px] text-gray-400">
                          {formatDistanceToNowStrict(new Date(s.last_at), { locale: ptBR, addSuffix: true })}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1 pl-4 text-[11px] text-gray-500">
                        <Chip>{sourceLabel(s)}{s.medium ? ` · ${s.medium}` : ""}</Chip>
                        {place(s) && <span className="truncate">{place(s)}</span>}
                        <span>· {s.msg_count} msg</span>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-1 pl-4">
                        {s.vendas && <Flag tone="brand">Vendas</Flag>}
                        {hasLead(s) && <Flag tone="brand">Contato</Flag>}
                        {s.avail_checked && <Flag>Datas</Flag>}
                        {s.price_checked && <Flag>Preço</Flag>}
                        {s.wa_clicked ? <Flag tone="green">WhatsApp</Flag> : s.handoff ? <Flag>Indicado WhatsApp</Flag> : null}
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </aside>

        <section className={cn("min-w-0 flex-1 flex-col", mobileThread ? "flex" : "hidden lg:flex")}>
          {selected ? (
            <Thread db={db} supabase={supabase} s={selected} onBack={() => setMobileThread(false)} />
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 text-gray-400">
              <div className="flex h-14 w-14 items-center justify-center rounded-full bg-brand-500/10"><Bot className="text-brand-500" size={24} /></div>
              <p className="text-sm">Selecione uma conversa</p>
            </div>
          )}
        </section>
      </div>
    </div>
  );
}

function Thread({ db, supabase, s, onBack }: { db: { from: (t: string) => any }; supabase: ReturnType<typeof createClient>; s: Session; onBack: () => void }) { // eslint-disable-line @typescript-eslint/no-explicit-any
  const [msgs, setMsgs] = useState<Message[]>([]);
  const cat = useCatalog();
  const [loading, setLoading] = useState(true);
  const scroll = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    const { data } = await db.from("site_chat_messages").select("*").eq("session_id", s.id).order("id", { ascending: true }).limit(500);
    setMsgs((data ?? []) as Message[]);
    setLoading(false);
  }, [db, s.id]);

  useEffect(() => {
    setLoading(true);
    setMsgs([]);
    load();
    const channel = supabase
      .channel(`mila-msg-${s.id}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "site_chat_messages", filter: `session_id=eq.${s.id}` }, (p) => {
        const m = p.new as Message;
        setMsgs((prev) => (prev.some((x) => x.id === m.id) ? prev : [...prev, m]));
      })
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [supabase, s.id, load]);

  // Sem tempo real, a lista de conversas recarrega a cada 20 s e muda last_at: recarrega a conversa junto.
  useEffect(() => {
    load();
  }, [s.last_at, load]);

  useEffect(() => {
    scroll.current?.scrollTo({ top: scroll.current.scrollHeight });
  }, [msgs.length]);

  // Conversa da mesma pessoa no WhatsApp de Reservas (veio de lá pelo link, ou foi para lá com o código).
  const [wa, setWa] = useState<{ id: string; from: boolean } | null>(null);
  useEffect(() => {
    let off = false;
    setWa(null);
    (async () => {
      if (s.wa_code) {
        const { data } = await db.from("whatsapp_conversations").select("id").eq("site_code", s.wa_code).limit(1);
        if (!off && data?.[0]) return setWa({ id: data[0].id, from: true });
      }
      const { data } = await db.from("whatsapp_conversations").select("id").eq("ai_profile->>site_sessao", s.id).limit(1);
      if (!off && data?.[0]) setWa({ id: data[0].id, from: false });
    })();
    return () => {
      off = true;
    };
  }, [db, s.id, s.wa_code]);

  return (
    <>
      <header className="space-y-2 border-b border-gray-100 p-3">
        <div className="flex items-center gap-2">
          <button onClick={onBack} className="rounded-lg p-1.5 text-gray-500 hover:bg-gray-100 lg:hidden" aria-label="Voltar para a lista">
            <ArrowLeft size={16} />
          </button>
          <div className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-500/10 text-brand-600"><User size={15} /></div>
          <div className="min-w-0">
            <div className="truncate text-sm font-bold text-gray-900">{s.lead_name || "Visitante"}</div>
            <div className="text-[11px] text-gray-500">
              Início {format(new Date(s.created_at), "dd/MM 'às' HH:mm", { locale: ptBR })} · {isLive(s) ? "ao vivo" : `última msg ${formatDistanceToNowStrict(new Date(s.last_at), { locale: ptBR, addSuffix: true })}`}
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-1.5 text-[11px]">
          {s.lead_phone && (
            <a href={waLink(s.lead_phone)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-1 font-medium text-emerald-700 hover:bg-emerald-100">
              <Phone size={11} /> {s.lead_phone}
            </a>
          )}
          {s.lead_email && (
            <a href={`mailto:${s.lead_email}`} className="inline-flex items-center gap-1 rounded-full bg-brand-500/10 px-2 py-1 font-medium text-brand-700 hover:bg-brand-500/20">
              <Mail size={11} /> {s.lead_email}
            </a>
          )}
          {wa && (
            <a href={`/conversations?c=${wa.id}`} className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-1 font-medium text-emerald-700 hover:bg-emerald-100">
              <Phone size={11} /> {wa.from ? "Veio do WhatsApp · abrir conversa" : "Continuou no WhatsApp · abrir conversa"}
            </a>
          )}
          {s.vendas && <Info icon={<Tag size={11} />}>Interesse em comprar imóvel</Info>}
          <Info icon={<Tag size={11} />}>
            {sourceLabel(s)}
            {s.medium ? ` · ${s.medium}` : ""}
            {s.campaign ? ` · ${s.campaign}` : ""}
          </Info>
          {place(s) && <Info icon={<MapPin size={11} />}>{place(s)}</Info>}
          {s.device && <Info icon={s.device === "computador" ? <Monitor size={11} /> : <Smartphone size={11} />}>{s.device}</Info>}
          {s.landing && <Info icon={<MousePointerClick size={11} />}>Entrou por {s.landing}</Info>}
        </div>
      </header>
      <div ref={scroll} className="flex-1 space-y-2 overflow-y-auto bg-gray-50/60 p-3">
        {loading ? (
          <div className="flex justify-center p-4 text-gray-400"><Loader2 className="animate-spin" size={16} /></div>
        ) : (
          msgs.map((m) => {
            if (m.role === "event") return <EventRow key={m.id} m={m} cat={cat} />;
            const meta = (m.meta ?? {}) as Record<string, unknown>;
            const disp = meta.disp as Parameters<typeof DispCard>[0]["d"] | undefined;
            const props = Array.isArray(meta.props) ? (meta.props as string[]) : [];
            return (
              <div key={m.id} className={cn("flex flex-col gap-1.5", m.role === "user" ? "items-end" : "items-start")}>
                {m.content !== "(cartão de disponibilidade)" && (
                  <div className={cn("max-w-[85%] rounded-2xl px-3 py-2 text-sm shadow-sm", m.role === "user" ? "rounded-br-md bg-brand-500 text-white" : "rounded-bl-md bg-white text-gray-800")}>
                    {m.role === "user" ? <span className="whitespace-pre-wrap">{m.content}</span> : <Md text={m.content} />}
                    <div className={cn("mt-1 flex flex-wrap items-center gap-1.5 text-[10px]", m.role === "user" ? "text-white/70" : "text-gray-400")}>
                      {m.role === "assistant" && <span className="font-semibold">Mila</span>}
                      <span>{format(new Date(m.created_at), "HH:mm")}</span>
                      {m.role === "user" && m.page && <span>· {pageLabel(m.page)}</span>}
                      {meta.handoff ? <span className="inline-flex items-center gap-0.5"><MessageCircle size={10} /> mostrou o botão do WhatsApp</span> : null}
                    </div>
                  </div>
                )}
                {disp && <DispCard d={disp} cat={cat} />}
                {!disp && props.length > 0 && <PropCards slugs={props} cat={cat} />}
                {!disp && meta.avail && !props.length ? <span className="text-[11px] text-gray-400"><CalendarCheck size={10} className="mr-0.5 inline" />mostrou um cartão de disponibilidade (registrado antes do espelho)</span> : null}
              </div>
            );
          })
        )}
      </div>
    </>
  );
}


function Kpi({ label, value, hint, accent }: { label: string; value: number; hint?: string; accent?: boolean }) {
  return (
    <div className="rounded-xl border border-gray-200 bg-white p-3 shadow-sm">
      <div className={cn("font-heading text-2xl font-semibold tabular-nums", accent ? "text-emerald-600" : "text-brand-600")}>
        {value}
        {hint && <span className="ml-1.5 text-xs font-medium text-gray-400">{hint}</span>}
      </div>
      <div className="text-[11px] font-medium uppercase tracking-wider text-gray-500">{label}</div>
    </div>
  );
}

function Chip({ children }: { children: React.ReactNode }) {
  return <span className="rounded-full bg-gray-100 px-1.5 py-0.5 font-medium text-gray-600">{children}</span>;
}

function Flag({ children, tone }: { children: React.ReactNode; tone?: "brand" | "green" }) {
  return (
    <span
      className={cn(
        "rounded px-1.5 py-0.5 text-[10px] font-semibold",
        tone === "brand" ? "bg-brand-500/10 text-brand-700" : tone === "green" ? "bg-emerald-50 text-emerald-700" : "bg-gray-100 text-gray-500",
      )}
    >
      {children}
    </span>
  );
}

function Info({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <span className="inline-flex max-w-full items-center gap-1 truncate rounded-full bg-gray-100 px-2 py-1 text-gray-600">
      {icon}
      <span className="truncate">{children}</span>
    </span>
  );
}
