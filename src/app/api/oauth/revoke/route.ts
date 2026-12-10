import { revokeToken } from "@/lib/mcp/oauth";
import { json, preflight, readParams } from "@/lib/mcp/http";

export const dynamic = "force-dynamic";

/** Revogação (RFC 7009): derruba a conexão inteira do token informado. Sempre 200. */
export async function POST(req: Request) {
  const p = await readParams(req);
  if (p.token) {
    try {
      await revokeToken(p.token);
    } catch (err) {
      console.error("[oauth/revoke]", err);
    }
  }
  return json({});
}

export const OPTIONS = preflight;
