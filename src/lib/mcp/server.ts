/* eslint-disable @typescript-eslint/no-explicit-any */
import { ZodError } from "zod";
import { logActivity } from "@/lib/audit/log";
import { toJsonSchema } from "./json-schema";
import { SCOPE_WRITE } from "./oauth";
import { READ_TOOLS } from "./tools/read";
import { WRITE_TOOLS } from "./tools/write";
import { AIRBNB_TOOLS } from "./tools/airbnb";
import { ToolError, type McpTool, type ToolContext } from "./tools/types";
import { encodeArgs, PAINEL_URI, painelContents, painelResource } from "./ui";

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
- Senhas, Wi-Fi e códigos de acesso não estão disponíveis por este conector.
- Quando o app mostra o painel visual (cartões/listas da Milagres), não repita a lista inteira em texto: comente só o essencial (destaques, alertas, próximo passo).
- Toda consulta traz um link "Ver ao vivo no PMS"; ofereça esse link quando a pessoa quiser acompanhar ou abrir em tela cheia.`;

const ALL_TOOLS = [...READ_TOOLS, ...WRITE_TOOLS, ...AIRBNB_TOOLS] as unknown as McpTool[];

function visibleTools(scopes: string[]): McpTool[] {
  const canWrite = scopes.includes(SCOPE_WRITE);
  return ALL_TOOLS.filter((t) => !t.write || canWrite);
}

function describeTool(t: McpTool) {
  return {
    // Painel visual (MCP Apps): Claude e ChatGPT desenham o resultado em cartões.
    _meta: { ui: { resourceUri: PAINEL_URI }, "ui/resourceUri": PAINEL_URI },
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

function toolResult(payload: unknown, isError = false, extra: Record<string, unknown> = {}) {
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 1);
  let structured: Record<string, unknown> | undefined;
  if (!isError && payload && typeof payload === "object") {
    structured = Array.isArray(payload) ? { itens: payload } : { ...(payload as Record<string, unknown>) };
    Object.assign(structured, extra);
  }
  const previewUrl = typeof extra._preview_url === "string" ? extra._preview_url : null;
  return {
    content: [{ type: "text", text: previewUrl ? `${text}\n\nVer ao vivo no PMS: ${previewUrl}` : text }],
    ...(structured ? { structuredContent: structured } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

/** Link do "ao vivo": a mesma visão aberta no PMS (login normal), atualizando sozinha. */
export function previewUrl(origin: string, tool: string, args: unknown): string {
  return `${origin}/ia/preview?t=${encodeURIComponent(tool)}&a=${encodeArgs(args)}`;
}

/** Executa uma ferramenta de consulta fora do MCP (página "ao vivo"). */
export async function runReadTool(name: string, args: unknown, ctx: ToolContext): Promise<unknown> {
  // Ferramentas que gastam créditos externos (Gecko) não entram no "ao vivo", que atualiza a cada minuto.
  const tool = ALL_TOOLS.find((t) => t.name === name && !t.write && !t.openWorld);
  if (!tool) throw new ToolError("Visão não disponível.");
  const parsed = tool.input.safeParse(args ?? {});
  if (!parsed.success) throw new ToolError("Parâmetros inválidos.");
  const out = await tool.handler(parsed.data, ctx);
  return Array.isArray(out) ? { itens: out } : out;
}

export function isReadTool(name: string): boolean {
  return ALL_TOOLS.some((t) => t.name === name && !t.write && !t.openWorld);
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
    const extra: Record<string, unknown> = { _tool: tool.name };
    if (!tool.write && !tool.openWorld) extra._preview_url = previewUrl(ctx.origin, tool.name, parsed.data);
    else extra._args = parsed.data;
    return { result: toolResult(out, false, extra) };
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
        capabilities: {
          tools: { listChanged: false },
          resources: { listChanged: false },
          extensions: { "io.modelcontextprotocol/ui": {} },
        },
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
      return ok(id, { resources: [painelResource()] });
    case "resources/read": {
      const uri = msg.params?.uri;
      if (uri !== PAINEL_URI) return fail(id, -32002, `Resource not found: ${uri}`);
      return ok(id, { contents: [painelContents()] });
    }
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
