-- ===========================================================================
-- 043 — IA de Reservas (WhatsApp): pausa/retomada, resposta agendada (prioridade
-- humana + debounce), follow-up, perfil do contato e resumo de contexto.
-- O worker é a rota /api/whatsapp/ai-tick do PMS, chamada a cada minuto pelo
-- pg_cron (mesmo segredo do worker de campanhas: campaign_engine_config.worker_secret).
-- ===========================================================================

alter table public.whatsapp_conversations
  add column if not exists ai_pause_mode text check (ai_pause_mode in ('auto','manual')),
  add column if not exists ai_paused_at timestamptz,
  add column if not exists ai_paused_reason text,
  add column if not exists ai_resume_at timestamptz,
  add column if not exists ai_reply_due_at timestamptz,
  add column if not exists ai_followup_due_at timestamptz,
  add column if not exists ai_followup_count int not null default 0,
  add column if not exists ai_profile jsonb not null default '{}'::jsonb,
  add column if not exists ai_summary text,
  add column if not exists ai_summary_upto timestamptz,
  add column if not exists ai_last_human_at timestamptz;

create index if not exists wa_conv_ai_reply_due on public.whatsapp_conversations (ai_reply_due_at) where ai_reply_due_at is not null;
create index if not exists wa_conv_ai_followup_due on public.whatsapp_conversations (ai_followup_due_at) where ai_followup_due_at is not null;
create index if not exists wa_conv_ai_resume on public.whatsapp_conversations (ai_resume_at) where ai_resume_at is not null;

alter table public.ai_agents
  add column if not exists behavior jsonb not null default '{
    "debounce_seconds": 20,
    "human_priority": {"enabled": true, "delay_minutes": 5,
      "hours": {"mon":{"open":"08:00","close":"20:00"},"tue":{"open":"08:00","close":"20:00"},"wed":{"open":"08:00","close":"20:00"},
                "thu":{"open":"08:00","close":"20:00"},"fri":{"open":"08:00","close":"20:00"},"sat":{"open":"08:00","close":"20:00"},
                "sun":{"open":"08:00","close":"20:00"}}},
    "on_human_reply": {"mode": "auto", "resume_after_hours": 12},
    "handoff": {"manual_reasons": ["comprovante","problema","reclamacao"], "resume_after_hours": 12},
    "followup": {"enabled": true, "first_after_hours": 4, "second_after_hours": 22, "max": 2, "window_start": "09:00", "window_end": "20:00"},
    "history_messages": 30,
    "summary_after_messages": 40,
    "transcribe_audio": true
  }'::jsonb;

-- Claim atômico das respostas vencidas (o worker pode rodar em paralelo).
create or replace function public.ai_claim_due_replies(p_limit int default 5)
returns setof uuid language plpgsql security definer set search_path = public as $$
begin
  return query
  with due as (
    select id from whatsapp_conversations
    where ai_reply_due_at is not null and ai_reply_due_at <= now() and ai_active = true
    order by ai_reply_due_at
    limit p_limit
    for update skip locked
  )
  update whatsapp_conversations c set ai_reply_due_at = null
  from due where c.id = due.id
  returning c.id;
end; $$;

create or replace function public.ai_claim_due_followups(p_limit int default 5)
returns setof uuid language plpgsql security definer set search_path = public as $$
begin
  return query
  with due as (
    select id from whatsapp_conversations
    where ai_followup_due_at is not null and ai_followup_due_at <= now() and ai_active = true
    order by ai_followup_due_at
    limit p_limit
    for update skip locked
  )
  update whatsapp_conversations c set ai_followup_due_at = null
  from due where c.id = due.id
  returning c.id;
end; $$;

revoke all on function public.ai_claim_due_replies(int) from public, anon, authenticated;
revoke all on function public.ai_claim_due_followups(int) from public, anon, authenticated;

-- "Só conversas novas": as conversas que já existem no número de Reservas ficam
-- pausadas sem retomada automática; a equipe liga a IA nelas uma a uma, se quiser.
update public.whatsapp_conversations c
set ai_active = false,
    ai_pause_mode = 'manual',
    ai_paused_at = now(),
    ai_paused_reason = 'Conversa anterior à ativação da nova IA'
from public.whatsapp_lines l
where l.id = c.line_id and l.purpose = 'booking';
