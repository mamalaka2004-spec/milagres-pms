/**
 * Cliente da uazapi (uazapiGO v2). Docs: https://docs.uazapi.com
 *
 * Cada instância tem o próprio token (header `token`), guardado em
 * `whatsapp_lines.provider_token`. O endereço do servidor vem de UAZAPI_API_URL
 * (padrão: https://manager.uazapi.com, o servidor da Manager Fashion).
 *
 * Estados da instância na uazapi: disconnected | connecting | connected | hibernated.
 * Para o PMS, convertemos para os mesmos estados da Evolution: open | connecting | close.
 */
import { normalizePhone } from "./evolution";

/** Lançado quando a uazapi recusa o token (HTTP 401). Mesmo texto da Evolution, para a UI pedir o token. */
export const UAZ_UNAUTHORIZED = "EvoUnauthorized";

/**
 * Token da instância de uma linha uazapi: o salvo no PMS (provider_token) ou, se não
 * houver, a variável da Vercel pela finalidade (UAZAPI_TOKEN_VENDAS / UAZAPI_TOKEN_RESERVAS).
 */
export function uazTokenFor(line: { provider_token?: string | null; purpose?: string | null }): string | null {
  if (line.provider_token) return line.provider_token;
  const key = line.purpose === "sales" ? "UAZAPI_TOKEN_VENDAS" : line.purpose === "booking" ? "UAZAPI_TOKEN_RESERVAS" : null;
  return (key && process.env[key]) || null;
}

export function uazapiBaseUrl(): string {
  return (process.env.UAZAPI_API_URL || "https://manager.uazapi.com").replace(/\/+$/, "");
}

async function uaz<T = Record<string, unknown>>(
  token: string | null | undefined,
  path: string,
  init: { method?: string; body?: unknown; timeoutMs?: number } = {},
): Promise<T> {
  if (!token) throw new Error(UAZ_UNAUTHORIZED);
  const res = await fetch(`${uazapiBaseUrl()}${path}`, {
    method: init.method || (init.body ? "POST" : "GET"),
    headers: { "Content-Type": "application/json", Accept: "application/json", token },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(init.timeoutMs ?? 25_000),
  });
  if (res.status === 401) throw new Error(UAZ_UNAUTHORIZED);
  const raw = (await res.json().catch(() => ({}))) as T;
  if (!res.ok) throw new Error(`uazapi ${path} HTTP ${res.status}: ${JSON.stringify(raw).slice(0, 300)}`);
  return raw;
}

/** Destinatário: dígitos do telefone, ou o JID "<lid>@lid" quando o contato só tem LID. */
export function toUazapiRecipient(phone: string): string {
  const digits = normalizePhone(phone);
  if (/@lid$/i.test(phone.trim()) || digits.length >= 14) return `${digits}@lid`;
  return digits;
}

/** Id da mensagem na uazapi (o mesmo `messageid` que volta no webhook). */
function messageIdOf(raw: unknown): string | undefined {
  const r = raw as Record<string, any> | null; // eslint-disable-line @typescript-eslint/no-explicit-any
  const id = r?.messageid || r?.message?.messageid || r?.key?.id || r?.id;
  if (!id || typeof id !== "string") return undefined;
  // "id" às vezes vem como "<dono>:<messageid>".
  return id.includes(":") ? id.split(":").pop() : id;
}

