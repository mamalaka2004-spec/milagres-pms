/* eslint-disable @typescript-eslint/no-explicit-any */
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Status de entrega/leitura vindos da Evolution (MESSAGES_UPDATE). Usado pelo webhook
 * do n8n (/api/webhooks/whatsapp/status) e pelo webhook direto (/api/webhooks/evolution).
 * Aceita o status já mapeado (delivered|read) ou o cru (SERVER_ACK|DELIVERY_ACK|READ|PLAYED).
 */
export const STATUS_MAP: Record<string, "delivered" | "read" | null> = {
  delivered: "delivered",
  read: "read",
  delivery_ack: "delivered",
  server_ack: null, // chegou ao servidor — não nos interessa
  played: "read",
};

export type StatusResult =
  | { unknown: true }
  | { ignored: true }
  | { ok: true; status: "delivered" | "read"; campaign: boolean };

export async function applyMessageStatus(external_id: string, rawStatus: string): Promise<StatusResult> {
  const status = STATUS_MAP[rawStatus.toLowerCase()];
  if (status === undefined) return { unknown: true };
  if (status === null) return { ignored: true };

  const db = createAdminClient();
  const nowIso = new Date().toISOString();

  // Inbox: só "sobe" o status (sent → delivered → read; nunca rebaixa).
  const rank: Record<string, number> = { pending: 0, sent: 1, delivered: 2, read: 3, failed: 0 };
  const { data: msgs } = await (db.from("whatsapp_messages") as any)
    .select("id, status")
    .eq("external_id", external_id);
  for (const m of (msgs as { id: string; status: string }[]) || []) {
    if ((rank[m.status] ?? 0) < rank[status]) {
      await (db.from("whatsapp_messages") as any).update({ status }).eq("id", m.id);
    }
  }

  // Campanha: timestamps por passo + primeiro delivered/read do recipient.
  const { data: cm } = await (db.from("campaign_messages") as any)
    .select("id, campaign_id, recipient_id, delivered_at, read_at")
    .eq("external_id", external_id)
    .maybeSingle();
  if (cm) {
    const field = status === "read" ? "read_at" : "delivered_at";
    if (!cm[field]) {
      await (db.from("campaign_messages") as any).update({ [field]: nowIso }).eq("id", cm.id);
    }
    const { data: rec } = await (db.from("campaign_recipients") as any)
      .select("id, delivered_at, read_at")
      .eq("id", cm.recipient_id)
      .maybeSingle();
    if (rec && !rec[field]) {
      await (db.from("campaign_recipients") as any).update({ [field]: nowIso }).eq("id", rec.id);
      // Primeiro delivered/read deste destinatário → contador da campanha.
      const counter = status === "read" ? "read_count" : "delivered_count";
      const { data: camp } = await (db.from("campaigns") as any)
        .select(`id, ${counter}`)
        .eq("id", cm.campaign_id)
        .maybeSingle();
      if (camp) {
        await (db.from("campaigns") as any)
          .update({ [counter]: ((camp as any)[counter] ?? 0) + 1 })
          .eq("id", cm.campaign_id);
      }
    }
    // "read" implica "delivered" — preenche se o DELIVERY_ACK se perdeu.
    if (status === "read" && rec && !rec.delivered_at) {
      await (db.from("campaign_recipients") as any)
        .update({ delivered_at: nowIso })
        .eq("id", rec.id);
    }
  }

  return { ok: true, status, campaign: !!cm };
}
