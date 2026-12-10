"use client";

import { useState } from "react";
import { Check, Copy, Unplug } from "lucide-react";

interface Connection {
  grant_id: string;
  client_name: string;
  scopes: string[];
  connected_at: string;
  last_used_at: string | null;
}

function fmt(iso: string | null) {
  if (!iso) return "—";
  return new Date(iso).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short", timeZone: "America/Sao_Paulo" });
}

export function McpConnectionsShell({ mcpUrl, initial }: { mcpUrl: string; initial: Connection[] }) {
  const [items, setItems] = useState(initial);
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");

  async function copy() {
    try {
      await navigator.clipboard.writeText(mcpUrl);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  async function revoke(id: string) {
    setBusy(id);
    setError("");
    const res = await fetch(`/api/mcp/connections?grant_id=${id}`, { method: "DELETE" });
    setBusy(null);
    if (res.ok) setItems((xs) => xs.filter((x) => x.grant_id !== id));
    else setError("Não foi possível desconectar. Tente de novo.");
  }

  return (
    <div className="space-y-4">
      <section className="bg-white rounded-xl border border-gray-200 p-5 space-y-3">
        <h2 className="text-sm font-semibold text-gray-900">Endereço do conector</h2>
        <p className="text-xs text-gray-500">
          No Claude: Configurações › Conectores › Adicionar conector personalizado. No ChatGPT: Configurações › Apps e
          conectores (modo desenvolvedor) › Criar. Cole o endereço abaixo e entre com o seu usuário do PMS.
        </p>
        <div className="flex gap-2">
          <code className="flex-1 truncate rounded-lg bg-gray-50 border border-gray-200 px-3 py-2 text-xs text-gray-800">{mcpUrl}</code>
          <button
            type="button"
            onClick={copy}
            className="inline-flex items-center gap-1 rounded-lg border border-gray-200 px-3 py-2 text-xs font-medium text-gray-700 hover:bg-gray-50"
          >
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copied ? "Copiado" : "Copiar"}
          </button>
        </div>
      </section>

      <section className="bg-white rounded-xl border border-gray-200 p-5">
        <h2 className="text-sm font-semibold text-gray-900 mb-3">Aplicativos conectados à sua conta</h2>
        {error && <p className="text-xs text-red-600 mb-2">{error}</p>}
        {items.length === 0 ? (
          <p className="text-xs text-gray-500">Nenhum aplicativo conectado.</p>
        ) : (
          <ul className="divide-y divide-gray-100">
            {items.map((c) => (
              <li key={c.grant_id} className="py-3 flex items-center gap-3">
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-900 truncate">{c.client_name}</p>
                  <p className="text-xs text-gray-500">
                    {c.scopes.includes("pms.write") ? "Consulta e ações" : "Só consulta"} · conectado em {fmt(c.connected_at)} · último uso {fmt(c.last_used_at)}
                  </p>
                </div>
                <button
                  type="button"
                  disabled={busy === c.grant_id}
                  onClick={() => revoke(c.grant_id)}
                  className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-3 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-50"
                >
                  <Unplug size={14} aria-hidden="true" /> Desconectar
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