export async function uazSendText(token: string | null | undefined, toPhone: string, text: string) {
  const raw = await uaz(token, "/send/text", {
    body: { number: toUazapiRecipient(toPhone), text, linkPreview: /https?:\/\//i.test(text) },
  });
  return { external_id: messageIdOf(raw), raw };
}

export async function uazSendMedia(
  token: string | null | undefined,
  toPhone: string,
  url: string,
  mimeType: string,
  caption?: string,
  fileName?: string,
) {
  const type = mimeType.startsWith("image/")
    ? "image"
    : mimeType.startsWith("video/")
    ? "video"
    : mimeType.startsWith("audio/")
    ? "audio"
    : "document";
  const body: Record<string, unknown> = { number: toUazapiRecipient(toPhone), type, file: url };
  if (caption) body.text = caption;
  if (type === "document") body.docName = fileName || "arquivo";
  const raw = await uaz(token, "/send/media", { body, timeoutMs: 60_000 });
  return { external_id: messageIdOf(raw), raw };
}

/* ─────────────────────── Conexão ─────────────────────── */

export interface UazConnection {
  state: "open" | "connecting" | "close" | "unknown";
  qrBase64?: string;
  pairingCode?: string;
  /** Nome e foto do perfil do WhatsApp (quando a uazapi informa). */
  profileName?: string;
  profilePicUrl?: string;
  raw?: unknown;
}

function toState(s: unknown, connected?: unknown): UazConnection["state"] {
  if (connected === true) return "open";
  const v = String(s || "").toLowerCase();
  if (v === "connected" || v === "open") return "open";
  if (v === "connecting") return "connecting";
  if (v === "disconnected" || v === "hibernated" || v === "close") return "close";
  return "unknown";
}

function parseConnection(raw: any): UazConnection { // eslint-disable-line @typescript-eslint/no-explicit-any
  const inst = raw?.instance ?? {};
  const st = raw?.status ?? {};
  const connected = st?.connected === true && st?.loggedIn !== false ? true : raw?.connected === true && raw?.loggedIn !== false;
  const state = toState(inst?.status ?? raw?.state, connected || undefined);
  const qr: string | undefined = inst?.qrcode || raw?.qrcode || undefined;
  const pair: string | undefined = inst?.paircode || raw?.paircode || undefined;
  return {
    state,
    qrBase64: qr ? (qr.startsWith("data:") ? qr : `data:image/png;base64,${qr}`) : undefined,
    pairingCode: pair || undefined,
    profileName: inst?.profileName || raw?.profileName || undefined,
    profilePicUrl: inst?.profilePicUrl || raw?.profilePicUrl || undefined,
    raw,
  };
}

export async function uazStatus(token: string | null | undefined): Promise<UazConnection> {
  return parseConnection(await uaz(token, "/instance/status"));
}

/** Pede o QR (e, com o telefone, o código de pareamento de 8 caracteres). */
export async function uazConnect(token: string | null | undefined, phone?: string | null): Promise<UazConnection> {
  const body = phone ? { phone: normalizePhone(phone) } : {};
  const conn = parseConnection(await uaz(token, "/instance/connect", { body }));
  if (conn.qrBase64 || conn.pairingCode || conn.state === "open") return conn;
  // Algumas versões só devolvem o QR no status logo depois do connect.
  await new Promise((r) => setTimeout(r, 1500));
  return uazStatus(token);
}

export async function uazDisconnect(token: string | null | undefined): Promise<void> {
  await uaz(token, "/instance/disconnect", { method: "POST", body: {} });
}

/* ─────────────────────── Webhook da instância ─────────────────────── */

export interface UazWebhook {
  url: string | null;
  enabled: boolean;
  events: string[];
  raw?: unknown;
}

export async function uazGetWebhook(token: string | null | undefined): Promise<UazWebhook> {
  const raw = await uaz<unknown>(token, "/webhook");
  // Pode vir como objeto ou como lista de webhooks.
  const first = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | undefined;
  return {
    url: (first?.url as string) || null,
    enabled: first?.enabled !== false && !!first?.url,
    events: Array.isArray(first?.events) ? (first?.events as string[]) : [],
    raw,
  };
}

/** Aponta o webhook desta instância para o PMS (só esta instância; nada de Webhook Global). */
export async function uazSetWebhook(token: string | null | undefined, url: string): Promise<UazWebhook> {
  await uaz(token, "/webhook", {
    body: {
      enabled: true,
      url,
      events: ["messages", "messages_update", "connection"],
      excludeMessages: ["isGroupYes"],
    },
  });
  return uazGetWebhook(token);
}

/* ─────────────────────── Mídia recebida ─────────────────────── */

/**
 * Baixa uma mídia recebida já decifrada. A uazapi devolve um link temporário (fileURL,
 * válido por 2 dias) ou o base64; regravamos os bytes no nosso storage.
 */
export async function uazDownloadMedia(
  token: string | null | undefined,
  messageId: string,
): Promise<{ bytes: Buffer; mimetype: string; fileName: string | null }> {
  const raw = await uaz<Record<string, any>>(token, "/message/download", { // eslint-disable-line @typescript-eslint/no-explicit-any
    body: { id: messageId, return_base64: false, generate_mp3: false },
    timeoutMs: 45_000,
  });
  const mimetype = String(raw.mimetype || raw.mimeType || "application/octet-stream");
  const b64 = raw.base64Data || raw.base64 || raw.data;
  if (typeof b64 === "string" && b64.length > 0) {
    return { bytes: Buffer.from(b64.replace(/^data:[^,]+,/, ""), "base64"), mimetype, fileName: raw.fileName || null };
  }
  const fileURL = raw.fileURL || raw.fileUrl || raw.url;
  if (!fileURL) throw new Error(`uazapi download sem fileURL: ${JSON.stringify(raw).slice(0, 160)}`);
  const res = await fetch(String(fileURL), { signal: AbortSignal.timeout(45_000) });
  if (!res.ok) throw new Error(`uazapi fileURL HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const headerMime = res.headers.get("content-type")?.split(";")[0];
  const finalMime = raw.mimetype || raw.mimeType ? mimetype : headerMime || mimetype;
  return { bytes, mimetype: finalMime, fileName: raw.fileName || null };
}

/* ─────────────────────── Perfil do WhatsApp ─────────────────────── */

/** Troca o nome do perfil do número conectado. */
export async function uazSetProfileName(token: string | null | undefined, name: string): Promise<void> {
  await uaz(token, "/profile/name", { body: { name } });
}

/** Troca a foto do perfil: link público da imagem (JPEG/PNG), base64, ou "remove" para apagar. */
export async function uazSetProfileImage(token: string | null | undefined, image: string): Promise<void> {
  await uaz(token, "/profile/image", { body: { image }, timeoutMs: 45_000 });
}
