/* eslint-disable @typescript-eslint/no-explicit-any */
// ===========================================================================
// Reengajar: oportunidades em conversas antigas do WhatsApp de Reservas.
// 1. analyzeConversation: a Mila lê a conversa, diz se há oportunidade, o que a pessoa
//    queria, por que esfriou, confere a agenda e sugere UMA mensagem curta.
// 2. A equipe aprova (agenda o envio), edita ou descarta. Nada sai sem aprovação.
// 3. sendDueReengage (worker ai-tick): envia um item por vez, com digitação simulada,
//    dentro da janela e do limite diário; pula quem voltou a conversar. Ao enviar, a
//    Mila fica ativa na conversa para responder quando a pessoa voltar.
// ===========================================================================
import { getOpenAI } from "@/lib/ai/client";
import { createAdminClient } from "@/lib/supabase/admin";
import { toEvolutionRecipient } from "@/lib/whatsapp/evolution";
import { sendText } from "@/lib/whatsapp/outbound";
import { nextInWindow, todayISO, TZ } from "./behavior";
import { siteAvailability } from "./knowledge";
import { DEFAULT_MODEL, describe, humanize, type HistMsg, isContent } from "./runtime";
import { ensureSiteCode, hasSiteLink, touchSiteCode, withSiteCode } from "./bridge";
import { langHint } from "./language";
import { sendMedia } from "@/lib/whatsapp/outbound";
import { SITE_URL } from "./knowledge";

const db = () => createAdminClient();
const iso = (d: Date) => d.toISOString();

/** Regras anti-banimento do reengajamento (combinadas com o Marcelo). */
export const REENGAGE_RULES = {
  windowStart: "09:00",
  windowEnd: "19:00",
  minGapMin: 3,
  maxGapMin: 8,
  dailyLimit: 20,
  periodDays: 60,
};

export const PROPS: Record<string, string> = {
  "cobertura-mar-bella": "Cobertura Mar Bella (Villa Kanui 201, até 10 pessoas)",
  "cobertura-rota-206": "Cobertura Rota 206 (Villa Kanui 206, até 9 pessoas)",
  "duplex-kanui-116": "Duplex Kanui 116 (até 9 pessoas)",
  "villa-green": "Villa Green",
  "tamona-18": "Casa Tamoná 18",
  "tamona-07": "Casa Tamoná 07",
  "cotinguiba-08": "Casa Cotinguiba 08",
};

async function llmJson(system: string, user: string, maxTokens = 1200): Promise<any> {
  const body: any = {
    model: DEFAULT_MODEL,
    messages: [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    response_format: { type: "json_object" },
    reasoning_effort: "low",
    max_completion_tokens: maxTokens,
  };
  let res: any;
  try {
    res = await getOpenAI().chat.completions.create(body);
  } catch {
    // Alguns modelos não aceitam response_format: pede o JSON só pelo prompt.
    delete body.response_format;
    res = await getOpenAI().chat.completions.create(body);
  }
  const raw: string = res.choices?.[0]?.message?.content ?? "{}";
  try {
    return JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
  } catch {
    return {};
  }
}

const dateBR = (d: string) => d.split("-").reverse().slice(0, 2).join("/");
/** A estadia inclui a noite de 31/12? */
const reveillon = (ci: string, co: string) => {
  const y = Number(ci.slice(0, 4));
  return [y, y + 1].some((yy) => ci <= `${yy}-12-31` && co > `${yy}-12-31`);
};
const isDate = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);

/**
 * Grava o item de reengajamento normal da conversa (um por conversa; itens de campanha ficam à parte).
 */
export async function saveConversationItem(convId: string, payload: Record<string, unknown>) {
  const { data: cur } = await (db().from("reengage_items") as any).select("id").eq("conversation_id", convId).is("campaign_id", null).maybeSingle();
  if (cur?.id) return (db().from("reengage_items") as any).update(payload).eq("id", cur.id);
  return (db().from("reengage_items") as any).insert({ ...payload, conversation_id: convId });
}

