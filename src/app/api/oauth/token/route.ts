import { exchangeAuthorizationCode, OAuthError, refreshAccessToken } from "@/lib/mcp/oauth";
import { json, preflight, readParams } from "@/lib/mcp/http";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const p = await readParams(req);
  try {
    if (p.grant_type === "authorization_code") {
      if (!p.code || !p.client_id || !p.redirect_uri || !p.code_verifier) {
        return json({ error: "invalid_request", error_description: "code, client_id, redirect_uri e code_verifier são obrigatórios" }, 400);
      }
      return json(
        await exchangeAuthorizationCode({
          code: p.code,
          client_id: p.client_id,
          redirect_uri: p.redirect_uri,
          code_verifier: p.code_verifier,
        })
      );
    }
    if (p.grant_type === "refresh_token") {
      if (!p.refresh_token || !p.client_id) {
        return json({ error: "invalid_request", error_description: "refresh_token e client_id são obrigatórios" }, 400);
      }
      return json(await refreshAccessToken({ refresh_token: p.refresh_token, client_id: p.client_id }));
    }
    return json({ error: "unsupported_grant_type" }, 400);
  } catch (err) {
    if (err instanceof OAuthError) return json({ error: err.code, error_description: err.message }, err.status);
    console.error("[oauth/token]", err);
    return json({ error: "server_error" }, 500);
  }
}

export const OPTIONS = preflight;
