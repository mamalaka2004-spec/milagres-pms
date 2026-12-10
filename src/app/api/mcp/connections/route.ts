import { NextRequest } from "next/server";
import { requireAuth } from "@/lib/auth";
import { logActivity } from "@/lib/audit/log";
import { listConnections, revokeConnectionForUser } from "@/lib/mcp/oauth";
import { apiError, apiServerError, apiSuccess, apiUnauthorized } from "@/lib/api/response";

export const dynamic = "force-dynamic";

/** Conexões de IA (Claude, ChatGPT…) do usuário logado: listar e desconectar. */
export async function GET() {
  try {
    const user = await requireAuth();
    return apiSuccess(await listConnections(user.id));
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    return apiServerError(error);
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const user = await requireAuth();
    const grantId = new URL(req.url).searchParams.get("grant_id") || "";
    if (!/^[0-9a-f-]{36}$/i.test(grantId)) return apiError("grant_id inválido", 400);
    const ok = await revokeConnectionForUser(user.id, grantId);
    if (!ok) return apiError("Conexão não encontrada", 404);
    await logActivity({ user, action: "mcp.disconnect", entityType: "mcp_client", details: { grant_id: grantId } });
    return apiSuccess({ revoked: true });
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    return apiServerError(error);
  }
}
