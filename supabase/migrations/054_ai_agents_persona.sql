-- Atendimento do agente api_route: 'reservas' (Mila de Reservas) ou 'vendas' (Mila de Vendas).
-- Define o prompt padrão, a base de conhecimento e as ferramentas usadas pelo runtime.
alter table public.ai_agents add column if not exists persona text not null default 'reservas';
alter table public.ai_agents drop constraint if exists ai_agents_persona_check;
alter table public.ai_agents add constraint ai_agents_persona_check check (persona in ('reservas', 'vendas'));
comment on column public.ai_agents.persona is 'Atendimento do agente api_route: reservas (Mila de Reservas) ou vendas (Mila de Vendas). Define prompt padrão, base e ferramentas.';
