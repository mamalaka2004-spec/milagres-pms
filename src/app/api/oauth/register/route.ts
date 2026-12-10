import { isAllowedRedirectUri, registerClient } from "@/lib/mcp/oauth";
import { json, preflight } from "@/lib/mcp/http";

export const dynamic = "force-dynamic";

/** Registro dinâmico de cliente (RFC 7591) — clientes públicos com PKCE. */
export async function POST(req: Request) {
  let body: Record<string, unknown> = {};
  try {
    body = (await req.json()) as Record<string, unknown>;
  } catch {
    return json({ error: "invalid_client_metadata", error_description: "JSON inválido" }, 400);
  }
  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u): u is string => typeof u === "string") : [];
  if (uris.length === 0 || uris.length > 10) {
    return json({ error: "invalid_redirect_uri", error_description: "Informe de 1 a 10 redirect_uris" }, 400);
  }
  const bad = uris.find((u) => !isAllowedRedirectUri(u) || u.length > 500);
  if (bad) return json({ error: "invalid_redirect_uri", error_description: `redirect_uri não permitida: ${bad}` }, 400);

  try {
    const client = await registerClient({
      client_name: typeof body.client_name === "string" ? body.client_name : null,
      redirect_uris: uris,
    });
    return json(
      {
        client_id: client.client_id,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: client.client_name ?? undefined,
        redirect_uris: client.redirect_uris,
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
      201
    );
  } catch (err) {
    console.error("[oauth/register]", err);
    return json({ error: "server_error" }, 500);
  }
}

export const OPTIONS = preflight;
