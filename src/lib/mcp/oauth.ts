/* eslint-disable @typescript-eslint/no-explicit-any */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import type { Database } from "@/types/database";

type User = Database["public"]["Tables"]["users"]["Row"];

/**
 * Servidor OAuth 2.1 mínimo do conector MCP (Claude, ChatGPT, agentes GPT).
 * Registro dinâmico de clientes (RFC 7591), código de autorização com PKCE S256,
 * tokens opacos guardados só como hash, refresh com rotação.
 */

export const SCOPE_READ = "pms.read";
export const SCOPE_WRITE = "pms.write";
export const SUPPORTED_SCOPES = [SCOPE_READ, SCOPE_WRITE];

export const ACCESS_TOKEN_TTL_S = 60 * 60; // 1 h
export const REFRESH_TOKEN_TTL_S = 60 * 60 * 24 * 30; // 30 dias (renova a cada uso)
const CODE_TTL_S = 60 * 10; // 10 min

/** Papéis que podem conectar. Camareira só vê Agenda/Operações — fora do conector. */
export const MCP_ALLOWED_ROLES = ["admin", "manager", "staff"] as const;

const db = () => createAdminClient() as any;

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function randomToken(prefix: string): string {
  return `${prefix}${randomBytes(32).toString("base64url")}`;
}

/** Origem pública do PMS (para metadados OAuth e URLs absolutas). */
export function publicOrigin(req: Request): string {
  const env = process.env.MCP_PUBLIC_URL || process.env.NEXT_PUBLIC_APP_URL;
  if (env) return env.replace(/\/+$/, "");
  const h = req.headers;
  const host = h.get("x-forwarded-host") || h.get("host");
  const proto = h.get("x-forwarded-proto") || "https";
  if (host) return `${proto}://${host}`;
  return new URL(req.url).origin;
}

export function mcpResourceUrl(origin: string): string {
  return `${origin}/api/mcp`;
}

export function authServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SUPPORTED_SCOPES,
    service_documentation: `${origin}/settings/conexoes-ia`,
  };
}

export function protectedResourceMetadata(origin: string) {
  return {
    resource: mcpResourceUrl(origin),
    authorization_servers: [origin],
    scopes_supported: SUPPORTED_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "Milagres PMS",
  };
}

/* ─────────────────────────── escopos ─────────────────────────── */

export function normalizeScopes(raw: string | null | undefined): string[] {
  const asked = (raw || "").split(/\s+/).filter(Boolean);
  const valid = asked.filter((s) => SUPPORTED_SCOPES.includes(s));
  // Sem escopo pedido (ou só desconhecidos) → leitura e escrita; o usuário decide na tela.
  if (valid.length === 0) return [...SUPPORTED_SCOPES];
  if (!valid.includes(SCOPE_READ)) valid.unshift(SCOPE_READ);
  return Array.from(new Set(valid));
}

/* ─────────────────────────── clientes ─────────────────────────── */

export interface OAuthClient {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
}

