/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Vigia da entrega de mensagens do WhatsApp (Evolution).
 *
 * Problema: a sessão da instância às vezes fica "conectada" mas para de entregar
 * mensagens, que chegam em lotes horas depois. O "Restart" da instância destrava.
 *
 * Dois gatilhos, ambos com intervalo mínimo entre reinícios:
 *  - reativo (webhook): chegou mensagem com atraso > LAG_RESTART_S → reinicia já e avisa a equipe;
 *  - preventivo (worker ai-tick, 1/min): de 7h às 23h, nenhuma mensagem pelo webhook há
 *    SILENCE_RESTART_MIN minutos → reinicia sem alarde (se estava só quieto, não faz mal).
 * Só vale para linhas que já usam o webhook direto (tiveram mensagem com metadata.wa_type
 * nas últimas 24 h), para não ficar reiniciando instância desconectada ou fora de uso.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { restartInstance } from "@/lib/whatsapp/evolution";
import { createNotification } from "@/lib/notifications/create";
import type { LineRow } from "@/lib/whatsapp/inbound";

export const LAG_RESTART_S = 10 * 60;
const SILENCE_RESTART_MIN = 30;
const MIN_GAP_MIN = 20;
const TZ = "America/Sao_Paulo";

function hourInTz(d = new Date()): number {
  return Number(new Intl.DateTimeFormat("pt-BR", { timeZone: TZ, hour: "2-digit", hour12: false }).format(d));
}

/**
 * Reinicia a instância da linha se o último reinício automático foi há mais de MIN_GAP_MIN.
 * A reserva do horário é atômica (update condicional), então dois gatilhos simultâneos
 * não reiniciam duas vezes. Retorna true se reiniciou.
 */
type WatchLine = Pick<LineRow, "id" | "company_id" | "label" | "provider" | "provider_instance" | "provider_token">;

export async function restartLineIfDue(line: WatchLine, reason: string, notify: boolean, gapMin = MIN_GAP_MIN): Promise<boolean> {
  if (line.provider !== "evolution" || !line.provider_instance) return false;
  const db = createAdminClient();
  const now = new Date();
  const cutoff = new Date(now.getTime() - gapMin * 60_000).toISOString();
  const { data: claimed } = await (db.from("whatsapp_lines") as any)
    .update({ last_restart_at: now.toISOString() })
    .eq("id", line.id)
    .or(`last_restart_at.is.null,last_restart_at.lt.${cutoff}`)
    .select("id");
  if (!claimed?.length) return false;

  try {
    await restartInstance(line.provider_instance, line.provider_token || undefined);
    console.warn(`[watchdog] instância ${line.provider_instance} reiniciada: ${reason}`);
  } catch (e) {
    console.error(`[watchdog] falha ao reiniciar ${line.provider_instance}:`, e);
    return false;
  }

  if (notify) {
    await createNotification({
      companyId: line.company_id,
      type: "whatsapp.message",
      title: `WhatsApp ${line.label || ""} reiniciado automaticamente`.replace(/\s+/g, " ").trim(),
      body: `${reason}. As mensagens atrasadas devem chegar em instantes. Se isso se repetir muito, vale atualizar a Evolution.`,
      link: "/conversations",
    });
  }
  return true;
}

/**
 * Reativo: chamado pelo webhook quando uma mensagem chega com atraso > LAG_RESTART_S.
 * Só reinicia se houver atraso em pelo menos 2 conversas diferentes nos últimos 5 min —
 * um único hóspede que estava sem internet (mensagem composta offline) não dispara nada.
 */
export async function restartOnLag(line: WatchLine, lagS: number): Promise<boolean> {
  const db = createAdminClient();
  const since = new Date(Date.now() - 5 * 60_000).toISOString();
  const { data } = await (db.from("whatsapp_messages") as any)
    .select("conversation_id, metadata, whatsapp_conversations!inner(line_id)")
    .eq("whatsapp_conversations.line_id", line.id)
    .gte("created_at", since)
    .limit(100);
  const lateConvs = new Set(
    ((data ?? []) as { conversation_id: string; metadata: { lag_s?: number } | null }[])
      .filter((m) => Number(m.metadata?.lag_s ?? 0) > LAG_RESTART_S)
      .map((m) => m.conversation_id),
  );
  if (lateConvs.size < 2) return false;
  return restartLineIfDue(line, `mensagens chegando com até ${Math.round(lagS / 60)} min de atraso`, true);
}

/** Preventivo: chamado pelo worker ai-tick a cada minuto. */
export async function watchdogTick(): Promise<string | null> {
  const h = hourInTz();
  if (h < 7 || h >= 23) return null;

  const db = createAdminClient();
  const { data: lines } = await (db.from("whatsapp_lines") as any)
    .select("id, company_id, label, provider, provider_instance, provider_token, is_active")
    .eq("is_active", true)
    .eq("provider", "evolution");

  const out: string[] = [];
  for (const line of (lines ?? []) as LineRow[]) {
    if (!line.provider_instance) continue;
    // Última mensagem que entrou pelo webhook direto (inclui as enviadas pelo celular da equipe).
    const { data: last } = await (db.from("whatsapp_messages") as any)
      .select("created_at, whatsapp_conversations!inner(line_id)")
      .eq("whatsapp_conversations.line_id", line.id)
      .not("metadata->>wa_type", "is", null)
      .order("created_at", { ascending: false })
      .limit(1);
    const lastAt = last?.[0]?.created_at ? new Date(last[0].created_at as string) : null;
    if (!lastAt) continue;
    const silentMin = (Date.now() - lastAt.getTime()) / 60_000;
    if (silentMin > 24 * 60) continue; // linha fora do webhook direto ou desconectada
    if (silentMin < SILENCE_RESTART_MIN) continue;
    const did = await restartLineIfDue(line, `nenhuma mensagem recebida há ${Math.round(silentMin)} min`, false, SILENCE_RESTART_MIN);
    if (did) out.push(`${line.provider_instance}:${Math.round(silentMin)}min`);
  }
  return out.length ? out.join(",") : null;
}
