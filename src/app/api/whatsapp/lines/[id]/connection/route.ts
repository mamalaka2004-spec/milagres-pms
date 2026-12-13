import { NextRequest } from "next/server";
import { requireFullAccess } from "@/lib/auth";
import { logActivity } from "@/lib/audit/log";
import { createNotification } from "@/lib/notifications/create";
import { requireLineAccess } from "@/lib/whatsapp/auth";
import { getConnectionState, connectInstance, logoutInstance, restartInstance, EVO_UNAUTHORIZED } from "@/lib/whatsapp/evolution";
import {
  uazConnect, uazDisconnect, uazGetWebhook, uazSetProfileImage, uazSetProfileName, uazSetWebhook, uazStatus, uazTokenFor,
} from "@/lib/whatsapp/uazapi";
import { storeChatMedia } from "@/lib/whatsapp/media";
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

/** Endereço público do webhook da uazapi neste PMS. */
function uazapiWebhookUrl(request: NextRequest): string {
  const env = process.env.NEXT_PUBLIC_APP_URL;
  const origin = env && env.startsWith("https://") ? env : request.nextUrl.origin;
  return `${origin.replace(/\/+$/, "")}/api/webhooks/uazapi`;
}

/** Situação do recebimento: o webhook da instância aponta para este PMS? */
async function uazapiWebhookInfo(request: NextRequest, token: string | null) {
  try {
    const wh = await uazGetWebhook(token);
    const target = uazapiWebhookUrl(request);
    return { active: wh.enabled && wh.url === target, current: wh.url, target };
  } catch {
    return { active: false, current: null, target: uazapiWebhookUrl(request), error: true };
  }
}

/**
 * Live connection status of a line's Evolution or uazapi instance, plus (with ?connect=1) the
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

    const wantConnect = new URL(request.url).searchParams.get("connect") === "1";

    if (line.provider === "uazapi") {
      const uazToken = uazTokenFor(line);
      if (!uazToken) return apiSuccess({ authorized: false, connected: false, state: "unauthorized", provider: "uazapi" });
      try {
        const st = await uazStatus(uazToken);
        if (st.state === "open" || !wantConnect) {
          const webhook = st.state === "open" ? await uazapiWebhookInfo(request, uazToken) : undefined;
          const profile = st.state === "open" ? { name: st.profileName ?? null, picUrl: st.profilePicUrl ?? null } : undefined;
          return apiSuccess({ authorized: true, connected: st.state === "open", state: st.state, provider: "uazapi", webhook, profile });
        }
        const conn = await uazConnect(uazToken, line.phone);
        return apiSuccess({
          authorized: true,
          connected: conn.state === "open",
          state: conn.state === "unknown" ? "connecting" : conn.state,
          provider: "uazapi",
          qr: conn.qrBase64 ?? null,
          pairingCode: conn.pairingCode ?? null,
        });
      } catch (e) {
        if (e instanceof Error && e.message === EVO_UNAUTHORIZED) {
          return apiSuccess({ authorized: false, connected: false, state: "unauthorized", provider: "uazapi" });
        }
        throw e;
      }
    }

    if (line.provider !== "evolution" || !line.provider_instance) {
      return apiError("Linha sem instância Evolution configurada", 400);
    }

    const key = line.provider_token || undefined;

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
    const body = (await request.json().catch(() => ({}))) as {
      action?: string;
      force?: boolean;
      name?: string;
      /** data URL (image/jpeg|png;base64) da foto nova, ou "remove". */
      image?: string;
    };
    const action = body.action;
    const isUaz = line.provider === "uazapi";
    const uazToken = isUaz ? uazTokenFor(line) : null;
    if (!isUaz && (line.provider !== "evolution" || !line.provider_instance)) {
      return apiError("Linha sem instância Evolution configurada", 400);
    }

    // uazapi: liga o recebimento (webhook da instância → PMS). Se já houver outro
    // endereço configurado (ex.: n8n), só troca com force=true, depois de confirmar na tela.
    if (action === "webhook") {
      if (!isUaz) return apiError("Disponível só para linhas da uazapi", 400);
      try {
        const info = await uazapiWebhookInfo(request, uazToken);
        if (info.current && info.current !== info.target && !body.force) {
          return apiSuccess({ ok: false, conflict: true, current: info.current, target: info.target });
        }
        const wh = await uazSetWebhook(uazToken, info.target);
        await logActivity({
          user,
          action: "whatsapp.line.webhook",
          entityType: "whatsapp_line",
          entityId: line.id,
          details: { instance: line.provider_instance, url: info.target, previous: info.current },
        }).catch(() => null);
        return apiSuccess({ ok: true, action, webhook: { active: wh.url === info.target && wh.enabled, current: wh.url, target: info.target } });
      } catch (e) {
        if (e instanceof Error && e.message === EVO_UNAUTHORIZED) return apiError("O token não autoriza esta instância", 403);
        throw e;
      }
    }

    // uazapi: nome e/ou foto do perfil do WhatsApp. A foto é gravada no nosso storage
    // e a uazapi recebe o link público.
    if (action === "profile") {
      if (!isUaz) return apiError("Disponível só para linhas da uazapi", 400);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (body.name !== undefined && (name.length < 1 || name.length > 25)) {
        return apiError("O nome do perfil precisa ter de 1 a 25 caracteres", 400);
      }
      let imageArg: string | null = null;
      if (body.image === "remove") imageArg = "remove";
      else if (typeof body.image === "string") {
        const m = /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(body.image);
        if (!m) return apiError("Envie a foto em JPG ou PNG", 400);
        const bytes = Buffer.from(m[2], "base64");
        if (bytes.length > 5 * 1024 * 1024) return apiError("A foto passa de 5 MB", 400);
        const ext = m[1] === "image/png" ? "png" : "jpg";
        const stored = await storeChatMedia(`profile/${line.id}/${Date.now()}.${ext}`, bytes, { contentType: m[1] });
        if ("error" in stored) return apiError(`Não consegui guardar a foto: ${stored.error}`, 500);
        imageArg = stored.url;
      }
      if (!name && !imageArg) return apiError("Nada para alterar", 400);
      try {
        if (name) await uazSetProfileName(uazToken, name);
        if (imageArg) await uazSetProfileImage(uazToken, imageArg);
      } catch (e) {
        if (e instanceof Error && e.message === EVO_UNAUTHORIZED) return apiError("O token não autoriza esta instância", 403);
        throw e;
      }
      await logActivity({
        user,
        action: "whatsapp.line.profile",
        entityType: "whatsapp_line",
        entityId: line.id,
        details: { instance: line.provider_instance, name: name || undefined, image: imageArg ? (imageArg === "remove" ? "removida" : "trocada") : undefined },
      }).catch(() => null);
      // A uazapi leva alguns segundos para refletir a foto nova no status.
      await new Promise((r) => setTimeout(r, 2000));
      const st = await uazStatus(uazToken).catch(() => null);
      return apiSuccess({ ok: true, action, profile: { name: st?.profileName ?? (name || null), picUrl: st?.profilePicUrl ?? null } });
    }

    if (action !== "restart" && action !== "logout") return apiError("Ação inválida (restart | logout | webhook | profile)", 400);
    if (isUaz && action === "restart") return apiError("Reiniciar não está disponível na uazapi", 400);

    const key = line.provider_token || undefined;
    try {
      if (isUaz) await uazDisconnect(uazToken);
      else if (action === "restart") await restartInstance(line.provider_instance!, key);
      else await logoutInstance(line.provider_instance!, key);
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
