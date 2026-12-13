/**
 * Envio de mensagens pelo provedor certo da linha (Evolution ou uazapi).
 *
 * Mesma assinatura do `sendText`/`sendMedia` da Evolution, para os chamadores não
 * mudarem: recebem o nome da instância (`provider_instance`) e, se houver, o token.
 * A linha é encontrada pela instância; se ela for da uazapi, o envio vai pela uazapi
 * com o token da linha. Senão, segue pela Evolution como sempre.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { sendText as evoSendText, sendMedia as evoSendMedia, type SendTextResult } from "./evolution";
import { uazSendMedia, uazSendText, uazTokenFor } from "./uazapi";

interface UazLine {
  token: string | null;
}

const cache = new Map<string, { at: number; line: UazLine | null }>();
const TTL_MS = 60_000;

/** Linha uazapi dona desta instância (null = não é uazapi → Evolution). */
async function uazapiLineFor(instance?: string): Promise<UazLine | null> {
  if (!instance) return null;
  const hit = cache.get(instance);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.line;
  const db = createAdminClient();
  const { data } = await (db.from("whatsapp_lines") as any) // eslint-disable-line @typescript-eslint/no-explicit-any
    .select("provider, provider_token, purpose")
    .eq("provider_instance", instance)
    .eq("provider", "uazapi")
    .limit(1);
  const row = (data as { provider: string; provider_token: string | null; purpose: string | null }[] | null)?.[0];
  const line = row ? { token: uazTokenFor(row) } : null;
  cache.set(instance, { at: Date.now(), line });
  return line;
}

export async function sendText(
  toPhone: string,
  text: string,
  instance?: string,
  apiKey?: string,
): Promise<SendTextResult> {
  const uaz = await uazapiLineFor(instance);
  if (uaz) return uazSendText(apiKey || uaz.token, toPhone, text);
  return evoSendText(toPhone, text, instance, apiKey);
}

export async function sendMedia(
  toPhone: string,
  url: string,
  mimeType: string,
  caption?: string,
  fileName?: string,
  instance?: string,
  apiKey?: string,
): Promise<SendTextResult> {
  const uaz = await uazapiLineFor(instance);
  if (uaz) return uazSendMedia(apiKey || uaz.token, toPhone, url, mimeType, caption, fileName);
  return evoSendMedia(toPhone, url, mimeType, caption, fileName, instance, apiKey);
}

/** true quando a linha (row completa ou parcial) é da uazapi. */
export function isUazapiLine(line: { provider?: string | null } | null | undefined): boolean {
  return line?.provider === "uazapi";
}
