import { getAuthUser } from "@/lib/auth";
import { runWithMcpAuth } from "@/lib/mcp/context";
import { MCP_ALLOWED_ROLES, publicOrigin, SCOPE_READ } from "@/lib/mcp/oauth";
import { runReadTool } from "@/lib/mcp/server";
import { ToolError } from "@/lib/mcp/tools/types";
import { decodeArgs } from "@/lib/mcp/ui";
import { json } from "@/lib/mcp/http";

export const dynamic = "force-dynamic";

/** Dados do "ao vivo" (/ia/preview): roda a ferramenta de consulta com o login (cookie) do PMS. */
export async function GET(req: Request) {
  const user = await getAuthUser();
  if (!user) return json({ error: "Entre no PMS para ver esta visão." }, 401);
  if (!(MCP_ALLOWED_ROLES as readonly string[]).includes(user.role)) return json({ error: "Sem acesso." }, 403);

  const url = new URL(req.url);
  const tool = url.searchParams.get("t") || "";
  const args = decodeArgs(url.searchParams.get("a"));
  const ctx = { user, companyId: user.company_id, scopes: [SCOPE_READ], clientName: "PMS (ao vivo)", origin: publicOrigin(req) };
  try {
    const data = await runWithMcpAuth({ user, clientId: "pms-preview", clientName: ctx.clientName, scopes: ctx.scopes }, () =>
      runReadTool(tool, args, ctx)
    );
    return json({ data });
  } catch (err) {
    if (err instanceof ToolError) return json({ error: err.message }, 400);
    console.error("[mcp/preview]", err);
    return json({ error: "Erro ao carregar." }, 500);
  }
}
