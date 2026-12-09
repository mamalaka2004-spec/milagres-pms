import { NextRequest } from "next/server";
import { z } from "zod";
import { requireFullAccess } from "@/lib/auth";
import { requireLineAccess } from "@/lib/whatsapp/auth";
import { logActivity } from "@/lib/audit/log";
import { getConversationById } from "@/lib/db/queries/whatsapp";
import { createAdminClient } from "@/lib/supabase/admin";
import { pauseConversation, pmsAgentForLine, resumeConversation } from "@/lib/reservas-ai/control";
import { apiError, apiForbidden, apiNotFound, apiServerError, apiSuccess, apiUnauthorized } from "@/lib/api/response";

/**
 * Controle da IA numa conversa: pausar com retomada automática (horas), pausar
 * sem retomada (só a equipe reativa) ou reativar.
 */
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("pause"), hours: z.number().int().min(1).max(168).nullable() }),
  z.object({ action: z.literal("resume") }),
  z.object({ action: z.literal("cancel_followup") }),
]);

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireFullAccess();
    const { id } = await params;
    const conv = await getConversationById(id);
    if (!conv) return apiNotFound("Conversation");
    if (conv.company_id !== user.company_id) return apiForbidden();
    await requireLineAccess(user, conv.line_id);
    const parsed = schema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return apiError("Validation failed", 400, parsed.error.flatten());

    if (parsed.data.action === "pause") {
      const who = user.full_name || user.email || "equipe";
      await pauseConversation(id, parsed.data.hours, parsed.data.hours ? `Pausada por ${who} (retoma em ${parsed.data.hours} h)` : `Pausada por ${who} (sem retomada)`);
    } else if (parsed.data.action === "cancel_followup") {
      await (createAdminClient().from("whatsapp_conversations") as any) // eslint-disable-line @typescript-eslint/no-explicit-any
        .update({ ai_followup_due_at: null })
        .eq("id", id);
    } else {
      await resumeConversation(id, `reativada por ${user.email}`);
    }
    await logActivity({ user, action: "conversation.ai", entityType: "conversation", entityId: id, details: parsed.data as Record<string, unknown> });
    const pms = await pmsAgentForLine(conv.company_id, conv.line_id);
    return apiSuccess({ ...(await getConversationById(id)), default_resume_hours: pms?.behavior.on_human_reply.resume_after_hours ?? 12 });
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
