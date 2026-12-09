-- Conversas candidatas a reengajamento (WhatsApp de Reservas): pararam há 2+ dias,
-- dentro do período, sem hóspede/reserva ligada, sem análise anterior, sem opt-out,
-- e o contato falou de datas, valor, disponibilidade ou reserva.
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
     and not exists (select 1 from reengage_items r where r.conversation_id = c.id)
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
