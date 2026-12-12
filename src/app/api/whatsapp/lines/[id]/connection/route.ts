import { NextRequest } from "next/server";
import { requireFullAccess } from "@/lib/auth";
import { logActivity } from "@/lib/audit/log";
import { createNotification } from "@/lib/notifications/create";
import { requireLineAccess } from "@/lib/whatsapp/auth";
import { getConnectionState, connectInstance, logoutInstance, restartInstance, EVO_UNAUTHORIZED } from "@/lib/whatsapp/evolution";
import {
  apiSuccess,
  apiError,
  apiUnauthorized,
  apiForbidden,
  apiServerError,
} from "@/lib/api/response";

interface Params {
  params: Promise<{ id: string }>;
}

/**
 * Live connection status of a line's Evolution instance, plus (with ?connect=1) the
 * QR / pairing code to reconnect — so the user never has to open the Evolution panel.
 * Uses the line's own provider_token (falls back to env key inside evolution.ts).
 *
 * Acesso: admin/gerente, ou colaborador com acesso liberado à linha (whatsapp_line_users).
 */
export async function GET(request: NextRequest, { params }: Params) {
  try {
    const user = await requireFullAccess();
    const { id } = await params;
    const line = await requireLineAccess(user, id);

    if (line.provider !== "evolution" || !line.provider_instance) {
      return apiError("Linha sem instância Evolution configurada", 400);
    }

    const key = line.provider_token || undefined;
    const wantConnect = new URL(request.url).searchParams.get("connect") === "1";

    try {
      const state = await getConnectionState(line.provider_instance, key);
      // Already connected, or caller only wants the status → return it.
      if (state === "open" || !wantConnect) {
        return apiSuccess({ authorized: true, connected: state === "open", state });
      }
      // Disconnected and the user asked to (re)connect → fetch a fresh QR / pairing code.
      const conn = await connectInstance(line.provider_instance, key, line.phone);
      return apiSuccess({
        authorized: true,
        connected: conn.state === "open",
        state: conn.state,
        qr: conn.qrBase64 ?? null,
        pairingCode: conn.pairingCode ?? null,
      });
    } catch (e) {
      if (e instanceof Error && e.message === EVO_UNAUTHORIZED) {
        // The key doesn't authorize this instance — the UI prompts for the token.
        return apiSuccess({ authorized: false, connected: false, state: "unauthorized" });
      }
      throw e;
    }
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && (error.message === "Forbidden" || error.message === "LineNotFound")) return apiForbidden();
    return apiServerError(error);
  }
}

/**
 * Ações na conexão: { action: "restart" } refaz a conexão sem desconectar o número
 * (destrava mensagens presas); { action: "logout" } desconecta o número (depois, QR novo).
 */
export async function POST(request: NextRequest, { params }: Params) {
  try {
    const user = await requireFullAccess();
    const { id } = await params;
    const line = await requireLineAccess(user, id);
    if (line.provider !== "evolution" || !line.provider_instance) {
      return apiError("Linha sem instância Evolution configurada", 400);
    }
    const body = (await request.json().catch(() => ({}))) as { action?: string };
    const action = body.action;
    if (action !== "restart" && action !== "logout") return apiError("Ação inválida (restart | logout)", 400);

    const key = line.provider_token || undefined;
    try {
      if (action === "restart") await restartInstance(line.provider_instance, key);
      else await logoutInstance(line.provider_instance, key);
    } catch (e) {
      if (e instanceof Error && e.message === EVO_UNAUTHORIZED) return apiError("A chave não autoriza esta instância", 403);
      throw e;
    }

    const u = user as { full_name?: string | null; email?: string | null };
    const who = u.full_name || u.email || "Alguém";
    await logActivity({
      user,
      action: action === "restart" ? "whatsapp.line.restart" : "whatsapp.line.logout",
      entityType: "whatsapp_line",
      entityId: line.id,
      details: { instance: line.provider_instance },
    }).catch(() => null);
    if (action === "logout") {
      await createNotification({
        companyId: line.company_id,
        type: "whatsapp.message",
        title: `WhatsApp ${line.label} desconectado`,
        body: `${who} desconectou o número pelo PMS. Para voltar, escaneie o QR em Conversas → Conexão.`,
        link: "/conversations",
      });
    }
    return apiSuccess({ ok: true, action });
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && (error.message === "Forbidden" || error.message === "LineNotFound")) return apiForbidden();
    return apiServerError(error);
  }
}
