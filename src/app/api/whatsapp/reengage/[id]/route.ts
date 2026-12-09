/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest } from "next/server";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import { logActivity } from "@/lib/audit/log";
import { createAdminClient } from "@/lib/supabase/admin";
import { apiError, apiForbidden, apiNotFound, apiServerError, apiSuccess, apiUnauthorized } from "@/lib/api/response";
import { analyzeConversation, nextSendSlot } from "@/lib/reservas-ai/reengage";
import { regenerateCampaignItem } from "@/lib/reservas-ai/campaigns";

/**
 * Ações da equipe num item de reengajamento. Só "approve" agenda envio — e é a única
 * forma de uma mensagem de reengajamento sair.
 */
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("approve"), mensagem: z.string().trim().min(2).max(800).optional(), lembrete: z.string().trim().max(500).optional() }),
  z.object({ action: z.literal("edit"), mensagem: z.string().trim().min(2).max(800), lembrete: z.string().trim().max(500).optional() }),
  z.object({ action: z.literal("discard") }),
  z.object({ action: z.literal("unschedule") }),
  z.object({ action: z.literal("reanalyze") }),
]);

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const { id } = await params;
    const db = createAdminClient() as any;
    const { data: item } = await db.from("reengage_items").select("*").eq("id", id).maybeSingle();
    if (!item) return apiNotFound("Item");
    if (item.company_id !== user.company_id) return apiForbidden();
    const parsed = schema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return apiError("Dados inválidos", 400, parsed.error.flatten());
    const a = parsed.data;
    const now = new Date().toISOString();

    if (a.action === "approve") {
      if (!["sugerido", "pulado", "erro"].includes(item.status)) return apiError("Este item não pode ser aprovado agora", 409);
      const mensagem = a.mensagem ?? item.mensagem;
      if (!mensagem) return apiError("Escreva a mensagem antes de aprovar", 400);
      const { data: conv } = item.conversation_id
        ? await db.from("whatsapp_conversations").select("last_message_at").eq("id", item.conversation_id).maybeSingle()
        : { data: null };
      const when = await nextSendSlot(user.company_id);
      await db
        .from("reengage_items")
        .update({ status: "agendado", mensagem, ...(a.lembrete !== undefined && { lembrete: a.lembrete || null }), approved_by: user.id, approved_at: now, scheduled_for: when.toISOString(), conv_last_at: conv?.last_message_at ?? null, error: null, updated_at: now })
        .eq("id", id);
    } else if (a.action === "edit") {
      if (!["sugerido", "agendado", "pulado", "erro"].includes(item.status)) return apiError("Este item não pode ser editado agora", 409);
      await db.from("reengage_items").update({ mensagem: a.mensagem, ...(a.lembrete !== undefined && { lembrete: a.lembrete || null }), updated_at: now }).eq("id", id);
    } else if (a.action === "discard") {
      if (["enviando", "enviado"].includes(item.status)) return apiError("Já foi enviado", 409);
      await db.from("reengage_items").update({ status: "descartado", scheduled_for: null, updated_at: now }).eq("id", id);
    } else if (a.action === "unschedule") {
      if (item.status !== "agendado") return apiError("Não está agendado", 409);
      await db.from("reengage_items").update({ status: "sugerido", scheduled_for: null, approved_by: null, approved_at: null, updated_at: now }).eq("id", id);
    } else {
      if (["agendado", "enviando", "enviado"].includes(item.status)) return apiError("Já está na fila ou foi enviado", 409);
      if (item.campaign_id) await regenerateCampaignItem(item.id);
      else await analyzeConversation(item.conversation_id);
    }
    await logActivity({ user, action: `reengage.${a.action}`, entityType: "conversation", entityId: item.conversation_id ?? item.id, details: { item: id, campaign: item.campaign_id ?? undefined } });
    const { data: fresh } = await db
      .from("reengage_items")
      .select("*, conv:whatsapp_conversations(id, contact_name, contact_phone, last_message_at, last_message_text), campaign:reengage_campaigns(id, nome)")
      .eq("id", id)
      .maybeSingle();
    return apiSuccess(fresh);
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
