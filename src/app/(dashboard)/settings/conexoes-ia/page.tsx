import Link from "next/link";
import { headers } from "next/headers";
import { ChevronLeft, PlugZap } from "lucide-react";
import { requirePageAuth } from "@/lib/auth";
import { listConnections } from "@/lib/mcp/oauth";
import { McpConnectionsShell } from "@/components/settings/mcp-connections-shell";

export const dynamic = "force-dynamic";

export default async function ConexoesIaPage() {
  const user = await requirePageAuth();
  const h = await headers();
  const host = h.get("x-forwarded-host") || h.get("host") || "";
  const proto = h.get("x-forwarded-proto") || "https";
  const origin = (process.env.MCP_PUBLIC_URL || process.env.NEXT_PUBLIC_APP_URL || `${proto}://${host}`).replace(/\/+$/, "");
  const connections = await listConnections(user.id);

  return (
    <div className="space-y-4 lg:space-y-6">
      <Link
        href="/settings"
        className="text-xs text-gray-500 hover:text-gray-800 inline-flex items-center gap-1 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40 rounded"
      >
        <ChevronLeft size={12} aria-hidden="true" /> Ajustes
      </Link>
      <div className="flex items-center gap-3">
        <div className="w-9 h-9 rounded-full bg-brand-500 flex items-center justify-center">
          <PlugZap size={16} className="text-white" aria-hidden="true" />
        </div>
        <div>
          <h1 className="text-xl lg:text-2xl font-bold text-gray-900">Conexões de IA</h1>
          <p className="text-xs text-gray-500">Use o PMS dentro do Claude, do ChatGPT e de outros assistentes</p>
        </div>
      </div>
      <McpConnectionsShell mcpUrl={`${origin}/api/mcp`} initial={connections} />
    </div>
  );
}
