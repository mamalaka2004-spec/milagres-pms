-- Payloads crus de webhooks de WhatsApp (uazapi), guardados por 3 dias para conferir
-- formatos de eventos novos. Só o service role grava/lê (RLS ligado, sem políticas).
-- A limpeza (> 3 dias) roda no próprio webhook (src/app/api/webhooks/uazapi/route.ts).
create table if not exists public.whatsapp_webhook_debug (
  id bigint generated always as identity primary key,
  provider text not null,
  event text,
  payload jsonb not null,
  created_at timestamptz not null default now()
);
create index if not exists whatsapp_webhook_debug_created_idx on public.whatsapp_webhook_debug (created_at desc);
alter table public.whatsapp_webhook_debug enable row level security;

comment on table public.whatsapp_webhook_debug is
  'Payloads crus de webhooks de WhatsApp (3 dias), para diagnóstico. Token da instância mascarado.';
