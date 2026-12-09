-- Reengajar: oportunidades em conversas antigas do WhatsApp de Reservas.
-- A Mila lê a conversa e sugere uma mensagem; a equipe aprova, edita ou descarta.
-- Só itens aprovados são enviados, um por vez, pelo worker ai-tick, dentro das regras
-- anti-banimento (janela 9h–19h, intervalo aleatório, limite diário).

create table if not exists reengage_items (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references companies(id) on delete cascade,
  conversation_id uuid not null references whatsapp_conversations(id) on delete cascade,
  status text not null default 'sugerido'
    check (status in ('sugerido', 'sem_oportunidade', 'agendado', 'enviando', 'enviado', 'descartado', 'pulado', 'erro')),
  temperatura text check (temperatura in ('quente', 'morna', 'fria')),
  nome text,
  interesse text,
  imoveis text[],
  checkin date,
  checkout date,
  hospedes int,
  motivo text,
  agenda text,
  mensagem text,
  conv_last_at timestamptz,
  analyzed_at timestamptz not null default now(),
  approved_by uuid references users(id) on delete set null,
  approved_at timestamptz,
  scheduled_for timestamptz,
  sent_at timestamptz,
  message_id uuid,
  replied_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (conversation_id)
);
create index if not exists reengage_items_due_idx on reengage_items (scheduled_for) where status = 'agendado';
create index if not exists reengage_items_company_idx on reengage_items (company_id, status);

-- Acesso só pelas rotas do servidor (service role).
alter table reengage_items enable row level security;

-- 047: tipos de reengajamento (retomar conversa, "volte para Milagres" para quem já se
-- hospedou, e leads de venda guardados até a página de vendas) e o status "aguardando".
alter table reengage_items add column if not exists tipo text not null default 'retomar';
alter table reengage_items drop constraint if exists reengage_items_tipo_check;
alter table reengage_items add constraint reengage_items_tipo_check check (tipo in ('retomar', 'retorno', 'venda'));
alter table reengage_items drop constraint if exists reengage_items_status_check;
alter table reengage_items add constraint reengage_items_status_check
  check (status in ('sugerido', 'sem_oportunidade', 'aguardando', 'agendado', 'enviando', 'enviado', 'descartado', 'pulado', 'erro'));
alter table reengage_items add column if not exists triado_at timestamptz;
