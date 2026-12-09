// ===========================================================================
// IA de Reservas — comportamento configurável no painel (ai_agents.behavior)
// e utilitários de horário (fuso de Alagoas).
// ===========================================================================

export type DayKey = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";
export type Hours = Partial<Record<DayKey, { open: string; close: string } | null>>;

export interface Behavior {
  /** Espera depois da última mensagem do contato, para juntar mensagens seguidas numa resposta só. */
  debounce_seconds: number;
  /** Em horário comercial, a IA espera alguns minutos para a equipe responder primeiro. */
  human_priority: { enabled: boolean; delay_minutes: number; hours: Hours };
  /** Quando alguém da equipe responde com a IA ligada: pausa com retomada (auto) ou só manual. */
  on_human_reply: { mode: "auto" | "manual"; resume_after_hours: number };
  /** Quando a própria IA passa para a equipe. Motivos da lista pausam sem retomada automática. */
  handoff: { manual_reasons: string[]; resume_after_hours: number };
  followup: { enabled: boolean; first_after_hours: number; second_after_hours: number; max: number; window_start: string; window_end: string };
  /** Mensagens recentes lidas a cada resposta; as mais antigas entram como resumo. */
  history_messages: number;
  summary_after_messages: number;
  transcribe_audio: boolean;
}

const ALL_DAYS: DayKey[] = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

export const DEFAULT_BEHAVIOR: Behavior = {
  debounce_seconds: 10,
  human_priority: {
    enabled: true,
    delay_minutes: 3,
    hours: Object.fromEntries(ALL_DAYS.map((d) => [d, { open: "08:00", close: "20:00" }])) as Hours,
  },
  on_human_reply: { mode: "auto", resume_after_hours: 12 },
  handoff: { manual_reasons: ["comprovante", "problema", "reclamacao"], resume_after_hours: 12 },
  followup: { enabled: true, first_after_hours: 4, second_after_hours: 22, max: 2, window_start: "09:00", window_end: "20:00" },
  history_messages: 30,
  summary_after_messages: 40,
  transcribe_audio: true,
};

const num = (v: unknown, def: number, min: number, max: number) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : def;
};

/** Junta o que está salvo no agente com os padrões, com limites seguros. */
export function resolveBehavior(raw: unknown): Behavior {
  const b = (raw && typeof raw === "object" ? raw : {}) as Partial<Behavior>;
  const d = DEFAULT_BEHAVIOR;
  const hp = { ...d.human_priority, ...(b.human_priority ?? {}) };
  const ohr = { ...d.on_human_reply, ...(b.on_human_reply ?? {}) };
  const ho = { ...d.handoff, ...(b.handoff ?? {}) };
  const fu = { ...d.followup, ...(b.followup ?? {}) };
  return {
    debounce_seconds: num(b.debounce_seconds, d.debounce_seconds, 5, 120),
    human_priority: { enabled: !!hp.enabled, delay_minutes: num(hp.delay_minutes, 5, 0, 60), hours: hp.hours ?? d.human_priority.hours },
    on_human_reply: { mode: ohr.mode === "manual" ? "manual" : "auto", resume_after_hours: num(ohr.resume_after_hours, 12, 1, 168) },
    handoff: {
      manual_reasons: Array.isArray(ho.manual_reasons) ? ho.manual_reasons.map(String) : d.handoff.manual_reasons,
      resume_after_hours: num(ho.resume_after_hours, 12, 1, 168),
    },
    followup: {
      enabled: !!fu.enabled,
      first_after_hours: num(fu.first_after_hours, 4, 1, 72),
      second_after_hours: num(fu.second_after_hours, 22, 1, 168),
      max: num(fu.max, 2, 0, 3),
      window_start: /^\d\d:\d\d$/.test(fu.window_start) ? fu.window_start : "09:00",
      window_end: /^\d\d:\d\d$/.test(fu.window_end) ? fu.window_end : "20:00",
    },
    history_messages: num(b.history_messages, 30, 10, 60),
    summary_after_messages: num(b.summary_after_messages, 40, 20, 200),
    transcribe_audio: b.transcribe_audio !== false,
  };
}

export const TZ = "America/Maceio";

function local(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = get("weekday").toLowerCase().slice(0, 3) as DayKey;
  const minutes = (parseInt(get("hour"), 10) % 24) * 60 + parseInt(get("minute"), 10);
  return { day, minutes };
}

const toMin = (hhmm: string) => {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + (m || 0);
};

/** Agora está dentro do horário (dia e faixa)? */
export function inHours(hours: Hours, now = new Date()): boolean {
  const { day, minutes } = local(now);
  const slot = hours[day];
  if (!slot) return false;
  return minutes >= toMin(slot.open) && minutes < toMin(slot.close);
}

/** Primeiro instante a partir de `from` dentro da janela diária [start, end) (todos os dias). */
export function nextInWindow(from: Date, start: string, end: string): Date {
  const s = toMin(start);
  const e = toMin(end);
  let t = new Date(from);
  for (let i = 0; i < 48 * 4; i++) {
    const { minutes } = local(t);
    if (minutes >= s && minutes < e) return t;
    t = new Date(t.getTime() + 15 * 60_000);
  }
  return from;
}

/** "segunda-feira, 07/12/2026, 14:05" no fuso local. */
export function nowLabel(now = new Date()) {
  return new Intl.DateTimeFormat("pt-BR", { timeZone: TZ, weekday: "long", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(now);
}

export function todayISO(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
