-- Vigia da entrega de mensagens do WhatsApp (Evolution).
-- Quando a sessão da instância trava (fica "conectada" mas para de entregar), o PMS
-- reinicia a instância sozinho. Esta coluna guarda o último reinício automático,
-- para não reiniciar em sequência (intervalo mínimo controlado no código).
alter table public.whatsapp_lines
  add column if not exists last_restart_at timestamptz;

comment on column public.whatsapp_lines.last_restart_at is
  'Último reinício automático da instância pelo vigia de entrega (src/lib/whatsapp/watchdog.ts).';