const ANALYZE_PROMPT = `Você analisa conversas antigas do WhatsApp de Reservas da Milagres Hospedagens (7 hospedagens por temporada em São Miguel dos Milagres e Porto de Pedras, Alagoas) para descobrir oportunidades de reengajar quem pediu informação e não fechou.
Responda só com JSON:
{"oportunidade": true|false, "motivo_sem_oportunidade": "...", "temperatura": "quente"|"morna"|"fria", "nome": "primeiro nome ou null", "interesse": "1 frase do que a pessoa queria", "imoveis": ["slugs"], "checkin": "YYYY-MM-DD ou null", "checkout": "YYYY-MM-DD ou null", "hospedes": número ou null, "motivo": "1 frase: por que a conversa parou"}
Regras:
- Sem oportunidade: já reservou (pagou, mandou comprovante, a equipe confirmou), é hóspede atual ou passado falando da estadia, é proprietário, fornecedor, prestador ou parceiro, pediu para não ser contatado, disse que desistiu ou fechou em outro lugar, ou nunca falou de hospedagem.
- quente: pediu valor, datas ou disponibilidade e a conversa parou do lado de quem esperava resposta, ou ficou de confirmar; morna: pediu informação geral; fria: pouco interesse.
- Use só o que está na conversa. Datas sem ano: a próxima ocorrência a partir da data da conversa. Slugs válidos: cobertura-mar-bella, cobertura-rota-206, duplex-kanui-116, villa-green, tamona-18, tamona-07, cotinguiba-08.
- Nunca copie dados sensíveis (documentos, senhas, endereço) para o JSON.`;

const WRITE_PROMPT = `Você escreve UMA mensagem curta de WhatsApp para retomar uma conversa antiga da Milagres Hospedagens (hospedagens por temporada na Rota Ecológica dos Milagres, Alagoas). A equipe vai revisar antes de enviar.
Responda só com JSON: {"mensagem": "..."}
Regras:
- Tom caloroso, natural e breve (até 3 frases, no máximo 350 caracteres), como alguém da equipe. Comece com "Oi, <nome>!" se souber o nome, senão "Oi!". Pode se apresentar como "aqui é a Mila, da Milagres Hospedagens".
- Retome o interesse dela com um detalhe concreto da conversa (casa, datas, grupo) e faça uma pergunta simples que convide a responder.
- Use a situação da agenda que vier: se as datas ainda estão livres, diga que ainda estão livres "por enquanto"; se ocuparam, ofereça as alternativas; se as datas já passaram, pergunte se pensa em outra data.
- Nunca fale preço, desconto, condição ou promoção que não esteja na conversa. Não pressione, não invente urgência.
- Você não reserva nem confirma nada: termine oferecendo que a equipe dê sequência ou tire dúvidas (ex.: "Quer que a equipe te passe os próximos passos?").
- Alternativas: cite no máximo duas, cada uma com o nome da hospedagem e as datas exatamente como vieram na agenda. Não junte datas de hospedagens diferentes. Se uma alternativa estiver marcada "(Réveillon)", diga que é período de Réveillon, com pacote especial que a equipe consulta, sem valor.
- Não repita em detalhe as datas antigas que não servem mais.
- Não diga que é assistente virtual, IA ou robô. Sem links. No máximo 1 emoji.
- Escreva no idioma da conversa (se a pessoa escreveu em espanhol ou inglês, responda nesse idioma). Sem travessão (— ou –).`;

async function loadTranscript(convId: string) {
  const { data: conv } = await (db().from("whatsapp_conversations") as any)
    .select("id, company_id, contact_name, contact_phone, last_message_at")
    .eq("id", convId)
    .maybeSingle();
  if (!conv) return null;
  const { data: rows } = await (db().from("whatsapp_messages") as any)
    .select("direction, sender, text, message_type, file_name, metadata, created_at")
    .eq("conversation_id", convId)
    .order("created_at", { ascending: false })
    .limit(60);
  const hist = ((rows ?? []) as HistMsg[]).reverse().filter(isContent);
  const when = (s: string) => new Intl.DateTimeFormat("pt-BR", { timeZone: TZ, day: "2-digit", month: "2-digit", year: "numeric" }).format(new Date(s));
  const transcript = hist
    .map((m) => `[${when(m.created_at)}] ${m.direction === "inbound" ? "Contato" : m.sender === "ai" ? "Mila" : m.sender === "system" ? "Nota" : "Equipe"}: ${describe(m).slice(0, 400)}`)
    .join("\n");
  return { conv, transcript };
}

