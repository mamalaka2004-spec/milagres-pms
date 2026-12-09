/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextRequest } from "next/server";
import { z } from "zod";
import { requireRole } from "@/lib/auth";
import { logActivity } from "@/lib/audit/log";
import { createAdminClient } from "@/lib/supabase/admin";
import { apiError, apiForbidden, apiServerError, apiSuccess, apiUnauthorized } from "@/lib/api/response";
import { campaignPresets } from "@/lib/reservas-ai/campaigns";

export const dynamic = "force-dynamic";

const PUBLICOS = ["hospedes_periodo", "hospedes_reveillon", "consultas"] as const;

/** Campanhas de reengajamento: lista (com números) e modelos prontos. */
export async function GET() {
  try {
    const user = await requireRole(["admin", "manager"]);
    const db = createAdminClient() as any;
    const [{ data: camps }, { data: items }] = await Promise.all([
      db.from("reengage_campaigns").select("*").eq("company_id", user.company_id).order("created_at", { ascending: false }).limit(50),
      db.from("reengage_items").select("campaign_id, status, replied_at").eq("company_id", user.company_id).not("campaign_id", "is", null).limit(5000),
    ]);
    const stats = new Map<string, Record<string, number>>();
    for (const i of (items ?? []) as any[]) {
      const s = stats.get(i.campaign_id) ?? { total: 0, sugerido: 0, agendado: 0, enviado: 0, respondeu: 0, sem_oportunidade: 0, descartado: 0 };
      s.total++;
      const k = i.status === "enviando" ? "agendado" : i.status === "pulado" || i.status === "erro" ? "sugerido" : i.status;
      if (k in s) s[k]++;
      if (i.replied_at) s.respondeu++;
      stats.set(i.campaign_id, s);
    }
    return apiSuccess({
      presets: campaignPresets(),
      campaigns: ((camps ?? []) as any[]).map((c) => ({ ...c, stats: stats.get(c.id) ?? { total: 0, sugerido: 0, agendado: 0, enviado: 0, respondeu: 0, sem_oportunidade: 0, descartado: 0 } })),
    });
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}

const schema = z
  .object({
    nome: z.string().trim().min(2).max(80),
    alvo_inicio: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    alvo_fim: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    reveillon: z.boolean().default(false),
    publicos: z.array(z.enum(PUBLICOS)).min(1),
    meses: z.array(z.number().int().min(1).max(12)).max(12).default([]),
    palavras: z.string().trim().max(300).optional().nullable(),
    excluir_dias: z.number().int().min(0).max(365).default(45),
    limite: z.number().int().min(1).max(500).default(150),
  })
  .refine((v) => v.alvo_fim >= v.alvo_inicio, { message: "O fim do período vem antes do início" });

/** Cria uma campanha (não gera nem envia nada ainda). */
export async function POST(req: NextRequest) {
  try {
    const user = await requireRole(["admin", "manager"]);
    const parsed = schema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return apiError("Dados inválidos", 400, parsed.error.flatten());
    const v = parsed.data;
    // Palavras viram uma expressão "a|b|c" (vírgulas também separam).
    const palavras = (v.palavras ?? "")
      .split(/[|,]/)
      .map((s) => s.trim())
      .filter(Boolean)
      .join("|");
    try {
      if (palavras) new RegExp(palavras, "i");
    } catch {
      return apiError("Palavras-chave inválidas", 400);
    }
    const db = createAdminClient() as any;
    const { data, error } = await db
      .from("reengage_campaigns")
      .insert({ ...v, palavras: palavras || null, company_id: user.company_id, created_by: user.id })
      .select("*")
      .single();
    if (error) throw error;
    await logActivity({ user, action: "reengage.campaign_create", entityType: "reengage_campaign", entityId: data.id, details: { nome: v.nome } });
    return apiSuccess(data);
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") return apiUnauthorized();
    if (error instanceof Error && error.message === "Forbidden") return apiForbidden();
    return apiServerError(error);
  }
}
