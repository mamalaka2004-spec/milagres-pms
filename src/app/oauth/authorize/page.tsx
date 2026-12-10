import { redirect } from "next/navigation";
import type { Metadata } from "next";
import { getAuthUser } from "@/lib/auth";
import { BrandLeaf } from "@/components/brand/logo";
import {
  clientLabel,
  MCP_ALLOWED_ROLES,
  redirectWithParams,
  SCOPE_WRITE,
  validateAuthorizeRequest,
} from "@/lib/mcp/oauth";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Conectar aplicativo · Milagres PMS", robots: { index: false } };

type SP = Promise<Record<string, string | string[] | undefined>>;

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="min-h-screen flex items-center justify-center bg-gray-50 p-6">
      <div className="w-full max-w-md">
        <div className="text-center mb-6">
          <div className="w-12 h-12 rounded-full bg-brand-500 flex items-center justify-center mx-auto">
            <BrandLeaf className="w-7 h-auto text-[#F4EDDA]" />
          </div>
        </div>
        <div className="bg-white rounded-2xl border border-gray-200 p-8 shadow-sm">{children}</div>
      </div>
    </main>
  );
}

export default async function AuthorizePage({ searchParams }: { searchParams: SP }) {
  const raw = await searchParams;
  const p: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) if (typeof v === "string") p[k] = v;

  const v = await validateAuthorizeRequest(p);
  if (!v.ok) {
    if (v.redirectable) {
      redirect(redirectWithParams(v.redirect_uri, { error: v.error, error_description: v.description, state: v.state }));
    }
    return (
      <Shell>
        <h1 className="font-heading text-2xl text-gray-900 mb-2">Não foi possível conectar</h1>
        <p className="font-body text-sm text-gray-500">{v.description}</p>
      </Shell>
    );
  }

  const user = await getAuthUser();
  if (!user) {
    const back = `/oauth/authorize?${new URLSearchParams(p).toString()}`;
    redirect(`/login?redirectTo=${encodeURIComponent(back)}`);
  }

  if (!(MCP_ALLOWED_ROLES as readonly string[]).includes(user.role) || user.is_active === false) {
    return (
      <Shell>
        <h1 className="font-heading text-2xl text-gray-900 mb-2">Acesso não disponível</h1>
        <p className="font-body text-sm text-gray-500">
          Seu perfil no PMS não pode conectar assistentes de IA. Fale com um administrador.
        </p>
      </Shell>
    );
  }

  const { req } = v;
  const label = clientLabel(req.client, req.redirect_uri);
  const canWrite = req.scopes.includes(SCOPE_WRITE) && user.role !== "camareira";

  return (
    <Shell>
      <h1 className="font-heading text-2xl text-gray-900 mb-1">Conectar {label.name}</h1>
      <p className="font-body text-sm text-gray-500 mb-6">
        <span className="font-medium text-gray-700">{label.name}</span> ({label.host}) quer acessar o Milagres PMS
        como <span className="font-medium text-gray-700">{user.full_name || user.email}</span>.
      </p>

      <form method="post" action="/api/oauth/authorize" className="space-y-5">
        {Object.entries(p).map(([k, val]) => (
          <input key={k} type="hidden" name={k} value={val} />
        ))}

        <fieldset className="space-y-3">
          <legend className="font-body text-xs font-medium text-gray-500 uppercase tracking-wider mb-2">Permissões</legend>
          <label className="flex gap-3 items-start rounded-lg border border-gray-200 p-3 cursor-pointer has-[:checked]:border-brand-400 has-[:checked]:bg-brand-50/40">
            <input type="radio" name="access" value="read" defaultChecked={!canWrite} className="mt-1" />
            <span className="font-body text-sm text-gray-700">
              <span className="block font-medium text-gray-900">Só consultar</span>
              Disponibilidade, reservas, hóspedes, ocupação e receita, conversas da Mila, tarefas e base de conhecimento.
            </span>
          </label>
          {canWrite && (
            <label className="flex gap-3 items-start rounded-lg border border-gray-200 p-3 cursor-pointer has-[:checked]:border-brand-400 has-[:checked]:bg-brand-50/40">
              <input type="radio" name="access" value="write" defaultChecked className="mt-1" />
              <span className="font-body text-sm text-gray-700">
                <span className="block font-medium text-gray-900">Consultar e fazer ações</span>
                Também criar reservas, mudar status, bloquear datas, criar tarefas, pausar a IA, montar reengajamento e
                gerar cobrança. Cada ação mostra uma prévia e só é feita depois da sua confirmação, respeitando o seu
                perfil no PMS.
              </span>
            </label>
          )}
        </fieldset>

        <p className="font-body text-xs text-gray-400">
          Senhas, Wi-Fi e códigos de acesso dos imóveis nunca são enviados. Você pode desconectar quando quiser em
          Configurações › Conexões de IA.
        </p>

        <div className="flex gap-3">
          <button
            type="submit"
            name="decision"
            value="deny"
            className="flex-1 py-3 rounded-lg border border-gray-200 bg-white text-gray-700 font-body font-semibold text-sm hover:bg-gray-50"
          >
            Cancelar
          </button>
          <button
            type="submit"
            name="decision"
            value="allow"
            className="flex-1 py-3 rounded-lg bg-brand-500 hover:bg-brand-600 text-white font-body font-semibold text-sm"
          >
            Permitir
          </button>
        </div>
      </form>
    </Shell>
  );
}
