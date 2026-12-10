import { runWithMcpAuth } from "@/lib/mcp/context";
import { CORS_HEADERS, json, preflight } from "@/lib/mcp/http";
import { publicOrigin, verifyAccessToken } from "@/lib/mcp/oauth";
import { handleRpc } from "@/lib/mcp/server";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Conector MCP do Milagres PMS (Streamable HTTP, sem estado).
 * URL para colar no Claude/ChatGPT: https://<pms>/api/mcp
 */

function unauthorized(req: Request, description = "Conecte o PMS para continuar") {
  const origin = publicOrigin(req);
  const metadata = `${origin}/.well-known/oauth-protected-resource/api/mcp`;
  return json(
    { jsonrpc: "2.0", id: null, error: { code: -32001, message: description } },
    401,
    { "WWW-Authenticate": `Bearer realm="milagres-pms", resource_metadata="${metadata}", error="invalid_token", error_description="${description}"` }
  );
}

export async function POST(req: Request) {
  const header = req.headers.get("authorization") || "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token) return unauthorized(req);
  const verified = await verifyAccessToken(token);
  if (!verified) return unauthorized(req, "Token inválido ou expirado");

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const auth = {
    user: verified.user,
    clientId: verified.client.client_id,
    clientName: verified.client.client_name,
    scopes: verified.scopes,
  };
  const ctx = {
    user: verified.user,
    companyId: verified.user.company_id,
    scopes: verified.scopes,
    clientName: verified.client.client_name,
    origin: publicOrigin(req),
  };

  return runWithMcpAuth(auth, async () => {
    if (Array.isArray(body)) {
      if (body.length === 0) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } }, 400);
      const results = (await Promise.all(body.map((m) => handleRpc(m, ctx)))).filter(Boolean);
      return results.length ? json(results) : new Response(null, { status: 202, headers: CORS_HEADERS });
    }
    const result = await handleRpc(body as never, ctx);
    return result ? json(result) : new Response(null, { status: 202, headers: CORS_HEADERS });
  });
}

/** Sem stream SSE do servidor (o conector não envia notificações espontâneas). */
export async function GET(req: Request) {
  const header = req.headers.get("authorization") || "";
  if (!header) return unauthorized(req);
  return new Response("Este servidor MCP não abre stream SSE; use POST.", {
    status: 405,
    headers: { Allow: "POST, OPTIONS", ...CORS_HEADERS },
  });
}

export async function DELETE() {
  // Sem sessões — nada a encerrar.
  return new Response(null, { status: 405, headers: { Allow: "POST, OPTIONS", ...CORS_HEADERS } });
}

export const OPTIONS = preflight;

