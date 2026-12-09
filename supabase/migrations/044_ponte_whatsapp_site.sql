-- Ponte WhatsApp ⇄ site da Mila.
-- Cada conversa do WhatsApp de Reservas ganha um código curto que vai nos links do site
-- que a Mila manda (?m=código). O site lê só o resumo do interesse (primeiro nome, datas,
-- grupo, casas) e grava o código na sessão do chat do site, ligando as duas conversas.

alter table whatsapp_conversations
  add column if not exists site_code text,
  add column if not exists site_code_at timestamptz;
create unique index if not exists whatsapp_conversations_site_code_key on whatsapp_conversations (site_code) where site_code is not null;

alter table site_chat_sessions add column if not exists wa_code text;
create index if not exists site_chat_sessions_wa_code_idx on site_chat_sessions (wa_code) where wa_code is not null;

-- Resumo do interesse para o site. Nunca devolve telefone, reserva ou dado sensível.
-- Para quem já é hóspede (ou diz ter reserva) devolve só o primeiro nome.
create or replace function public.mila_ponte(p_code text)
returns jsonb
language plpgsql
security definer
set search_path to 'public'
as $$
declare
  c record;
  p jsonb;
  nome text;
  hosp int;
begin
  if p_code is null or lower(p_code) !~ '^[a-z0-9]{8,16}$' then
    return null;
  end if;
  select ai_profile, contact_name into c
    from whatsapp_conversations
   where site_code = lower(p_code) and site_code_at > now() - interval '7 days'
   limit 1;
  if not found then
    return null;
  end if;
  p := coalesce(c.ai_profile, '{}'::jsonb);
  nome := nullif(split_part(trim(coalesce(p->>'nome', c.contact_name, '')), ' ', 1), '');
  if nome is not null and nome !~ '^[[:alpha:]À-ÿ''-]{2,30}$' then
    nome := null;
  end if;
  if coalesce(p->>'tipo', 'lead') not in ('lead', 'outro') then
    return jsonb_build_object('nome', nome);
  end if;
  hosp := nullif(coalesce((p->>'adultos')::int, 0) + coalesce((p->>'criancas')::int, 0), 0);
  return jsonb_strip_nulls(jsonb_build_object(
    'nome', nome,
    'checkin', case when p->>'checkin' ~ '^\d{4}-\d{2}-\d{2}$' and (p->>'checkin')::date >= current_date then p->>'checkin' end,
    'checkout', case when p->>'checkout' ~ '^\d{4}-\d{2}-\d{2}$' and (p->>'checkin')::date >= current_date then p->>'checkout' end,
    'hospedes', hosp,
    'imoveis', case when jsonb_typeof(p->'imoveis_interesse') = 'array' then p->'imoveis_interesse' end
  ));
exception when others then
  return null;
end;
$$;
revoke all on function public.mila_ponte(text) from public;
grant execute on function public.mila_ponte(text) to anon, authenticated;

-- site_chat_log passa a guardar o código do WhatsApp (src.wa_code) na sessão.
create or replace function public.site_chat_log(p_session uuid, p_role text, p_content text, p_page text default null, p_meta jsonb default '{}'::jsonb)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  src jsonb := coalesce(p_meta->'src', '{}'::jsonb);
  ui text := p_meta->'data'->>'ui';
  wa text := case when lower(src->>'wa_code') ~ '^[a-z0-9]{8,16}$' then lower(src->>'wa_code') end;
begin
  if p_session is null or p_role not in ('user','assistant','event') or coalesce(length(p_content),0) = 0 then
    return;
  end if;
  insert into site_chat_sessions as s (id, first_page, last_page, msg_count, handoff, avail_checked, price_checked, wa_clicked,
     nudge_seen, chat_opened, source, medium, campaign, referrer, landing, device, city, region, country, wa_code)
  values (p_session, left(p_page,120), left(p_page,120), case when p_role = 'event' then 0 else 1 end,
     coalesce((p_meta->>'handoff')::boolean,false), coalesce((p_meta->>'avail')::boolean,false),
     coalesce((p_meta->>'price')::boolean,false), coalesce((p_meta->>'wa')::boolean,false),
     ui = 'nudge', (ui = 'open' or p_role = 'user'),
     left(src->>'source',60), left(src->>'medium',60), left(src->>'campaign',120), left(src->>'referrer',300),
     left(src->>'landing',300), left(src->>'device',20), left(src->>'city',80), left(src->>'region',40), left(src->>'country',8), wa)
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
    wa_code = coalesce(s.wa_code, excluded.wa_code)
  where s.msg_count < 400;
  insert into site_chat_messages (session_id, role, content, page, meta)
  select p_session, p_role, left(p_content, 4000), left(p_page,120), coalesce(p_meta,'{}'::jsonb) - 'src'
  where (select msg_count from site_chat_sessions where id = p_session) <= 400;
end; $function$;
