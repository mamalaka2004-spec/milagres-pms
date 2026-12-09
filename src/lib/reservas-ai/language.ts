/**
 * Idioma provável de um contato pelo DDI do WhatsApp. É só o ponto de partida: se a pessoa
 * já escreveu em outro idioma na conversa, vale o da conversa.
 */
const ES = ["34", "52", "54", "56", "57", "51", "58", "593", "591", "595", "598", "506", "507", "502", "503", "504", "505", "53", "1809", "1829", "1849"];
const EN = ["1", "44", "61", "64", "353", "27", "65", "91", "971"];
const PT = ["55", "351", "244", "258", "238"];
const OTHER: Record<string, string> = { "39": "it", "33": "fr", "49": "de", "43": "de", "31": "nl", "32": "fr", "972": "he", "81": "ja", "86": "zh", "82": "ko" };

export type Lang = { code: string; name: string };
const NAMES: Record<string, string> = { pt: "português do Brasil", "pt-PT": "português de Portugal", es: "espanhol", en: "inglês", it: "italiano", fr: "francês", de: "alemão", nl: "inglês", he: "inglês", ja: "inglês", zh: "inglês", ko: "inglês" };

export function langFromPhone(phone: string | null | undefined): Lang {
  const d = (phone ?? "").replace(/\D/g, "");
  const has = (list: string[]) => list.filter((c) => d.startsWith(c)).sort((a, b) => b.length - a.length)[0];
  // Do mais específico para o mais geral (ex.: 1809 antes de 1).
  const es = has(ES), en = has(EN), pt = has(PT);
  const other = Object.keys(OTHER).filter((c) => d.startsWith(c)).sort((a, b) => b.length - a.length)[0];
  const best = [es && { c: es, l: "es" }, en && { c: en, l: "en" }, pt && { c: pt, l: pt === "55" ? "pt" : "pt-PT" }, other && { c: other, l: OTHER[other] }]
    .filter(Boolean)
    .sort((a, b) => (b as { c: string }).c.length - (a as { c: string }).c.length)[0] as { c: string; l: string } | undefined;
  const code = best?.l ?? (d.length === 12 || d.length === 13 ? "pt" : "pt");
  return { code, name: NAMES[code] ?? "português do Brasil" };
}

/** Linha para o prompt: idioma da conversa primeiro; sem conversa, o do DDI. */
export function langHint(phone: string | null | undefined): string {
  const l = langFromPhone(phone);
  return l.code === "pt"
    ? "Idioma: escreva em português do Brasil, a não ser que a pessoa tenha escrito em outro idioma na conversa (aí use o dela)."
    : `Idioma: o número é de fora do Brasil (DDI indica ${l.name}). Se a pessoa já escreveu na conversa, use o idioma dela; se não há conversa, escreva em ${l.name}.`;
}