/**
 * Lê a conversa e cria/atualiza o item de reengajamento.
 * force: trata como oportunidade mesmo que a leitura diga que não (usado na triagem,
 * para quem ficou sem vaga na época e ninguém ofereceu outra data).
 */
export async function analyzeConversation(convId: string, opts: { force?: boolean } = {}): Promise<{ status: string }> {
  const loaded = await loadTranscript(convId);
  if (!loaded) return { status: "erro" };
  const { conv, transcript } = loaded;

  const today = todayISO();
  const a = await llmJson(ANALYZE_PROMPT, `Hoje: ${today}. Nome no WhatsApp: ${conv.contact_name ?? "?"}\n\nConversa:\n${transcript}`);
  const base = {
    company_id: conv.company_id,
    conversation_id: conv.id,
    conv_last_at: conv.last_message_at,
    analyzed_at: iso(new Date()),
    nome: typeof a.nome === "string" ? a.nome.slice(0, 40) : null,
    interesse: typeof a.interesse === "string" ? a.interesse.slice(0, 300) : null,
    imoveis: Array.isArray(a.imoveis) ? a.imoveis.filter((s: unknown) => typeof s === "string" && s in PROPS).slice(0, 4) : [],
    checkin: isDate(a.checkin) ? a.checkin : null,
    checkout: isDate(a.checkout) ? a.checkout : null,
    hospedes: Number.isInteger(a.hospedes) && a.hospedes > 0 && a.hospedes < 40 ? a.hospedes : null,
    temperatura: ["quente", "morna", "fria"].includes(a.temperatura) ? a.temperatura : "morna",
    updated_at: iso(new Date()),
  };

  if (a.oportunidade !== true && !opts.force) {
    await saveConversationItem(conv.id, { ...base, status: "sem_oportunidade", motivo: typeof a.motivo_sem_oportunidade === "string" ? a.motivo_sem_oportunidade.slice(0, 300) : null, mensagem: null });
    return { status: "sem_oportunidade" };
  }

  // Agenda de hoje para as datas que a pessoa pediu.
  let agenda = "A pessoa não chegou a dizer datas.";
  if (base.checkin && base.checkout) {
    if (base.checkin < today) agenda = `As datas que a pessoa pediu (${dateBR(base.checkin)} a ${dateBR(base.checkout)}) já passaram.`;
    else {
      const r = await siteAvailability({ checkin: base.checkin, checkout: base.checkout, hospedes: base.hospedes ?? undefined, imoveis: base.imoveis.length ? base.imoveis : undefined });
      if ("itens" in r && r.itens) {
        agenda = r.itens
          .slice(0, 4)
          .map((i) =>
            i.status === "livre"
              ? `${i.nome}: livre de ${dateBR(base.checkin!)} a ${dateBR(base.checkout!)}${reveillon(base.checkin!, base.checkout!) ? " (Réveillon)" : ""}`
              : i.status === "ocupado"
                ? `${i.nome}: ocupada nessas datas${i.alternativas?.length ? ` (livre em ${i.alternativas.slice(0, 2).map((x) => `${dateBR(x.checkin)} a ${dateBR(x.checkout)}${reveillon(x.checkin, x.checkout) ? " (Réveillon)" : ""}`).join(" ou ")})` : ""}`
                : `${i.nome}: a equipe confirma a agenda`
          )
          .join("; ");
      } else agenda = "Não consegui consultar a agenda agora.";
    }
  }

  const w = await llmJson(
    WRITE_PROMPT,
    [
      `Hoje: ${today}.`,
      langHint(conv.contact_phone),
      `Nome: ${base.nome ?? "desconhecido"}.`,
      `Interesse: ${base.interesse ?? "-"}.`,
      base.imoveis.length ? `Hospedagens: ${base.imoveis.map((s: string) => PROPS[s]).join(", ")}.` : "",
      base.hospedes ? `Grupo: ${base.hospedes} pessoas.` : "",
      `Por que parou: ${typeof a.motivo === "string" ? a.motivo : "-"}.`,
      `Agenda hoje: ${agenda}`,
      `Últimas mensagens:\n${transcript.split("\n").slice(-12).join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n"),
    800
  );
  const mensagem = typeof w.mensagem === "string" ? w.mensagem.trim().slice(0, 600) : "";
  await saveConversationItem(conv.id, { ...base, tipo: "retomar", status: mensagem ? "sugerido" : "erro", motivo: typeof a.motivo === "string" ? a.motivo.slice(0, 300) : null, agenda, mensagem: mensagem || null, error: mensagem ? null : "sem mensagem" });
  return { status: mensagem ? "sugerido" : "erro" };
}

const TRIAGE_PROMPT = `Você revisa conversas do WhatsApp de Reservas da Milagres Hospedagens que ficaram de fora do reengajamento, para achar outro tipo de oportunidade.
Responda só com JSON: {"grupo": "sem_vaga"|"venda"|"retorno"|"nenhum", "motivo": "1 frase", "nome": "primeiro nome ou null", "imovel": "slug ou null", "fim_estadia": "YYYY-MM-DD ou null", "teve_problema": true|false}
- sem_vaga: pediu hospedagem, a equipe disse que não tinha vaga (ou as datas passaram) e ninguém ofereceu outra data; a pessoa não reservou em outro lugar nem desistiu.
- venda: perguntou sobre COMPRAR um imóvel (valor de venda, interesse em adquirir), mesmo que tenha sido hóspede.
- retorno: já se hospedou com a Milagres e a estadia terminou; não está hospedada agora.
- nenhum: fornecedor, prestador, portaria, síndico, proprietário, administração, parceria, empresa (operadora, energia etc.), hóspede hospedado agora, quem pediu para não ser contatado, quem desistiu ou reservou em outro lugar, ou nada a ver com hospedagem.
- Se couber em venda e retorno, escolha venda.
- teve_problema: houve reclamação ou problema sério na estadia (limpeza, manutenção, fechadura, cobrança) que não terminou bem resolvido.
- Slugs válidos: cobertura-mar-bella, cobertura-rota-206, duplex-kanui-116, villa-green, tamona-18, tamona-07, cotinguiba-08. Nunca copie dados sensíveis.`;

const RETURN_PROMPT = `Você escreve UMA mensagem curta de WhatsApp para alguém que já se hospedou com a Milagres Hospedagens (Rota Ecológica dos Milagres, Alagoas), convidando a voltar. A equipe revisa antes de enviar.
Responda só com JSON: {"mensagem": "..."}
Regras:
- Até 3 frases, no máximo 300 caracteres, caloroso e natural. "Oi, <nome>!" se souber o nome, senão "Oi!". Pode dizer "aqui é a Mila, da Milagres Hospedagens".
- Agradeça por terem ficado com a gente (cite a hospedagem se souber) e convide para voltar, perguntando se já pensam numa próxima viagem ou em datas.
- Nunca fale preço, desconto, cupom ou condição especial. Não invente datas, eventos ou novidades. Não pressione.
- Não diga que é assistente virtual, IA ou robô. Sem links. No máximo 1 emoji.
- Escreva no idioma da conversa (se a pessoa escreveu em espanhol ou inglês, responda nesse idioma). Sem travessão (— ou –).`;

/**
 * Triagem das conversas marcadas "sem oportunidade": separa quem ficou sem vaga
 * (vira oportunidade de retomar), leads de venda (guardados até a página de vendas) e
 * quem já se hospedou (mensagem de "volte para Milagres"). Nada é enviado.
 */
export async function triageItem(itemId: string): Promise<string> {
  const { data: item } = await (db().from("reengage_items") as any).select("*").eq("id", itemId).maybeSingle();
  if (!item || item.status !== "sem_oportunidade") return "ignorado";
  const loaded = await loadTranscript(item.conversation_id);
  if (!loaded) return "erro";
  const today = todayISO();
  const t = await llmJson(TRIAGE_PROMPT, `Hoje: ${today}. Nome no WhatsApp: ${loaded.conv.contact_name ?? "?"}\n\nConversa:\n${loaded.transcript}`);
  const now = iso(new Date());
  const mark = (patch: Record<string, unknown>) =>
    (db().from("reengage_items") as any).update({ ...patch, triado_at: now, updated_at: now }).eq("id", itemId);
  const motivo = typeof t.motivo === "string" ? t.motivo.slice(0, 300) : null;
  const nome = typeof t.nome === "string" ? t.nome.slice(0, 40) : item.nome;
  const imovel = typeof t.imovel === "string" && t.imovel in PROPS ? t.imovel : null;

  if (t.grupo === "sem_vaga") {
    await mark({});
    await analyzeConversation(item.conversation_id, { force: true });
    return "retomar";
  }
  if (t.grupo === "venda") {
    await mark({ tipo: "venda", status: "aguardando", motivo, nome, imoveis: imovel ? [imovel] : item.imoveis, mensagem: null });
    return "venda";
  }
  if (t.grupo === "retorno") {
    // Só quem saiu há 15 dias ou mais e não teve problema na estadia.
    const fim = isDate(t.fim_estadia) ? t.fim_estadia : null;
    const ref = fim ?? (loaded.conv.last_message_at ? todayISO(new Date(loaded.conv.last_message_at)) : today);
    const dias = (new Date(`${today}T12:00:00-03:00`).getTime() - new Date(`${ref}T12:00:00-03:00`).getTime()) / 86_400_000;
    if (t.teve_problema === true) {
      await mark({ tipo: "retorno", motivo: `Já se hospedou, mas teve problema na estadia: ${motivo ?? ""}`.slice(0, 300) });
      return "retorno com problema";
    }
    if (dias < 15) {
      await mark({ tipo: "retorno", motivo: `Já se hospedou e saiu há menos de 15 dias: ${motivo ?? ""}`.slice(0, 300) });
      return "retorno recente";
    }
    const w = await llmJson(
      RETURN_PROMPT,
      [langHint(loaded.conv.contact_phone), `Nome: ${nome ?? "desconhecido"}.`, imovel ? `Hospedagem: ${PROPS[imovel]}.` : "", `Resumo: ${motivo ?? "-"}.`, `Últimas mensagens:\n${loaded.transcript.split("\n").slice(-10).join("\n")}`]
        .filter(Boolean)
        .join("\n"),
      600
    );
    const mensagem = typeof w.mensagem === "string" ? w.mensagem.trim().slice(0, 500) : "";
    await mark({
      tipo: "retorno", status: mensagem ? "sugerido" : "sem_oportunidade", motivo, nome, imoveis: imovel ? [imovel] : item.imoveis,
      temperatura: "morna", agenda: null, checkin: null, checkout: null, mensagem: mensagem || null,
      conv_last_at: loaded.conv.last_message_at,
    });
    return mensagem ? "retorno" : "erro";
  }
  await mark({ motivo: motivo ?? item.motivo });
  return "nenhum";
}

/** Próximo horário de envio: janela 9h–19h, 3 a 8 min depois do último, até 20 por dia. */
export async function nextSendSlot(companyId: string): Promise<Date> {
  const r = REENGAGE_RULES;
  const { data: last } = await (db().from("reengage_items") as any)
    .select("scheduled_for")
    .eq("company_id", companyId)
    .in("status", ["agendado", "enviando", "enviado"])
    .not("scheduled_for", "is", null)
    .order("scheduled_for", { ascending: false })
    .limit(1);
  const gap = (r.minGapMin + Math.random() * (r.maxGapMin - r.minGapMin)) * 60_000;
  const lastAt = last?.[0]?.scheduled_for ? new Date(last[0].scheduled_for).getTime() : 0;
  let t = new Date(Math.max(Date.now() + 60_000, lastAt + gap));
  for (let guard = 0; guard < 30; guard++) {
    t = nextInWindow(t, r.windowStart, r.windowEnd);
    const day = todayISO(t);
    const dayStart = new Date(`${day}T00:00:00-03:00`);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const { count } = await (db().from("reengage_items") as any)
      .select("id", { count: "exact", head: true })
      .eq("company_id", companyId)
      .in("status", ["agendado", "enviando", "enviado"])
      .gte("scheduled_for", iso(dayStart))
      .lt("scheduled_for", iso(dayEnd));
    if ((count ?? 0) < r.dailyLimit) return t;
    // Dia cheio: vai para o início da janela do dia seguinte, com um pequeno sorteio.
    t = new Date(dayEnd.getTime() + (9 * 60 + Math.random() * 20) * 60_000);
  }
  return t;
}

/** "Digitando…" proporcional ao tamanho (2 a 7 s). */
async function typing(line: any, phone: string, text: string) {
  const ms = Math.min(7000, Math.max(2000, text.length * 40));
  const base = (process.env.EVOLUTION_API_URL || "").replace(/\/+$/, "");
  const key = line.provider_token || process.env.EVOLUTION_API_KEY;
  const instance = line.provider_instance || process.env.EVOLUTION_DEFAULT_INSTANCE;
  if (base && key && instance && line.provider !== "uazapi") {
    await fetch(`${base}/chat/sendPresence/${instance}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", apikey: key },
      body: JSON.stringify({ number: toEvolutionRecipient(phone), presence: "composing", delay: ms, options: { presence: "composing", delay: ms } }),
      signal: AbortSignal.timeout(4000),
    }).catch(() => null);
  }
  await new Promise((r) => setTimeout(r, ms));
}