export function isAllowedRedirectUri(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  // Ferramentas locais (MCP Inspector, Claude Code, apps desktop).
  if (u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return true;
  return false;
}

export async function registerClient(input: { client_name?: string | null; redirect_uris: string[] }): Promise<OAuthClient> {
  const client = {
    client_id: `mcp_${randomBytes(16).toString("hex")}`,
    client_name: (input.client_name || "").trim().slice(0, 120) || null,
    redirect_uris: input.redirect_uris,
  };
  const { error } = await db().from("mcp_oauth_clients").insert(client);
  if (error) throw error;
  return client;
}

export async function getClient(clientId: string): Promise<OAuthClient | null> {
  if (!clientId) return null;
  const { data } = await db()
    .from("mcp_oauth_clients")
    .select("client_id, client_name, redirect_uris")
    .eq("client_id", clientId)
    .maybeSingle();
  return (data as OAuthClient | null) ?? null;
}

/** Nome legível do cliente para a tela de consentimento (não confiável — vem do registro). */
export function clientLabel(client: OAuthClient, redirectUri: string): { name: string; host: string } {
  let host = "";
  try {
    host = new URL(redirectUri).host;
  } catch {
    host = redirectUri;
  }
  return { name: client.client_name || host || "Aplicativo", host };
}

/* ─────────────────────────── códigos ─────────────────────────── */

export async function createAuthorizationCode(input: {
  client_id: string;
  user: Pick<User, "id" | "company_id">;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  resource: string | null;
}): Promise<string> {
  const code = randomToken("mlg_code_");
  const { error } = await db().from("mcp_oauth_codes").insert({
    code_hash: sha256(code),
    client_id: input.client_id,
    user_id: input.user.id,
    company_id: input.user.company_id,
    redirect_uri: input.redirect_uri,
    code_challenge: input.code_challenge,
    scope: input.scope,
    resource: input.resource,
    expires_at: new Date(Date.now() + CODE_TTL_S * 1000).toISOString(),
  });
  if (error) throw error;
  // Limpeza oportunista de códigos vencidos.
  await db().from("mcp_oauth_codes").delete().lt("expires_at", new Date(Date.now() - 86_400_000).toISOString());
  return code;
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const computed = createHash("sha256").update(verifier).digest("base64url");
  return computed === challenge;
}

export class OAuthError extends Error {
  constructor(public code: string, message: string, public status = 400) {
    super(message);
  }
}

interface TokenResponse {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
  refresh_token: string;
  scope: string;
}

async function issueTokens(input: {
  grant_id: string;
  client_id: string;
  user_id: string;
  company_id: string;
  scope: string;
}): Promise<TokenResponse> {
  const access = randomToken("mlg_at_");
  const refresh = randomToken("mlg_rt_");
  const now = Date.now();
  const base = {
    grant_id: input.grant_id,
    client_id: input.client_id,
    user_id: input.user_id,
    company_id: input.company_id,
    scope: input.scope,
  };
  const { error } = await db().from("mcp_oauth_tokens").insert([
    { ...base, kind: "access", token_hash: sha256(access), expires_at: new Date(now + ACCESS_TOKEN_TTL_S * 1000).toISOString() },
    { ...base, kind: "refresh", token_hash: sha256(refresh), expires_at: new Date(now + REFRESH_TOKEN_TTL_S * 1000).toISOString() },
  ]);
  if (error) throw error;
  await db().from("mcp_oauth_clients").update({ last_used_at: new Date().toISOString() }).eq("client_id", input.client_id);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_S, refresh_token: refresh, scope: input.scope };
}

export async function exchangeAuthorizationCode(input: {
  code: string;
  client_id: string;
  redirect_uri: string;
  code_verifier: string;
}): Promise<TokenResponse> {
  const { data: row } = await db().from("mcp_oauth_codes").select("*").eq("code_hash", sha256(input.code)).maybeSingle();
  if (!row) throw new OAuthError("invalid_grant", "Código inválido");
  if (row.used_at) {
    // Reuso de código: revoga o que foi emitido com ele (RFC 6749 §4.1.2).
    if (row.grant_id) await revokeGrant(row.grant_id);
    throw new OAuthError("invalid_grant", "Código já utilizado");
  }
  if (new Date(row.expires_at).getTime() < Date.now()) throw new OAuthError("invalid_grant", "Código expirado");
  if (row.client_id !== input.client_id) throw new OAuthError("invalid_grant", "Código de outro cliente");
  if (row.redirect_uri !== input.redirect_uri) throw new OAuthError("invalid_grant", "redirect_uri diferente");
  if (!verifyPkce(input.code_verifier || "", row.code_challenge)) throw new OAuthError("invalid_grant", "code_verifier inválido");

  // Marca como usado de forma atômica (só um pedido vence a corrida).
  const grantId = randomUUID();
  const { data: claimed } = await db()
    .from("mcp_oauth_codes")
    .update({ used_at: new Date().toISOString(), grant_id: grantId })
    .eq("code_hash", row.code_hash)
    .is("used_at", null)
    .select("code_hash");
  if (!claimed || claimed.length === 0) throw new OAuthError("invalid_grant", "Código já utilizado");

  await assertUserActive(row.user_id);
  return issueTokens({
    grant_id: grantId,
    client_id: row.client_id,
    user_id: row.user_id,
    company_id: row.company_id,
    scope: row.scope,
  });
}

