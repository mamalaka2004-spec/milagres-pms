import { NextRequest } from "next/server";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import { getAgent } from "@/lib/db/queries/ai-agents";
import { resolveBehavior } from "@/lib/reservas-ai/behavior";
import { runAgent, type HistMsg } from "@/lib/reservas-ai/runtime";
import { apiError, apiForbidden, apiNotFound, apiServerError, apiSuccess, apiUnauthorized } from "@/lib/api/response";

/**
 * Teste do agente de Reservas sem WhatsApp: roda o mesmo runtime (prompt, base do
 * site, ferramentas) sobre uma conversa simulada. Não envia nada, não pausa nada,
 * não grava nada — o perfil e a passagem para a equipe voltam só na resposta.
 */
export const maxDuration = 60;

const schema = z.object({
  messages: z
    .array(
      z.object({
        from: z.enum(["contato", "ia", "equipe"]),
        text: z.string().max(2000).default(""),
        type: z.enum(["text", "image", "document", "audio"]).default("text"),
      })
    )
    .min(1)
    .max(40),
  profile: z.record(z.string(), z.unknown()).optional(),
  phone: z.string().max(20).optional(),
  contact_name: z.string().max(80).optional(),
  mode: z.enum(["reply", "followup"]).default("reply"),
  followup_number: z.number().int().min(1).max(3).optional(),
  /** Só nesta tela de teste: roda o mesmo agente com outro modelo, para comparar. Não muda o agente. */
  model_override: z.enum(["gpt-6-luna", "gpt-5.6-luna"]).optional(),
});

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const { id } = await params;
    const agent = await getAgent(id, user.company_id);
    if (!agent) return apiNotFound("Agente");
    const parsed = schema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return apiError("Dados inválidos", 400, parsed.error.flatten());
    const b = parsed.data;
    const start = Date.now() - b.messages.length * 60_000;
    const history: HistMsg[] = b.messages.map((m, i) => ({
      direction: m.from === "contato" ? "inbound" : "outbound",
      sender: m.from === "contato" ? "guest" : m.from === "ia" ? "ai" : "agent",
      text: m.text || null,
      message_type: m.type,
      file_name: m.type === "document" ? "reserva.pdf" : null,
      metadata: m.type === "audio" ? { transcript: m.text } : {},
      created_at: new Date(start + i * 60_000).toISOString(),
    }));
    const out = await runAgent({
      companyId: user.company_id,
      conversationId: "teste",
      contactPhone: b.phone || "+550000000000",
      contactName: b.contact_name ?? null,
      agent: b.model_override ? { ...agent, model: b.model_override } : agent,
      behavior: resolveBehavior(agent.behavior),
      history,
      profile: (b.profile ?? {}) as never,
      mode: b.mode,
      followupNumber: b.followup_number,
      dryRun: true,
    });
    // Na tela de teste, as fotos aparecem como linhas antes do texto (nada é enviado).
    const fotos = (out.media ?? []).map((m) => `📷 [foto] ${m.caption.replace(/\n/g, " · ")}`).join("\n");
    return apiSuccess(fotos ? { ...out, text: `${fotos}\n\n${out.text}` } : out);
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
