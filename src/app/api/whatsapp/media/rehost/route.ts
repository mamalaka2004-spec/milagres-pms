import { NextRequest } from "next/server";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import { createAdminClient } from "@/lib/supabase/admin";
import { rehostInboundMediaDetailed, transcribeAudio } from "@/lib/whatsapp/media";
import { uazTokenFor } from "@/lib/whatsapp/uazapi";
import {
  apiSuccess,
  apiError,
  apiUnauthorized,
  apiForbidden,
  apiServerError,
} from "@/lib/api/response";

export const maxDuration = 60;

const bodySchema = z
  .object({
    since_days: z.number().int().min(1).max(60).default(7),
    limit: z.number().int().min(1).max(30).default(20),
    conversation_id: z.string().uuid().optional(),
    // inclui mídias importadas do histórico (sem arquivo: media_url vazio)
    include_missing: z.boolean().default(false),
    transcribe: z.boolean().default(false),
  })
  .default({ since_days: 7, limit: 20, include_missing: false, transcribe: false });

/**
 * Reprocessa mídias recebidas que ficaram com o link criptografado do WhatsApp
 * (mmg.whatsapp.net) porque a re-hospedagem falhou na entrada. Admin/manager.
 *   POST /api/whatsapp/media/rehost   { since_days?: 7, limit?: 20 }
 */
export async function POST(req: NextRequest) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return apiError("Validation failed", 400, parsed.error.flatten());
    const { since_days, limit, conversation_id, include_missing, transcribe } = parsed.data;

    const supabase = createAdminClient();
    const since = new Date(Date.now() - since_days * 86_400_000).toISOString();
    let q = supabase
      .from("whatsapp_messages")
      .select(
        "id, conversation_id, external_id, message_type, metadata, whatsapp_conversations!inner(company_id, whatsapp_lines!inner(provider, provider_instance, provider_token, purpose))",
      )
      .in("message_type", ["image", "audio", "video", "document"])
      .or(include_missing ? "media_url.like.*mmg.whatsapp.net*,media_url.is.null" : "media_url.like.*mmg.whatsapp.net*")
      .not("external_id", "is", null)
      .gte("created_at", since)
      .eq("whatsapp_conversations.company_id", user.company_id)
      .order("created_at", { ascending: false })
      .limit(limit);
    if (conversation_id) q = q.eq("conversation_id", conversation_id);
    const { data: rows, error } = await q;
    if (error) return apiError(error.message, 500);

    type Row = {
      id: string;
      conversation_id: string;
      external_id: string;
      message_type: string;
      metadata: Record<string, unknown> | null;
      whatsapp_conversations: {
        whatsapp_lines: { provider: string; provider_instance: string | null; provider_token: string | null; purpose: string | null };
      };
    };

    const results: { id: string; ok: boolean; error?: string; transcript?: string | null }[] = [];
    for (const r of (rows ?? []) as unknown as Row[]) {
      const line = r.whatsapp_conversations.whatsapp_lines;
      const ok = (line.provider === "evolution" && !!line.provider_instance) || (line.provider === "uazapi" && !!uazTokenFor(line));
      if (!ok) continue;
      const out = await rehostInboundMediaDetailed({
        externalId: r.external_id,
        conversationId: r.conversation_id,
        instance: line.provider_instance || undefined,
        apiKey: (line.provider === "uazapi" ? uazTokenFor(line) : line.provider_token) || undefined,
        provider: line.provider,
      });
      if ("error" in out) {
        await (supabase.from("whatsapp_messages") as any) // eslint-disable-line @typescript-eslint/no-explicit-any
          .update({ metadata: { ...(r.metadata ?? {}), media_rehost_error: out.error } })
          .eq("id", r.id);
        results.push({ id: r.id, ok: false, error: out.error });
      } else {
        const meta: Record<string, unknown> = { ...(r.metadata ?? {}) };
        delete meta.media_rehost_error;
        let transcript: string | null = null;
        if (transcribe && r.message_type === "audio" && out.bytes) {
          transcript = await transcribeAudio(out.bytes, out.mime);
          if (transcript) meta.transcript = transcript;
        }
        await (supabase.from("whatsapp_messages") as any) // eslint-disable-line @typescript-eslint/no-explicit-any
          .update({ media_url: out.url, media_mime_type: out.mime, metadata: meta })
          .eq("id", r.id);
        results.push({ id: r.id, ok: true, transcript });
      }
    }

    return apiSuccess({
      checked: results.length,
      fixed: results.filter((x) => x.ok).length,
      failed: results.filter((x) => !x.ok),
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
