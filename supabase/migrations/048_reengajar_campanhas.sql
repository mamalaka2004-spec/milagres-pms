-- Campanhas de reengajamento com parâmetros (ex.: "Réveillon e Janeiro 2027", "Carnaval 2027").
-- Qualquer pessoa da equipe cria a campanha no PMS, escolhe o período que quer vender e os
-- públicos; a Mila monta as mensagens e tudo cai em "Para revisar". Nada sai sem aprovação,
-- e o envio segue as mesmas regras anti-banimento do Reengajar.

create table if not exists reengage_campaigns (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  nome text not null,
  -- Período que a campanha quer vender (as datas da oferta).
  alvo_inicio date not null,
  alvo_fim date not null,
  reveillon boolean not null default false,
  -- hospedes_periodo: já se hospedaram nesses meses (dos contatos "Nome 08/01 A 15/01 Casa")
  -- hospedes_reveillon: passaram a virada com a gente
  -- consultas: conversas do WhatsApp de Reservas que falaram das palavras-chave ou pediram datas no período
  publicos text[] not null default '{hospedes_periodo,hospedes_reveillon,consultas}',
  meses int[] not null default '{}',
  palavras text,
  -- Não chama quem recebeu reengajamento nos últimos N dias.
  excluir_dias int not null default 45 check (excluir_dias between 0 and 365),
  limite int not null default 150 check (limite between 1 and 500),
  created_by uuid references users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (alvo_fim >= alvo_inicio)
);
alter table reengage_campaigns enable row level security;
create index if not exists reengage_campaigns_company_idx on reengage_campaigns (company_id, created_at desc);

-- Itens de campanha: podem ser de um contato que ainda não tem conversa no PMS
-- (a conversa é criada no envio). O reengajamento normal continua com um item por conversa.
alter table reengage_items add column if not exists campaign_id uuid references reengage_campaigns(id) on delete cascade;
alter table reengage_items add column if not exists contact_id uuid references whatsapp_contacts(id) on delete set null;
alter table reengage_items add column if not exists contact_phone text;
alter table reengage_items add column if not exists fonte text;
alter table reengage_items alter column conversation_id drop not null;
alter table reengage_items drop constraint if exists reengage_items_conversation_id_key;
create unique index if not exists reengage_items_conv_uniq on reengage_items (conversation_id) where campaign_id is null;
create unique index if not exists reengage_items_campaign_phone_uniq on reengage_items (campaign_id, contact_phone) where campaign_id is not null;
alter table reengage_items drop constraint if exists reengage_items_tipo_check;
alter table reengage_items add constraint reengage_items_tipo_check check (tipo in ('retomar', 'retorno', 'venda', 'campanha'));
alter table reengage_items drop constraint if exists reengage_items_target_check;
alter table reengage_items add constraint reengage_items_target_check check (conversation_id is not null or contact_phone is not null);

-- O reengajamento normal ignora itens de campanha ao procurar conversas novas.
create or replace function public.reengage_candidates(p_company uuid, p_days int default 60, p_limit int default 500)
returns table (conversation_id uuid, last_message_at timestamptz)
language sql
stable
security definer
set search_path to 'public'
as $$
  select c.id, c.last_message_at
    from whatsapp_conversations c
    join whatsapp_lines l on l.id = c.line_id and l.purpose = 'booking'
   where c.company_id = p_company
     and c.last_message_at >= now() - make_interval(days => greatest(1, least(p_days, 180)))
     and c.last_message_at < now() - interval '2 days'
     and c.guest_id is null
     and c.reservation_id is null
     and not exists (select 1 from reengage_items r where r.conversation_id = c.id and r.campaign_id is null)
     and not exists (
       select 1 from whatsapp_contacts wc
        where wc.company_id = c.company_id and wc.phone_e164 = c.contact_phone and wc.do_not_contact
     )
     and exists (
       select 1 from whatsapp_messages m
        where m.conversation_id = c.id and m.direction = 'inbound'
          and m.text ~* '(valor|pre[cç]o|dispon|livre|data|di[aá]ria|reserv|r[ée]veillon|carnaval|pessoas|hospedag|casa|cobertura)'
     )
   order by c.last_message_at desc
   limit greatest(1, least(p_limit, 1000));
$$;
revoke all on function public.reengage_candidates(uuid, int, int) from public, anon, authenticated;
grant execute on function public.reengage_candidates(uuid, int, int) to service_role;

