/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest } from "next/server";
import { ToolError } from "./tools/types";

type Handler = (req: any, ctx: any) => Promise<Response>;

/**
 * Chama uma rota existente do PMS dentro do processo, com o usuário do token MCP
 * (via runWithMcpAuth). Reaproveita validação, regras, auditoria e notificações
 * da rota — o conector não duplica regra de negócio.
 */
export async function callRoute<T = any>(
  handler: Handler,
  opts: { method?: string; path?: string; body?: unknown; params?: Record<string, string> } = {}
): Promise<T> {
  const url = new URL(opts.path || "/", "http://pms.internal");
  const init: { method: string; headers: Record<string, string>; body?: string } = {
    method: opts.method || "POST",
    headers: { "content-type": "application/json", "x-mcp-internal": "1" },
  };
  if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
  const req = new NextRequest(url, init);
  const res = await handler(req, { params: Promise.resolve(opts.params ?? {}) });
  const payload = (await res.json().catch(() => null)) as any;
  if (!res.ok || payload?.success === false) {
    const msg = payload?.error || `Falha (${res.status})`;
    const details = payload?.details;
    const flat = details?.fieldErrors
      ? Object.entries(details.fieldErrors as Record<string, string[]>)
          .map(([k, v]) => `${k}: ${v.join(", ")}`)
          .join("; ")
      : "";
    const human =
      res.status === 403 ? "Seu perfil no PMS não tem permissão para esta ação." : res.status === 401 ? "Sessão inválida." : msg;
    throw new ToolError(flat ? `${human} (${flat})` : human);
  }
  return (payload?.data ?? payload) as T;
}