/** Envia o próximo item aprovado que venceu (um por chamada). */
export async function sendDueReengage(): Promise<string | null> {
  const { data: due } = await (db().from("reengage_items") as any)
    .select("id")
    .eq("status", "agendado")
    .lte("scheduled_for", iso(new Date()))
    .order("scheduled_for", { ascending: true })
    .limit(1);
  const id = due?.[0]?.id;
  if (!id) return null;
  const { data: item } = await (db().from("reengage_items") as any)
    .update({ status: "enviando", updated_at: iso(new Date()) })
    .eq("id", id)
    .eq("status", "agendado")
    .select("*")
    .maybeSingle();
  if (!item) return null;
  const skip = async (why: string) => {
    await (db().from("reengage_items") as any).update({ status: "pulado", error: why, updated_at: iso(new Date()) }).eq("id", id);
    return `pulado: ${why}`;
  };

  // Item de campanha para um contato que ainda não tem conversa no PMS: cria a conversa agora.
  let convId: string | null = item.conversation_id;
  if (!convId && item.contact_phone) {
    convId = await ensureConversation(item.company_id, item.contact_phone, item.nome, item.contact_id);
    if (convId) await (db().from("reengage_items") as any).update({ conversation_id: convId }).eq("id", id);
  }
  const { data: conv } = await (db().from("whatsapp_conversations") as any)
    .select("id, company_id, line_id, contact_phone, last_message_at, ai_profile, site_code")
    .eq("id", convId)
    .maybeSingle();
  if (!conv) return skip("conversa não encontrada");
  if (item.conv_last_at && conv.last_message_at && new Date(conv.last_message_at).getTime() > new Date(item.conv_last_at).getTime() + 1000)
    return skip("a conversa andou depois da aprovação");
  const { data: dnc } = await (db().from("whatsapp_contacts") as any)
    .select("id")
    .eq("company_id", conv.company_id)
    .eq("phone_e164", conv.contact_phone)
    .eq("do_not_contact", true)
    .limit(1);
  if (dnc?.length) return skip("contato pediu para não ser contatado");
  const { data: line } = await (db().from("whatsapp_lines") as any).select("*").eq("id", conv.line_id).maybeSingle();
  if (!line?.is_active) return skip("linha inativa");

  let text = humanize(String(item.mensagem ?? "").trim());
  if (!text) return skip("sem mensagem");
  // Link do site com o código da conversa: no site, a Mila já sabe quem é e do que falaram.
  if (hasSiteLink(text)) {
    const code = await ensureSiteCode(conv);
    text = withSiteCode(text, code);
    if (code) await touchSiteCode(conv.id);
  }
  const { data: row } = await (db().from("whatsapp_messages") as any)
    .insert({
      conversation_id: conv.id, direction: "outbound", sender: "ai", text, message_type: "text", status: "pending",
      metadata: { reengajamento: true, reengage_id: id, approved_by: item.approved_by },
    })
    .select("id")
    .single();
  try {
    await typing(line, conv.contact_phone, text);
    const r = await sendText(conv.contact_phone, text, line.provider_instance || undefined, line.provider_token || undefined);
    await (db().from("whatsapp_messages") as any).update({ status: "sent", external_id: r.external_id ?? null }).eq("id", row.id);
  } catch (e) {
    await (db().from("whatsapp_messages") as any).update({ status: "failed" }).eq("id", row.id);
    await (db().from("reengage_items") as any).update({ status: "erro", error: String(e).slice(0, 300), updated_at: iso(new Date()) }).eq("id", id);
    return `erro: ${String(e).slice(0, 120)}`;
  }
  const now = iso(new Date());
  // A Mila assume a conversa quando a pessoa responder (a equipe continua com prioridade).
  await (db().from("whatsapp_conversations") as any)
    .update({
      ai_active: true, ai_pause_mode: null, ai_paused_at: null, ai_paused_reason: null, ai_resume_at: null,
      ai_reply_due_at: null, ai_followup_due_at: null,
      ai_profile: { ...(conv.ai_profile ?? {}), tipo: (conv.ai_profile?.tipo ?? "lead"), reengajado_em: now },
      last_message_text: text.slice(0, 280), last_message_at: now, updated_at: now,
    })
    .eq("id", conv.id);
  await (db().from("reengage_items") as any).update({ status: "enviado", sent_at: now, message_id: row.id, error: null, updated_at: now }).eq("id", id);
  return "enviado";
}