export async function refreshAccessToken(input: { refresh_token: string; client_id: string }): Promise<TokenResponse> {
  const { data: row } = await db()
    .from("mcp_oauth_tokens")
    .select("*")
    .eq("token_hash", sha256(input.refresh_token || ""))
    .eq("kind", "refresh")
    .maybeSingle();
  if (!row) throw new OAuthError("invalid_grant", "Refresh token inválido");
  if (row.client_id !== input.client_id) throw new OAuthError("invalid_grant", "Refresh token de outro cliente");
  if (row.revoked_at) {
    // Refresh já rotacionado sendo reusado → possível vazamento: derruba a conexão inteira.
    await revokeGrant(row.grant_id);
    throw new OAuthError("invalid_grant", "Refresh token revogado");
  }
  if (new Date(row.expires_at).getTime() < Date.now()) throw new OAuthError("invalid_grant", "Refresh token expirado");

  const { data: claimed } = await db()
    .from("mcp_oauth_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("id", row.id)
    .is("revoked_at", null)
    .select("id");
  if (!claimed || claimed.length === 0) throw new OAuthError("invalid_grant", "Refresh token já utilizado");

  await assertUserActive(row.user_id);
  return issueTokens({
    grant_id: row.grant_id,
    client_id: row.client_id,
    user_id: row.user_id,
    company_id: row.company_id,
    scope: row.scope,
  });
}

async function assertUserActive(userId: string) {
  const { data: u } = await db().from("users").select("id, role, is_active").eq("id", userId).maybeSingle();
  if (!u || u.is_active === false || !(MCP_ALLOWED_ROLES as readonly string[]).includes(u.role)) {
    throw new OAuthError("invalid_grant", "Usuário sem acesso ao conector");
  }
}

export async function revokeGrant(grantId: string) {
  await db().from("mcp_oauth_tokens").update({ revoked_at: new Date().toISOString() }).eq("grant_id", grantId).is("revoked_at", null);
}

export async function revokeToken(token: string) {
  const { data: row } = await db().from("mcp_oauth_tokens").select("grant_id").eq("token_hash", sha256(token)).maybeSingle();
  if (row) await revokeGrant(row.grant_id);
}

/* ─────────────────────────── validação do Bearer ─────────────────────────── */

export interface VerifiedToken {
  user: User;
  client: OAuthClient;
  scopes: string[];
}

export async function verifyAccessToken(token: string): Promise<VerifiedToken | null> {
  if (!token || !token.startsWith("mlg_at_")) return null;
  const { data: row } = await db()
    .from("mcp_oauth_tokens")
    .select("id, user_id, company_id, client_id, scope, expires_at, revoked_at, last_used_at")
    .eq("token_hash", sha256(token))
    .eq("kind", "access")
    .maybeSingle();
  if (!row || row.revoked_at || new Date(row.expires_at).getTime() < Date.now()) return null;

  const [{ data: user }, client] = await Promise.all([
    db().from("users").select("*").eq("id", row.user_id).maybeSingle(),
    getClient(row.client_id),
  ]);
  if (!user || !client) return null;
  if (user.is_active === false || user.company_id !== row.company_id) return null;
  if (!(MCP_ALLOWED_ROLES as readonly string[]).includes(user.role)) return null;

  // Marca uso no máximo 1x por minuto (evita escrita a cada chamada).
  if (!row.last_used_at || Date.now() - new Date(row.last_used_at).getTime() > 60_000) {
    await db().from("mcp_oauth_tokens").update({ last_used_at: new Date().toISOString() }).eq("id", row.id);
  }
  return { user: user as User, client, scopes: String(row.scope).split(/\s+/).filter(Boolean) };
}

/* ─────────────────────────── conexões do usuário ─────────────────────────── */

export interface McpConnection {
  grant_id: string;
  client_name: string;
  scopes: string[];
  connected_at: string;
  last_used_at: string | null;
}

/** Conexões ativas (um "grant" por autorização) do usuário — para a tela de Configurações. */
export async function listConnections(userId: string): Promise<McpConnection[]> {
  const { data } = await db()
    .from("mcp_oauth_tokens")
    .select("grant_id, client_id, scope, created_at, last_used_at, kind, expires_at")
    .eq("user_id", userId)
    .is("revoked_at", null)
    .gt("expires_at", new Date().toISOString())
    .order("created_at", { ascending: true })
    .limit(500);
  const rows = (data ?? []) as any[];
  const byGrant = new Map<string, McpConnection & { client_id: string }>();
  for (const r of rows) {
    const cur = byGrant.get(r.grant_id);
    const last = r.last_used_at || null;
    if (!cur) {
      byGrant.set(r.grant_id, {
        grant_id: r.grant_id,
        client_id: r.client_id,
        client_name: r.client_id,
        scopes: String(r.scope).split(/\s+/).filter(Boolean),
        connected_at: r.created_at,
        last_used_at: last,
      });
    } else if (last && (!cur.last_used_at || last > cur.last_used_at)) {
      cur.last_used_at = last;
    }
  }
  const clientIds = Array.from(new Set(Array.from(byGrant.values()).map((g) => g.client_id)));
  if (clientIds.length) {
    const { data: clients } = await db().from("mcp_oauth_clients").select("client_id, client_name").in("client_id", clientIds);
    const names = new Map(((clients ?? []) as any[]).map((c) => [c.client_id, c.client_name]));
    for (const g of byGrant.values()) g.client_name = names.get(g.client_id) || "Aplicativo";
  }
  return Array.from(byGrant.values())
    .map(({ client_id: _c, ...rest }) => rest) // eslint-disable-line @typescript-eslint/no-unused-vars
    .sort((a, b) => (b.last_used_at || b.connected_at).localeCompare(a.last_used_at || a.connected_at));
}

export async function revokeConnectionForUser(userId: string, grantId: string): Promise<boolean> {
  const { data } = await db()
    .from("mcp_oauth_tokens")
    .update({ revoked_at: new Date().toISOString() })
    .eq("grant_id", grantId)
    .eq("user_id", userId)
    .is("revoked_at", null)
    .select("id");
  return !!data && data.length > 0;
}

/* ─────────────────────────── pedido de autorização ─────────────────────────── */

export interface AuthorizeRequest {
  client: OAuthClient;
  redirect_uri: string;
  code_challenge: string;
  state: string | null;
  scopes: string[];
  resource: string | null;
}

export type AuthorizeValidation =
  | { ok: true; req: AuthorizeRequest }
  /** redirectable=false: erro mostrado na tela (cliente/redirect inválidos nunca recebem redirect). */
  | { ok: false; error: string; description: string; redirectable: false }
  | { ok: false; error: string; description: string; redirectable: true; redirect_uri: string; state: string | null };

export async function validateAuthorizeRequest(p: Record<string, string | undefined>): Promise<AuthorizeValidation> {
  const client = await getClient(p.client_id || "");
  if (!client) return { ok: false, error: "invalid_client", description: "Aplicativo não registrado.", redirectable: false };

  const redirect_uri = p.redirect_uri || (client.redirect_uris.length === 1 ? client.redirect_uris[0] : "");
  if (!redirect_uri || !client.redirect_uris.includes(redirect_uri)) {
    return { ok: false, error: "invalid_request", description: "Endereço de retorno não registrado para este aplicativo.", redirectable: false };
  }
  const state = p.state ?? null;
  const fail = (error: string, description: string): AuthorizeValidation => ({ ok: false, error, description, redirectable: true, redirect_uri, state });

  if (p.response_type !== "code") return fail("unsupported_response_type", "response_type deve ser code");
  if (!p.code_challenge || !/^[A-Za-z0-9\-_]{43}$/.test(p.code_challenge)) return fail("invalid_request", "PKCE (code_challenge S256) é obrigatório");
  if ((p.code_challenge_method || "S256") !== "S256") return fail("invalid_request", "Só code_challenge_method S256");

  return {
    ok: true,
    req: {
      client,
      redirect_uri,
      code_challenge: p.code_challenge,
      state,
      scopes: normalizeScopes(p.scope),
      resource: p.resource || null,
    },
  };
}

export function redirectWithParams(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}
