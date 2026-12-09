/* eslint-disable @typescript-eslint/no-explicit-any */
import { requireRole } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { apiForbidden, apiServerError, apiSuccess, apiUnauthorized } from "@/lib/api/response";
import { REENGAGE_RULES } from "@/lib/reservas-ai/reengage";
import { todayISO } from "@/lib/reservas-ai/behavior";

export const dynamic = "force-dynamic";

/** Aba Reengajar: itens analisados, follow-ups agendados e números do dia. */
export async function GET() {
  try {
    const user = await requireRole(["admin", "manager"]);
    const db = createAdminClient() as any;
    const [{ data: items }, { data: cands }, { data: fus }] = await Promise.all([
      db
        .from("reengage_items")
        .select("*, conv:whatsapp_conversations(id, contact_name, contact_phone, last_message_at, last_message_text), campaign:reengage_campaigns(id, nome)")
        .eq("company_id", user.company_id)
        .order("analyzed_at", { ascending: false })
        .limit(1000),
      db.rpc("reengage_candidates", { p_company: user.company_id, p_days: REENGAGE_RULES.periodDays, p_limit: 1000 }),
      db
        .from("whatsapp_conversations")
        .select("id, contact_name, contact_phone, ai_followup_due_at, ai_followup_count, last_message_text, ai_profile, line:whatsapp_lines!inner(purpose)")
        .eq("company_id", user.company_id)
        .eq("line.purpose", "booking")
        .not("ai_followup_due_at", "is", null)
        .order("ai_followup_due_at", { ascending: true })
        .limit(100),
    ]);
    const dayStart = new Date(`${todayISO()}T00:00:00-03:00`).getTime();
    const list = (items ?? []) as any[];
    const sentToday = list.filter((i) => i.sent_at && new Date(i.sent_at).getTime() >= dayStart).length;
    return apiSuccess({
      rules: REENGAGE_RULES,
      remaining: (cands ?? []).length,
      sent_today: sentToday,
      items: list,
      followups: (fus ?? []).map((f: any) => ({
        id: f.id,
        name: f.ai_profile?.nome || f.contact_name,
        phone: f.contact_phone,
        due_at: f.ai_followup_due_at,
        attempt: (f.ai_followup_count ?? 0) + 1,
        last: f.last_message_text,
      })),
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