/** Conversa do contato no WhatsApp de Reservas (cria se ainda não existir). */
async function ensureConversation(companyId: string, phone: string, name: string | null, contactId: string | null): Promise<string | null> {
  const { data: line } = await (db().from("whatsapp_lines") as any)
    .select("id")
    .eq("company_id", companyId)
    .eq("purpose", "booking")
    .eq("is_active", true)
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (!line) return null;
  const find = async () => {
    const { data } = await (db().from("whatsapp_conversations") as any).select("id").eq("line_id", line.id).eq("contact_phone", phone).maybeSingle();
    return (data?.id as string | undefined) ?? null;
  };
  const found = await find();
  if (found) return found;
  const { data: created } = await (db().from("whatsapp_conversations") as any)
    .insert({ company_id: companyId, line_id: line.id, contact_phone: phone, contact_name: name, contact_id: contactId, status: "open", ai_active: true })
    .select("id")
    .maybeSingle();
  return (created?.id as string | undefined) ?? (await find());
}

/**
 * Lembrete único (2 dias depois, só se a pessoa não respondeu): uma foto da casa + o texto aprovado.
 * Respeita a janela e o limite diário do reengajamento, e pula quem conversou depois do envio.
 */
export async function sendDueReminder(): Promise<string | null> {
  const r = REENGAGE_RULES;
  const now = new Date();
  if (nextInWindow(now, r.windowStart, r.windowEnd).getTime() > now.getTime() + 60_000) return null;
  const { data: due } = await (db().from("reengage_items") as any)
    .select("id, company_id")
    .eq("status", "enviado")
    .not("lembrete", "is", null)
    .is("lembrete_status", null)
    .is("replied_at", null)
    .lte("sent_at", iso(new Date(now.getTime() - 2 * 86_400_000)))
    .order("sent_at", { ascending: true })
    .limit(1);
  const pick = due?.[0];
  if (!pick) return null;
  // Limite do dia e intervalo mínimo contam mensagens principais e lembretes juntos.
  const dayStart = new Date(`${todayISO()}T00:00:00-03:00`);
  const [{ count: main }, { count: rem }, { data: lastMain }, { data: lastRem }] = await Promise.all([
    (db().from("reengage_items") as any).select("id", { count: "exact", head: true }).eq("company_id", pick.company_id).gte("sent_at", iso(dayStart)),
    (db().from("reengage_items") as any).select("id", { count: "exact", head: true }).eq("company_id", pick.company_id).gte("lembrete_sent_at", iso(dayStart)),
    (db().from("reengage_items") as any).select("sent_at").eq("company_id", pick.company_id).not("sent_at", "is", null).order("sent_at", { ascending: false }).limit(1),
    (db().from("reengage_items") as any).select("lembrete_sent_at").eq("company_id", pick.company_id).not("lembrete_sent_at", "is", null).order("lembrete_sent_at", { ascending: false }).limit(1),
  ]);
  if ((main ?? 0) + (rem ?? 0) >= r.dailyLimit) return null;
  const last = Math.max(new Date(lastMain?.[0]?.sent_at ?? 0).getTime(), new Date(lastRem?.[0]?.lembrete_sent_at ?? 0).getTime());
  if (now.getTime() - last < r.minGapMin * 60_000) return null;
  // Algo vai para a fila principal nos próximos minutos? Deixa a principal ir primeiro.
  const { count: soon } = await (db().from("reengage_items") as any)
    .select("id", { count: "exact", head: true })
    .eq("status", "agendado")
    .lte("scheduled_for", iso(new Date(now.getTime() + r.minGapMin * 60_000)));
  if (soon) return null;

  const { data: item } = await (db().from("reengage_items") as any)
    .update({ lembrete_status: "enviado", lembrete_sent_at: iso(now), updated_at: iso(now) })
    .eq("id", pick.id)
    .is("lembrete_status", null)
    .select("*")
    .maybeSingle();
  if (!item) return null;
  const skip = async (why: string) => {
    await (db().from("reengage_items") as any).update({ lembrete_status: "pulado", lembrete_sent_at: null, error: `lembrete: ${why}` }).eq("id", item.id);
    return `lembrete pulado: ${why}`;
  };
  const { data: conv } = await (db().from("whatsapp_conversations") as any)
    .select("id, company_id, line_id, contact_phone, last_message_at, ai_pause_mode")
    .eq("id", item.conversation_id)
    .maybeSingle();
  if (!conv) return skip("conversa não encontrada");
  if (conv.last_message_at && item.sent_at && new Date(conv.last_message_at).getTime() > new Date(item.sent_at).getTime() + 5000) return skip("a conversa andou depois do envio");
  if (conv.ai_pause_mode === "manual") return skip("a equipe assumiu a conversa");
  const { data: dnc } = await (db().from("whatsapp_contacts") as any)
    .select("id").eq("company_id", conv.company_id).eq("phone_e164", conv.contact_phone).eq("do_not_contact", true).limit(1);
  if (dnc?.length) return skip("contato pediu para não ser contatado");
  const { data: line } = await (db().from("whatsapp_lines") as any).select("*").eq("id", conv.line_id).maybeSingle();
  if (!line?.is_active) return skip("linha inativa");

  const slug = (item.imoveis ?? [])[0];
  if (slug) {
    const url = `${SITE_URL}/api/foto/${slug}/1`;
    const { data: ph } = await (db().from("whatsapp_messages") as any)
      .insert({ conversation_id: conv.id, direction: "outbound", sender: "ai", text: "", message_type: "image", media_url: url, media_mime_type: "image/jpeg", status: "pending", metadata: { reengajamento: true, lembrete: true, reengage_id: item.id } })
      .select("id")
      .single();
    try {
      const sent = await sendMedia(conv.contact_phone, url, "image/jpeg", "", "foto.jpg", line.provider_instance || undefined, line.provider_token || undefined);
      await (db().from("whatsapp_messages") as any).update({ status: "sent", external_id: sent.external_id ?? null }).eq("id", ph.id);
    } catch (e) {
      await (db().from("whatsapp_messages") as any).update({ status: "failed" }).eq("id", ph.id);
      console.error("[reengage] foto do lembrete falhou", e);
    }
    await new Promise((res) => setTimeout(res, 1500 + Math.random() * 1500));
  }
  const text = humanize(String(item.lembrete));
  const { data: row } = await (db().from("whatsapp_messages") as any)
    .insert({ conversation_id: conv.id, direction: "outbound", sender: "ai", text, message_type: "text", status: "pending", metadata: { reengajamento: true, lembrete: true, reengage_id: item.id, approved_by: item.approved_by } })
    .select("id")
    .single();
  try {
    await typing(line, conv.contact_phone, text);
    const sent = await sendText(conv.contact_phone, text, line.provider_instance || undefined, line.provider_token || undefined);
    await (db().from("whatsapp_messages") as any).update({ status: "sent", external_id: sent.external_id ?? null }).eq("id", row.id);
  } catch (e) {
    await (db().from("whatsapp_messages") as any).update({ status: "failed" }).eq("id", row.id);
    await (db().from("reengage_items") as any).update({ error: `lembrete: ${String(e).slice(0, 200)}` }).eq("id", item.id);
    return `lembrete com erro: ${String(e).slice(0, 120)}`;
  }
  const at = iso(new Date());
  await (db().from("whatsapp_conversations") as any).update({ last_message_text: text.slice(0, 280), last_message_at: at, updated_at: at }).eq("id", conv.id);
  await (db().from("reengage_items") as any).update({ lembrete_message_id: row.id, lembrete_sent_at: at }).eq("id", item.id);
  return "lembrete enviado";
}

/** Marca respostas a mensagens de reengajamento (para a aba e as métricas). */
export async function markReengageReply(convId: string) {
  await (db().from("reengage_items") as any)
    .update({ replied_at: iso(new Date()), updated_at: iso(new Date()) })
    .eq("conversation_id", convId)
    .eq("status", "enviado")
    .is("replied_at", null);
}
