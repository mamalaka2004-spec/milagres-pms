-- Reengajar: um único lembrete 2 dias depois para quem não respondeu (aprovado junto com a
-- mensagem principal, com uma foto da casa) e o idioma da abordagem.
alter table reengage_items add column if not exists lembrete text;
alter table reengage_items add column if not exists lembrete_status text check (lembrete_status in ('enviado', 'pulado'));
alter table reengage_items add column if not exists lembrete_sent_at timestamptz;
alter table reengage_items add column if not exists lembrete_message_id uuid;
alter table reengage_items add column if not exists idioma text;
create index if not exists reengage_items_lembrete_idx on reengage_items (sent_at)
  where status = 'enviado' and lembrete is not null and lembrete_status is null and replied_at is null;
alter table reengage_items add column if not exists prioridade int;
