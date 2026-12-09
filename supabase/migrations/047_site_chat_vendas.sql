-- Conversas do site no atendimento de VENDAS (página /vendas ou Mila no modo vendas).
-- O site manda meta.mode = 'vendas'; a sessão fica marcada para o PMS separar e medir.
alter table public.site_chat_sessions add column if not exists vendas boolean not null default false;
create index if not exists site_chat_sessions_vendas_idx on public.site_chat_sessions (vendas, last_at desc) where vendas;

create or replace function public.site_chat_log(p_session uuid, p_role text, p_content text, p_page text default null, p_meta jsonb default '{}'::jsonb)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  src jsonb := coalesce(p_meta->'src', '{}'::jsonb);
  ui text := p_meta->'data'->>'ui';
  sale boolean := coalesce(p_meta->>'mode','') = 'vendas' or coalesce(p_page,'') in ('vendas','/vendas');
  wa text := case when lower(src->>'wa_code') ~ '^[a-z0-9]{8,16}$' then lower(src->>'wa_code') end;
begin
  if p_session is null or p_role not in ('user','assistant','event') or coalesce(length(p_content),0) = 0 then
    return;
  end if;
  insert into site_chat_sessions as s (id, first_page, last_page, msg_count, handoff, avail_checked, price_checked, wa_clicked,
     nudge_seen, chat_opened, source, medium, campaign, referrer, landing, device, city, region, country, wa_code, vendas)
  values (p_session, left(p_page,120), left(p_page,120), case when p_role = 'event' then 0 else 1 end,
     coalesce((p_meta->>'handoff')::boolean,false), coalesce((p_meta->>'avail')::boolean,false),
     coalesce((p_meta->>'price')::boolean,false), coalesce((p_meta->>'wa')::boolean,false),
     ui = 'nudge', (ui = 'open' or p_role = 'user'),
     left(src->>'source',60), left(src->>'medium',60), left(src->>'campaign',120), left(src->>'referrer',300),
     left(src->>'landing',300), left(src->>'device',20), left(src->>'city',80), left(src->>'region',40), left(src->>'country',8), wa, sale)
  on conflict (id) do update set
    last_at = now(),
    last_page = coalesce(left(excluded.last_page,120), s.last_page),
    msg_count = s.msg_count + case when p_role = 'event' then 0 else 1 end,
    handoff = s.handoff or excluded.handoff,
    avail_checked = s.avail_checked or excluded.avail_checked,
    price_checked = s.price_checked or excluded.price_checked,
    wa_clicked = s.wa_clicked or excluded.wa_clicked,
    nudge_seen = coalesce(s.nudge_seen,false) or coalesce(excluded.nudge_seen,false),
    chat_opened = coalesce(s.chat_opened,false) or coalesce(excluded.chat_opened,false),
    source = coalesce(s.source, excluded.source),
    medium = coalesce(s.medium, excluded.medium),
    campaign = coalesce(s.campaign, excluded.campaign),
    referrer = coalesce(s.referrer, excluded.referrer),
    landing = coalesce(s.landing, excluded.landing),
    device = coalesce(s.device, excluded.device),
    city = coalesce(s.city, excluded.city),
    region = coalesce(s.region, excluded.region),
    country = coalesce(s.country, excluded.country),
    wa_code = coalesce(s.wa_code, excluded.wa_code),
    vendas = coalesce(s.vendas,false) or excluded.vendas
  where s.msg_count < 400;
  insert into site_chat_messages (session_id, role, content, page, meta)
  select p_session, p_role, left(p_content, 4000), left(p_page,120), coalesce(p_meta,'{}'::jsonb) - 'src'
  where (select msg_count from site_chat_sessions where id = p_session) <= 400;
end; $function$;
