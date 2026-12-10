import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { logActivity } from "@/lib/audit/log";
import {
  createAuthorizationCode,
  MCP_ALLOWED_ROLES,
  publicOrigin,
  redirectWithParams,
  SCOPE_READ,
  SCOPE_WRITE,
  validateAuthorizeRequest,
} from "@/lib/mcp/oauth";
import { readParams } from "@/lib/mcp/http";

export const dynamic = "force-dynamic";

/** Resposta da tela de consentimento (/oauth/authorize): permitir ou negar. */
export async function POST(req: Request) {
  const origin = publicOrigin(req);
  // Só aceita o formulário vindo do próprio PMS (defesa contra CSRF além do SameSite).
  const from = req.headers.get("origin");
  if (from && from !== origin && from !== new URL(req.url).origin) {
    return new NextResponse("Origem não permitida", { status: 403 });
  }

  const p = await readParams(req);
  const v = await validateAuthorizeRequest(p);
  if (!v.ok) {
    if (v.redirectable) {
      return NextResponse.redirect(redirectWithParams(v.redirect_uri, { error: v.error, error_description: v.description, state: v.state }), 303);
    }
    return new NextResponse(v.description, { status: 400 });
  }
  const { req: ar } = v;

  const user = await getAuthUser();
  if (!user) {
    const back = `/oauth/authorize?${new URLSearchParams(Object.entries(p).filter(([k]) => !["decision", "access"].includes(k))).toString()}`;
    return NextResponse.redirect(`${origin}/login?redirectTo=${encodeURIComponent(back)}`, 303);
  }
  if (!(MCP_ALLOWED_ROLES as readonly string[]).includes(user.role) || user.is_active === false) {
    return NextResponse.redirect(redirectWithParams(ar.redirect_uri, { error: "access_denied", error_description: "Usuário sem acesso ao conector", state: ar.state }), 303);
  }

  if (p.decision !== "allow") {
    return NextResponse.redirect(redirectWithParams(ar.redirect_uri, { error: "access_denied", state: ar.state, iss: origin }), 303);
  }

  // O usuário pode reduzir para só leitura na tela; nunca ampliar além do pedido.
  const wantsWrite = p.access === "write" && ar.scopes.includes(SCOPE_WRITE);
  const scope = wantsWrite ? `${SCOPE_READ} ${SCOPE_WRITE}` : SCOPE_READ;

  const code = await createAuthorizationCode({
    client_id: ar.client.client_id,
    user,
    redirect_uri: ar.redirect_uri,
    code_challenge: ar.code_challenge,
    scope,
    resource: ar.resource,
  });
  await logActivity({
    user,
    action: "mcp.connect",
    entityType: "mcp_client",
    details: { label: ar.client.client_name || ar.client.client_id, scope },
  });
  return NextResponse.redirect(redirectWithParams(ar.redirect_uri, { code, state: ar.state, iss: origin }), 303);
}
