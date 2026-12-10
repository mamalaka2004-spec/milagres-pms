import { protectedResourceMetadata, publicOrigin } from "@/lib/mcp/oauth";
import { json, preflight } from "@/lib/mcp/http";

export const dynamic = "force-dynamic";

/** Servido em /.well-known/oauth-protected-resource[/api/mcp] (rewrite no next.config). */
export async function GET(req: Request) {
  return json(protectedResourceMetadata(publicOrigin(req)));
}

export const OPTIONS = preflight;
