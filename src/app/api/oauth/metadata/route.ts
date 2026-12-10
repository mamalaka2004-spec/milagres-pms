import { authServerMetadata, publicOrigin } from "@/lib/mcp/oauth";
import { json, preflight } from "@/lib/mcp/http";

export const dynamic = "force-dynamic";

/** Servido em /.well-known/oauth-authorization-server (rewrite no next.config). */
export async function GET(req: Request) {
  return json(authServerMetadata(publicOrigin(req)));
}

export const OPTIONS = preflight;
