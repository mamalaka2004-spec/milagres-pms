import type { z } from "zod";
import type { Database } from "@/types/database";

type User = Database["public"]["Tables"]["users"]["Row"];

export interface ToolContext {
  user: User;
  companyId: string;
  scopes: string[];
  clientName: string | null;
  /** Origem pública do PMS, para montar o link do "ao vivo". */
  origin: string;
}

export interface McpTool<S extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  title: string;
  description: string;
  input: S;
  /** Ferramenta que altera dados: exige o escopo pms.write e confirmação explícita. */
  write: boolean;
  /** Dica para o cliente: a ação apaga/cancela algo (pede atenção extra). */
  destructive?: boolean;
  /** Repetir a chamada com os mesmos argumentos não muda nada além da primeira vez. */
  idempotent?: boolean;
  /** Fala com sistemas externos (Asaas, WhatsApp). */
  openWorld?: boolean;
  handler: (args: z.infer<S>, ctx: ToolContext) => Promise<unknown>;
}

export function defineTool<S extends z.ZodTypeAny>(tool: McpTool<S>): McpTool<S> {
  return tool;
}

/** Erro "esperado" (dado não encontrado, regra de negócio): volta para o modelo como isError. */
export class ToolError extends Error {}