-- Público de uma campanha, sem repetir telefone (prioridade: Réveillon, hóspede do período, consulta).
-- Fica de fora: quem pediu para não ser contatado, quem já está na campanha, quem tem mensagem
-- de reengajamento pendente ou recebeu uma nos últimos excluir_dias dias, e quem conversou nos
-- últimos 3 dias (conversa viva fica com a Mila e a equipe).
create or replace function public.reengage_campaign_candidates(p_campaign uuid, p_limit int default 10)
returns table (fonte text, contact_id uuid, conversation_id uuid, phone text, nome text, estadia text, unit_hint text, last_message_at timestamptz)
language sql
stable
security definer
set search_path to 'public'
as $$
  with cp as (select * from reengage_campaigns where id = p_campaign),
  line as (
    select l.id from whatsapp_lines l join cp on cp.company_id = l.company_id
     where l.purpose = 'booking' and l.is_active order by l.created_at limit 1
  ),
  hosp as (
    select w.id as contact_id, w.phone_e164 as phone,
           coalesce(nullif(trim(w.first_name), ''), nullif(trim(w.display_name), '')) as nome,
           w.raw_label as estadia, w.unit_hint,
           (x.m)[1]::int as di, (x.m)[2]::int as mi, (x.m)[3]::int as dfim, (x.m)[4]::int as mo
      from whatsapp_contacts w
      join cp on cp.company_id = w.company_id
      cross join lateral (select regexp_match(coalesce(w.raw_label, ''), '(\d{1,2})/(\d{1,2})\s*[Aa]\s*(\d{1,2})/(\d{1,2})') as m) x
     where w.classification = 'hospede' and w.phone_e164 is not null and not coalesce(w.do_not_contact, false)
  ),
  pool as (
    select 'hospede_reveillon'::text as fonte, h.contact_id, h.phone, h.nome, h.estadia, h.unit_hint, 1 as prio
      from hosp h, cp
     where 'hospedes_reveillon' = any(cp.publicos)
       and (coalesce(h.estadia, '') ~* 'r[ée]veillon' or (h.mi = 12 and h.mo = 1))
    union all
    select 'hospede_periodo', h.contact_id, h.phone, h.nome, h.estadia, h.unit_hint, 2
      from hosp h, cp
     where 'hospedes_periodo' = any(cp.publicos) and (h.mi = any(cp.meses) or h.mo = any(cp.meses))
    union all
    select 'consulta', c.contact_id, c.contact_phone, coalesce(nullif(c.ai_profile->>'nome', ''), c.contact_name), null, null, 3
      from whatsapp_conversations c, cp, line
     where 'consultas' = any(cp.publicos)
       and c.line_id = line.id
       and c.guest_id is null and c.reservation_id is null
       and (
         (coalesce(cp.palavras, '') <> '' and exists (
           select 1 from whatsapp_messages m
            where m.conversation_id = c.id and m.direction = 'inbound' and m.text ~* cp.palavras))
         or (c.ai_profile->>'checkin' ~ '^\d{4}-\d{2}-\d{2}$'
             and extract(month from (c.ai_profile->>'checkin')::date)::int = any(cp.meses))
       )
  ),
  ranked as (
    select distinct on (p.phone) p.*
      from pool p
     where p.phone is not null
     order by p.phone, p.prio
  ),
  joined as (
    select r.fonte, coalesce(r.contact_id, c.contact_id) as contact_id, c.id as conversation_id, r.phone,
           coalesce(nullif(c.ai_profile->>'nome', ''), r.nome) as nome, r.estadia, r.unit_hint, c.last_message_at, r.prio
      from ranked r
      left join line on true
      left join lateral (
        select c.* from whatsapp_conversations c
         where c.line_id = line.id and (c.contact_phone = r.phone or (r.contact_id is not null and c.contact_id = r.contact_id))
         order by c.last_message_at desc nulls last limit 1
      ) c on true
  )
  select j.fonte, j.contact_id, j.conversation_id, j.phone, j.nome, j.estadia, j.unit_hint, j.last_message_at
    from joined j, cp
   where (j.last_message_at is null or j.last_message_at < now() - interval '3 days')
     and not exists (select 1 from reengage_items i where i.campaign_id = cp.id and i.contact_phone = j.phone)
     and not exists (
       select 1 from whatsapp_contacts wc
        where wc.company_id = cp.company_id and wc.phone_e164 = j.phone and wc.do_not_contact)
     and not exists (
       select 1 from reengage_items i
         left join whatsapp_conversations ic on ic.id = i.conversation_id
        where i.company_id = cp.company_id
          and (i.contact_phone = j.phone or ic.contact_phone = j.phone or (j.conversation_id is not null and i.conversation_id = j.conversation_id))
          and (i.status in ('agendado', 'enviando')
               or (i.status = 'sugerido' and i.campaign_id is distinct from cp.id)
               or (i.status = 'enviado' and i.sent_at > now() - make_interval(days => cp.excluir_dias))))
   order by j.prio, j.last_message_at desc nulls last
   limit greatest(1, least(p_limit, 50));
$$;
revoke all on function public.reengage_campaign_candidates(uuid, int) from public, anon, authenticated;
grant execute on function public.reengage_campaign_candidates(uuid, int) to service_role;
