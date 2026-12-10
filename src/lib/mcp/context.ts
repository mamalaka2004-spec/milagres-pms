import { AsyncLocalStorage } from "node:async_hooks";
import type { Database } from "@/types/database";

type User = Database["public"]["Tables"]["users"]["Row"];

export interface McpAuth {
  user: User;
  clientId: string;
  clientName: string | null;
  scopes: string[];
}

/**
 * Contexto de autenticação do conector MCP.
 *
 * As rotas do PMS autenticam pelo cookie da sessão (getAuthUser). Quando uma
 * ferramenta MCP reaproveita uma rota existente, ela roda dentro deste contexto:
 * getAuthUser devolve o usuário dono do token OAuth em vez de ler cookies. Assim
 * toda a regra de negócio, validação, auditoria e notificação das rotas continua
 * valendo, sem duplicar código. O contexto só é aberto pelo /api/mcp depois de
 * validar o token Bearer.
 */
const storage = new AsyncLocalStorage<McpAuth>();

export function runWithMcpAuth<T>(auth: McpAuth, fn: () => Promise<T>): Promise<T> {
  return storage.run(auth, fn);
}

export function getMcpAuth(): McpAuth | undefined {
  return storage.getStore();
}
