-- Conector MCP do PMS (Claude, ChatGPT e agentes GPT): OAuth 2.1 próprio.
-- Clientes registrados (registro dinâmico), códigos de autorização (PKCE) e tokens.
-- Tokens e códigos são guardados só como hash SHA-256 — o valor em claro nunca fica no banco.
-- Só o service role lê/escreve (RLS ligado e sem políticas).

create table if not exists public.mcp_oauth_clients (
  id uuid primary key default gen_random_uuid(),
  client_id text not null unique,
  client_name text,
  redirect_uris text[] not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create table if not exists public.mcp_oauth_codes (
  code_hash text primary key,
  client_id text not null references public.mcp_oauth_clients(client_id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  company_id uuid not null,
  redirect_uri text not null,
  code_challenge text not null,
  scope text not null,
  resource text,
  expires_at timestamptz not null,
  used_at timestamptz,
  grant_id uuid,
  created_at timestamptz not null default now()
);

create table if not exists public.mcp_oauth_tokens (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  kind text not null check (kind in ('access', 'refresh')),
  grant_id uuid not null,
  client_id text not null references public.mcp_oauth_clients(client_id) on delete cascade,
  user_id uuid not null references public.users(id) on delete cascade,
  company_id uuid not null,
  scope text not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists mcp_oauth_tokens_grant_idx on public.mcp_oauth_tokens (grant_id);
create index if not exists mcp_oauth_tokens_user_idx on public.mcp_oauth_tokens (user_id, revoked_at);
create index if not exists mcp_oauth_codes_expires_idx on public.mcp_oauth_codes (expires_at);

alter table public.mcp_oauth_clients enable row level security;
alter table public.mcp_oauth_codes enable row level security;
alter table public.mcp_oauth_tokens enable row level security;
