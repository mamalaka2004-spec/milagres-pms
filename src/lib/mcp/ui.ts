import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * Painel visual do conector (MCP Apps): um único HTML que desenha o resultado
 * de cada ferramenta em cartões/listas na paleta da Milagres. O mesmo HTML é
 * usado no "ao vivo" (/ia/preview), que busca os dados direto no PMS.
 */

export const PAINEL_URI = "ui://milagres/painel.html";
export const MCP_APP_MIME = "text/html;profile=mcp-app";
export const MCP_APPS_EXTENSION = "io.modelcontextprotocol/ui";

let cached: string | null = null;

export function painelHtml(): string {
  if (cached && process.env.NODE_ENV === "production") return cached;
  cached = readFileSync(path.join(process.cwd(), "src/lib/mcp/ui/painel.html"), "utf8");
  return cached;
}

/** Domínios externos que o painel carrega: fontes do Google e fotos do Supabase Storage. */
export function painelCsp() {
  const domains = ["https://fonts.googleapis.com", "https://fonts.gstatic.com"];
  const sb = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (sb) {
    try {
      domains.push(new URL(sb).origin);
    } catch {
      // ignora URL inválida
    }
  }
  return { resourceDomains: domains, connectDomains: [] as string[] };
}

export function painelResource() {
  return {
    uri: PAINEL_URI,
    name: "painel-milagres",
    title: "Painel Milagres",
    description: "Cartões e listas na identidade da Milagres Hospedagens para os resultados do PMS.",
    mimeType: MCP_APP_MIME,
    _meta: { ui: { csp: painelCsp(), prefersBorder: false } },
  };
}

export function painelContents() {
  return {
    uri: PAINEL_URI,
    mimeType: MCP_APP_MIME,
    text: painelHtml(),
    _meta: { ui: { csp: painelCsp(), prefersBorder: false } },
  };
}

/** HTML do "ao vivo": o mesmo painel, com a configuração para buscar os dados no PMS. */
export function previewHtml(boot: { tool: string; dataUrl: string; refreshSeconds: number }): string {
  const json = JSON.stringify(boot).replace(/</g, "\\u003c").replace(/[\u2028\u2029]/g, "");
  return painelHtml().replace("/*__BOOT__*/", () => `window.__MILAGRES_PREVIEW__ = ${json};`);
}

export function encodeArgs(args: unknown): string {
  return Buffer.from(JSON.stringify(args ?? {}), "utf8").toString("base64url");
}

export function decodeArgs(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
