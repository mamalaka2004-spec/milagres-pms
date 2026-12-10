/* eslint-disable @typescript-eslint/no-explicit-any */
import { ZodError } from "zod";
import { logActivity } from "@/lib/audit/log";
import { toJsonSchema } from "./json-schema";
import { SCOPE_WRITE } from "./oauth";
import { READ_TOOLS } from "./tools/read";
import { WRITE_TOOLS } from "./tools/write";
import { ToolError, type McpTool, type ToolContext } from "./tools/types";

/**
 * Servidor MCP (JSON-RPC 2.0 sobre Streamable HTTP, sem estado): cada POST traz
 * uma mensagem (ou lote) e recebe a resposta em JSON. Sem sessões nem SSE —
 * todas as ferramentas respondem de uma vez, o que funciona bem na Vercel.
 */

export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const SERVER_INFO = { name: "milagres-pms", title: "Milagres PMS", version: "1.0.0" };

const INSTRUCTIONS = `Conector do Milagres PMS (Milagres Hospedagens — aluguel por temporada em São Miguel dos Milagres/AL).
- Fale em português do Brasil. Datas no formato AAAA-MM-DD; check-out é o dia da saída. Valores em reais.
- Os imóveis têm nome curto (Kanui 201/Mar Bella, Villa Green, Tamoná 18, Tamoná 07, Cotinguiba 08, Duplex Kanui 116); se tiver dúvida, use listar_imoveis.
- Reservas feitas direto no Airbnb/Booking aparecem como bloqueios de calendário (sem valores); as diretas ficam como reservas do PMS.
- Ferramentas que alteram dados devolvem primeiro uma prévia. Mostre a prévia ao usuário e só repita com confirmar: true depois que ele aprovar. Nunca confirme por conta própria.
- Senhas, Wi-Fi e códigos de acesso não estão disponíveis por este conector.`;

const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS] as unknown as McpTool[];

function visibleTools(scopes: string[]): McpTool[] {
  const canWrite = scopes.includes(SCOPE_WRITE);
  return ALL_TOOLS.filter((t) => !t.write || canWrite);
}

function describeTool(t: McpTool) {
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema: toJsonSchema(t.input),
    annotations: {
      title: t.title,
      readOnlyHint: !t.write,
      destructiveHint: t.write ? !!t.destructive : false,
      idempotentHint: !t.write || !!t.idempotent,
      openWorldHint: !!t.openWorld,
    },
  };
}

type JsonRpcId = string | number | null;
interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: any;
}

function ok(id: JsonRpcId, result: unknown) {
  return { jsonrpc: "2.0" as const, id, result };
}
function fail(id: JsonRpcId, code: number, message: string, data?: unknown) {
  return { jsonrpc: "2.0" as const, id, error: { code, message, ...(data !== undefined ? { data } : {}) } };
}

function toolResult(payload: unknown, isError = false) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 1);
  const structured = payload && typeof payload === "object" && !Array.isArray(payload) ? (payload as Record<string, unknown>) : undefined;
  return {
    content: [{ type: "text", text }],
    ...(structured && !isError ? { structuredContent: structured } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

async function callTool(params: any, ctx: ToolContext) {
  const name = params?.name;
  const tool = ALL_TOOLS.find((t) => t.name === name);
  if (!tool) return { rpcError: { code: -32602, message: `Ferramenta desconhecida: ${name}` } };
  if (tool.write && !ctx.scopes.includes(SCOPE_WRITE)) {
    return { result: toolResult("Esta conexão foi autorizada só para consulta. Para fazer ações, desconecte e conecte de novo escolhendo 'Consultar e fazer ações'.", true) };
  }

  const parsed = tool.input.safeParse(params?.arguments ?? {});
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "argumentos"}: ${i.message}`).join("; ");
    return { result: toolResult(`Argumentos inválidos — ${msg}`, true) };
  }

  const started = Date.now();
  try {
    const out = await tool.handler(parsed.data, ctx);
    const executed = tool.write && (parsed.data as any)?.confirmar === true;
    if (executed) {
      await logActivity({
        user: ctx.user,
        action: "mcp.tool",
        entityType: "mcp_client",
        details: { label: ctx.clientName || "Conector de IA", ferramenta: tool.name, args: parsed.data as Record<string, unknown> },
      });
    }
    console.info(`[mcp] ${tool.name} ok ${Date.now() - started}ms user=${ctx.user.id}${executed ? " (executou)" : ""}`);
    return { result: toolResult(out) };
  } catch (err) {
    if (err instanceof ToolError) return { result: toolResult(err.message, true) };
    if (err instanceof ZodError) return { result: toolResult(`Dados inválidos: ${err.message}`, true) };
    console.error(`[mcp] ${tool.name} falhou`, err);
    return { result: toolResult("Erro interno ao executar a ferramenta. Tente de novo ou use o PMS.", true) };
  }
}

/** Processa uma mensagem JSON-RPC. Notificações (sem id) devolvem null. */
export async function handleRpc(msg: JsonRpcRequest, ctx: ToolContext): Promise<object | null> {
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return fail(msg?.id ?? null, -32600, "Invalid Request");
  }
  const isNotification = msg.id === undefined;
  const id = msg.id ?? null;

  switch (msg.method) {
    case "initialize": {
      const asked = msg.params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : SUPPORTED_PROTOCOL_VERSIONS[0];
      return ok(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return isNotification ? null : ok(id, {});
    case "tools/list":
      return ok(id, { tools: visibleTools(ctx.scopes).map(describeTool) });
    case "tools/call": {
      const r = await callTool(msg.params, ctx);
      if ("rpcError" in r && r.rpcError) return fail(id, r.rpcError.code, r.rpcError.message);
      return ok(id, (r as any).result);
    }
    case "resources/list":
      return ok(id, { resources: [] });
    case "resources/templates/list":
      return ok(id, { resourceTemplates: [] });
    case "prompts/list":
      return ok(id, { prompts: [] });
    default:
      if (isNotification || msg.method.startsWith("notifications/")) return null;
      return fail(id, -32601, `Method not found: ${msg.method}`);
  }
}

export const TOOL_NAMES = ALL_TOOLS.map((t) => ({ name: t.name, write: t.write }));
