import { NextResponse } from "next/server";
import { getAuthUser } from "@/lib/auth";
import { MCP_ALLOWED_ROLES, publicOrigin } from "@/lib/mcp/oauth";
import { isReadTool } from "@/lib/mcp/server";
import { previewHtml } from "@/lib/mcp/ui";

export const dynamic = "force-dynamic";

/**
 * "Ao vivo": abre no navegador a mesma visão que o conector mostrou na conversa
 * (disponibilidade, calendário, reservas…), com o login normal do PMS e
 * atualização automática a cada minuto.
 */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const tool = url.searchParams.get("t") || "";
  const args = url.searchParams.get("a") || "";
  const origin = publicOrigin(req);

  const user = await getAuthUser();
  if (!user) {
    const back = `/ia/preview?${url.searchParams.toString()}`;
    return NextResponse.redirect(`${origin}/login?redirectTo=${encodeURIComponent(back)}`, 303);
  }
  if (!(MCP_ALLOWED_ROLES as readonly string[]).includes(user.role)) {
    return new NextResponse("Seu perfil no PMS não tem acesso a esta visão.", { status: 403 });
  }
  if (!isReadTool(tool)) return new NextResponse("Visão não encontrada.", { status: 404 });

  const dataUrl = `/api/mcp/preview?t=${encodeURIComponent(tool)}&a=${encodeURIComponent(args)}`;
  return new NextResponse(previewHtml({ tool, dataUrl, refreshSeconds: 60 }), {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
      "Content-Security-Policy":
        "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}
