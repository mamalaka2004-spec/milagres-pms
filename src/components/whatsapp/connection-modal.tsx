"use client";

/**
 * Conexão de uma linha de WhatsApp (Evolution ou uazapi): status, QR para conectar, e —
 * com o número conectado — "Reiniciar conexão" (só Evolution), "Desconectar número" e,
 * na uazapi, "Ligar recebimento no PMS" (webhook da instância). Usado em Ajustes →
 * WhatsApp e no topo das Conversas, para quem tem acesso à linha.
 */
import { useEffect, useRef, useState } from "react";
import { AlertCircle, Camera, Check, Inbox, KeyRound, Loader2, Phone, RefreshCw, RotateCw, Unplug, UserRound, X } from "lucide-react";
import { cn } from "@/lib/utils/cn";
import { CopyButton } from "@/components/shared/copy-button";
import type { Database } from "@/types/database";

type LineRow = Database["public"]["Tables"]["whatsapp_lines"]["Row"];

interface ApiResp<T> { success: boolean; data?: T; error?: string }

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, init);
  const json = (await res.json()) as ApiResp<T>;
  if (!json.success) throw new Error(json.error || `HTTP ${res.status}`);
  return json.data as T;
}

export interface ConnStatus {
  authorized: boolean;
  connected: boolean;
  state: string; // open | connecting | close | unauthorized | unknown
  qr?: string | null;
  pairingCode?: string | null;
  provider?: string;
  /** uazapi: o webhook da instância aponta para o PMS? */
  webhook?: { active: boolean; current: string | null; target: string; error?: boolean };
  /** uazapi: nome e foto atuais do perfil do WhatsApp. */
  profile?: { name: string | null; picUrl: string | null };
}

/** Corta a imagem no centro (quadrada), reduz para 640 px e devolve JPEG em data URL. */
async function toSquareJpeg(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error("Não consegui abrir essa imagem"));
      i.src = url;
    });
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const out = Math.min(640, side);
    const canvas = document.createElement("canvas");
    canvas.width = out;
    canvas.height = out;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Seu navegador não conseguiu preparar a foto");
    ctx.drawImage(img, (img.naturalWidth - side) / 2, (img.naturalHeight - side) / 2, side, side, 0, 0, out, out);
    return canvas.toDataURL("image/jpeg", 0.9);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Nome e foto do perfil do WhatsApp (linhas da uazapi). */
function ProfileEditor({ lineId, profile, onSaved }: {
  lineId: string;
  profile: { name: string | null; picUrl: string | null };
  onSaved: (p: { name: string | null; picUrl: string | null }, msg: string) => void;
}) {
  const [name, setName] = useState(profile.name ?? "");
  const [busy, setBusy] = useState<"name" | "photo" | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const save = async (payload: { name?: string; image?: string }, kind: "name" | "photo") => {
    setBusy(kind);
    setErr(null);
    try {
      const r = await api<{ profile: { name: string | null; picUrl: string | null } }>(`/api/whatsapp/lines/${lineId}/connection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "profile", ...payload }),
      });
      onSaved(r.profile, kind === "name" ? "Nome do perfil atualizado no WhatsApp." : "Foto do perfil atualizada no WhatsApp.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha ao atualizar o perfil");
      if (kind === "photo") setPreview(null);
    } finally {
      setBusy(null);
    }
  };

  const onFile = async (f: File | undefined) => {
    if (!f) return;
    setErr(null);
    try {
      const dataUrl = await toSquareJpeg(f);
      setPreview(dataUrl);
      await save({ image: dataUrl }, "photo");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Não consegui usar essa imagem");
    } finally {
      if (fileRef.current) fileRef.current.value = "";
    }
  };

  const pic = preview || profile.picUrl;
  const nameChanged = name.trim() !== (profile.name ?? "").trim() && name.trim().length > 0;

  return (
    <div className="border border-gray-100 rounded-lg p-3 space-y-3">
      <div className="text-xs font-semibold text-gray-700">Perfil do WhatsApp</div>
      <div className="flex items-center gap-3">
        <div className="relative w-16 h-16 rounded-full overflow-hidden bg-gray-100 shrink-0 flex items-center justify-center">
          {pic ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={pic} alt="Foto do perfil" className="w-full h-full object-cover" />
          ) : (
            <UserRound size={28} className="text-gray-400" aria-hidden="true" />
          )}
          {busy === "photo" && (
            <div className="absolute inset-0 bg-white/60 flex items-center justify-center">
              <Loader2 size={18} className="animate-spin text-brand-600" aria-hidden="true" />
            </div>
          )}
        </div>
        <div className="flex-1 min-w-0 space-y-1">
          <button
            type="button"
            onClick={() => fileRef.current?.click()}
            disabled={busy !== null}
            className="border border-gray-200 hover:bg-gray-50 disabled:opacity-50 text-gray-700 px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors duration-200"
          >
            <Camera size={13} aria-hidden="true" /> Trocar foto
          </button>
          <p className="text-[11px] text-gray-400 leading-snug">JPG ou PNG. O WhatsApp mostra em círculo: deixe o logo ou o rosto no centro.</p>
          <input
            ref={fileRef}
            type="file"
            accept="image/jpeg,image/png"
            className="hidden"
            onChange={(e) => onFile(e.target.files?.[0])}
          />
        </div>
      </div>
      <div className="flex gap-2">
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          maxLength={25}
          placeholder="Nome do perfil"
          aria-label="Nome do perfil do WhatsApp"
          className="flex-1 min-w-0 border border-gray-200 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-brand-400/40"
        />
        <button
          type="button"
          onClick={() => save({ name: name.trim() }, "name")}
          disabled={!nameChanged || busy !== null}
          className="bg-brand-500 hover:bg-brand-600 disabled:bg-gray-300 text-white px-3 py-2 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors duration-200"
        >
          {busy === "name" && <Loader2 size={12} className="animate-spin" aria-hidden="true" />} Salvar
        </button>
      </div>
      {err && (
        <div className="text-xs text-red-600 flex items-start gap-1.5">
          <AlertCircle size={13} className="shrink-0 mt-0.5" aria-hidden="true" /> {err}
        </div>
      )}
    </div>
  );
}

/** Linhas que o PMS sabe conectar (Evolution com instância, ou uazapi). */
export function canManageConnection(line: Pick<LineRow, "provider" | "provider_instance">): boolean {
  return (line.provider === "evolution" && !!line.provider_instance) || line.provider === "uazapi";
}

export const STATE_UI: Record<string, { label: string; dot: string; text: string }> = {
  open: { label: "Conectado", dot: "bg-emerald-500", text: "text-emerald-700" },
  connecting: { label: "Conectando", dot: "bg-amber-400 animate-pulse", text: "text-amber-700" },
  close: { label: "Desconectado", dot: "bg-rose-500", text: "text-rose-700" },
  unauthorized: { label: "Token ausente", dot: "bg-amber-400", text: "text-amber-700" },
  unknown: { label: "—", dot: "bg-gray-300", text: "text-gray-400" },
};


export function ConnectionModal({ line, onClose, onChanged }: { line: LineRow; onClose: () => void; onChanged: () => void }) {
  const [status, setStatus] = useState<ConnStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [token, setToken] = useState("");
  const [savingToken, setSavingToken] = useState(false);
  const [action, setAction] = useState<"restart" | "logout" | null>(null);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [hooking, setHooking] = useState(false);
  const [hookConflict, setHookConflict] = useState<string | null>(null);
  const isUaz = line.provider === "uazapi";
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const qrRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const clearTimers = () => {
    if (pollRef.current) clearInterval(pollRef.current);
    if (qrRef.current) clearInterval(qrRef.current);
    pollRef.current = null;
    qrRef.current = null;
  };

  // Fetch state (and optionally a fresh QR). Keeps the existing QR if this call didn't return one.
  const load = async (connect: boolean) => {
    const data = await api<ConnStatus>(`/api/whatsapp/lines/${line.id}/connection${connect ? "?connect=1" : ""}`);
    setStatus((prev) => ({
      ...data,
      qr: data.qr ?? (connect ? null : prev?.qr ?? null),
      pairingCode: data.pairingCode ?? (connect ? null : prev?.pairingCode ?? null),
    }));
    if (data.connected) {
      clearTimers();
      onChanged();
    }
    return data;
  };

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const first = await load(true);
        if (cancelled) return;
        if (!first.connected && first.authorized) {
          // Poll state every 4s; refresh the QR every 24s (it expires).
          pollRef.current = setInterval(() => { load(false).catch(() => {}); }, 4000);
          qrRef.current = setInterval(() => { load(true).catch(() => {}); }, 24000);
        }
      } catch (e) {
        if (!cancelled) setErr(e instanceof Error ? e.message : "Falha ao consultar conexão");
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; clearTimers(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [line.id]);

  const manualRefresh = async () => {
    setRefreshing(true);
    setErr(null);
    try { await load(true); } catch (e) { setErr(e instanceof Error ? e.message : "Falha"); }
    finally { setRefreshing(false); }
  };

  const saveToken = async () => {
    if (!token.trim()) return;
    setSavingToken(true);
    setErr(null);
    try {
      await api(`/api/whatsapp/lines/${line.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider_token: token.trim() }),
      });
      onChanged();
      await load(true);
      // restart polling now that we're (hopefully) authorized
      clearTimers();
      pollRef.current = setInterval(() => { load(false).catch(() => {}); }, 4000);
      qrRef.current = setInterval(() => { load(true).catch(() => {}); }, 24000);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha ao salvar token");
    } finally {
      setSavingToken(false);
    }
  };

  const startPolling = () => {
    clearTimers();
    pollRef.current = setInterval(() => { load(false).catch(() => {}); }, 4000);
    qrRef.current = setInterval(() => { load(true).catch(() => {}); }, 24000);
  };

  const runAction = async (kind: "restart" | "logout") => {
    setAction(kind);
    setErr(null);
    setNotice(null);
    try {
      await api(`/api/whatsapp/lines/${line.id}/connection`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: kind }),
      });
      if (kind === "restart") {
        setNotice("Conexão reiniciada. Se havia mensagens presas, elas devem chegar em instantes.");
        setTimeout(() => { load(false).catch(() => {}); }, 4000);
      } else {
        setConfirmLogout(false);
        setNotice("Número desconectado. Escaneie o novo QR com o celular para conectar de novo.");
        setStatus((prev) => (prev ? { ...prev, connected: false, state: "close", qr: null } : prev));
        await new Promise((r) => setTimeout(r, 2500));
        await load(true);
        startPolling();
      }
      onChanged();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha");
    } finally {
      setAction(null);
    }
  };

  const enableWebhook = async (force = false) => {
    setHooking(true);
    setErr(null);
    setNotice(null);
    try {
      const r = await api<{ ok: boolean; conflict?: boolean; current?: string; webhook?: ConnStatus["webhook"] }>(
        `/api/whatsapp/lines/${line.id}/connection`,
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ action: "webhook", force }) },
      );
      if (r.conflict) {
        setHookConflict(r.current || "outro endereço");
        return;
      }
      setHookConflict(null);
      setStatus((prev) => (prev ? { ...prev, webhook: r.webhook } : prev));
      setNotice(r.webhook?.active ? "Recebimento ligado: as mensagens deste número passam a entrar no PMS." : "Pedido enviado, mas a uazapi não confirmou. Toque de novo em instantes.");
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Falha ao ligar o recebimento");
    } finally {
      setHooking(false);
    }
  };

  const connected = status?.connected;
  const unauthorized = status?.state === "unauthorized" || status?.authorized === false;

  return (
    <Modal onClose={() => { clearTimers(); onClose(); }} title={`Conexão · ${line.label}`}>
      <div className="space-y-4">
        <div className="text-xs text-gray-500 flex items-center gap-1.5">
          <Phone size={11} aria-hidden="true" /> {line.phone}
          <span className="text-gray-300">·</span>
          <span className="font-mono text-[11px]">{line.provider_instance}</span>
        </div>

        {loading ? (
          <div className="py-10 flex justify-center text-gray-400"><Loader2 className="animate-spin" size={18} /></div>
        ) : connected ? (
          <div className="space-y-3">
          <div className="bg-emerald-50 border border-emerald-100 rounded-lg p-5 text-center space-y-1">
            <div className="w-10 h-10 rounded-full bg-emerald-500 text-white flex items-center justify-center mx-auto">
              <Check size={20} aria-hidden="true" />
            </div>
            <div className="font-semibold text-emerald-800 text-sm">Número conectado</div>
            <div className="text-xs text-emerald-600">A linha está ativa e pronta para enviar/receber.</div>
          </div>
          {isUaz && status?.profile && (
            <ProfileEditor
              lineId={line.id}
              profile={status.profile}
              onSaved={(p, msg) => {
                setStatus((prev) => (prev ? { ...prev, profile: p } : prev));
                setNotice(msg);
              }}
            />
          )}
          {isUaz && status?.webhook && (
            status.webhook.active ? (
              <div className="text-xs text-emerald-700 bg-emerald-50/60 border border-emerald-100 rounded-lg p-2.5 flex items-center gap-2">
                <Inbox size={14} className="shrink-0" aria-hidden="true" /> Recebimento no PMS ligado: as mensagens deste número entram nas Conversas.
              </div>
            ) : hookConflict ? (
              <div className="border border-amber-200 bg-amber-50 rounded-lg p-3 space-y-2">
                <p className="text-xs text-amber-900">
                  Hoje este número entrega as mensagens para outro sistema:
                  <span className="block font-mono text-[11px] break-all mt-1 text-amber-800">{hookConflict}</span>
                  Se trocar para o PMS, esse outro sistema para de receber as mensagens deste número.
                </p>
                <div className="flex justify-end gap-2">
                  <button onClick={() => setHookConflict(null)} disabled={hooking} className="px-3 py-1.5 text-xs rounded-lg text-gray-600 hover:bg-white transition-colors duration-200">
                    Cancelar
                  </button>
                  <button
                    onClick={() => enableWebhook(true)}
                    disabled={hooking}
                    className="bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors duration-200"
                  >
                    {hooking && <Loader2 size={12} className="animate-spin" aria-hidden="true" />} Sim, trocar para o PMS
                  </button>
                </div>
              </div>
            ) : (
              <div className="border border-amber-200 bg-amber-50 rounded-lg p-3 space-y-2">
                <p className="text-xs text-amber-900 flex items-start gap-2">
                  <Inbox size={14} className="shrink-0 mt-0.5" aria-hidden="true" />
                  {status.webhook.error
                    ? "Não consegui conferir se as mensagens deste número chegam no PMS."
                    : "As mensagens deste número ainda não chegam no PMS."}
                </p>
                <button
                  onClick={() => enableWebhook(false)}
                  disabled={hooking}
                  className="w-full bg-brand-500 hover:bg-brand-600 disabled:bg-gray-300 text-white px-3 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
                >
                  {hooking ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <Inbox size={13} aria-hidden="true" />} Ligar recebimento no PMS
                </button>
              </div>
            )
          )}
          {!confirmLogout ? (
            <div className={cn("grid grid-cols-1 gap-2", !isUaz && "sm:grid-cols-2")}>
              {!isUaz && <button
                onClick={() => runAction("restart")}
                disabled={action !== null}
                className="border border-gray-200 hover:bg-gray-50 disabled:opacity-50 text-gray-700 px-3 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
                title="Refaz a conexão sem desconectar o número (destrava mensagens que não estão chegando)"
              >
                {action === "restart" ? <Loader2 size={13} className="animate-spin" aria-hidden="true" /> : <RotateCw size={13} aria-hidden="true" />}
                Reiniciar conexão
              </button>}
              <button
                onClick={() => setConfirmLogout(true)}
                disabled={action !== null}
                className="border border-rose-200 hover:bg-rose-50 disabled:opacity-50 text-rose-700 px-3 py-2 rounded-lg text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-300/40"
              >
                <Unplug size={13} aria-hidden="true" /> Desconectar número
              </button>
            </div>
          ) : (
            <div className="border border-rose-200 bg-rose-50 rounded-lg p-3 space-y-2">
              <p className="text-xs text-rose-800">
                Isso desconecta o WhatsApp do PMS: a IA e a equipe param de receber e enviar por aqui até alguém
                escanear o novo QR com o celular do número. As mensagens que chegarem nesse meio-tempo ficam guardadas
                no WhatsApp e entram quando reconectar.
              </p>
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setConfirmLogout(false)}
                  disabled={action !== null}
                  className="px-3 py-1.5 text-xs rounded-lg text-gray-600 hover:bg-white transition-colors duration-200"
                >
                  Cancelar
                </button>
                <button
                  onClick={() => runAction("logout")}
                  disabled={action !== null}
                  className="bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white px-3 py-1.5 rounded-lg text-xs font-semibold flex items-center gap-1.5 transition-colors duration-200"
                >
                  {action === "logout" && <Loader2 size={12} className="animate-spin" aria-hidden="true" />} Sim, desconectar
                </button>
              </div>
            </div>
          )}
          </div>
        ) : unauthorized ? (
          <div className="space-y-3">
            <div className="text-xs text-gray-600 bg-amber-50 border border-amber-100 rounded p-2.5 flex items-start gap-2">
              <KeyRound size={14} className="text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
              {isUaz ? (
                <span>
                  Cole o <strong>token da instância {line.provider_instance || ""}</strong> da uazapi (no painel da uazapi →
                  toque na instância → <em>Token</em>) para conectar pelo PMS. Ele fica guardado só no PMS.
                </span>
              ) : (
                <span>
                  A chave atual não autoriza a instância <strong>{line.provider_instance}</strong>. Cole o
                  <strong> token desta instância</strong> (no Evolution Manager → instância → <em>API Key / token</em>) para
                  conectar pelo PMS.
                </span>
              )}
            </div>
            <Field label={isUaz ? "Token da instância (uazapi)" : "Token da instância (Evolution)"}>
              <input
                value={token}
                onChange={(e) => setToken(e.target.value)}
                className="input"
                placeholder="cole o token aqui"
                autoComplete="off"
              />
            </Field>
            <div className="flex justify-end">
              <button
                onClick={saveToken}
                disabled={savingToken || !token.trim()}
                className="bg-brand-500 hover:bg-brand-600 disabled:bg-gray-300 text-white px-4 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
              >
                {savingToken && <Loader2 className="animate-spin" size={14} aria-hidden="true" />} Salvar e conectar
              </button>
            </div>
          </div>
        ) : (
          <div className="space-y-3">
            {status?.pairingCode && (
              <div className="rounded-lg border border-brand-200 bg-brand-50/60 p-3 text-center space-y-1.5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-brand-700">Está no mesmo celular do número?</div>
                <div className="inline-flex items-center gap-1 font-mono text-xl font-bold tracking-[0.2em] text-gray-900">
                  {status.pairingCode}
                  <CopyButton text={status.pairingCode} label="Copiar código" />
                </div>
                <p className="text-[11px] text-gray-600">
                  WhatsApp → <strong>Aparelhos conectados</strong> → <strong>Conectar um aparelho</strong> →{" "}
                  <strong>Conectar com número de telefone</strong> e digite o código.
                </p>
              </div>
            )}
            <p className="text-xs text-gray-500 text-center">
              {status?.pairingCode ? "Ou, de outro aparelho: " : ""}abra o WhatsApp no celular → <strong>Aparelhos conectados</strong> → <strong>Conectar um aparelho</strong> e escaneie o QR.
            </p>
            <div className="flex justify-center">
              {status?.qr ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={status.qr} alt="QR code para conectar o WhatsApp" className="w-48 h-48 sm:w-56 sm:h-56 rounded-lg border border-gray-200" />
              ) : (
                <div className="w-56 h-56 rounded-lg border border-dashed border-gray-300 flex items-center justify-center text-gray-400 text-xs text-center p-4">
                  Gerando QR… se não aparecer, toque em "Atualizar QR".
                </div>
              )}
            </div>
            <div className="flex items-center justify-center gap-1.5 text-[11px] text-gray-400">
              <Loader2 size={11} className="animate-spin" aria-hidden="true" /> aguardando leitura… atualiza sozinho
            </div>
          </div>
        )}

        {notice && <div className="text-xs text-emerald-700 bg-emerald-50 rounded p-2">{notice}</div>}
        {err && <div className="text-xs text-red-500 flex items-center gap-1"><AlertCircle size={12} /> {err}</div>}

        <div className="flex justify-end gap-2 pt-2">
          <button onClick={() => { clearTimers(); onClose(); }} className="px-3 py-2 text-sm rounded-lg text-gray-600 hover:bg-gray-50 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40">
            Fechar
          </button>
          {!connected && !unauthorized && (
            <button
              onClick={manualRefresh}
              disabled={refreshing}
              className="bg-white border border-brand-200 text-brand-700 hover:bg-brand-50 disabled:opacity-50 px-4 py-2 rounded-lg text-sm font-semibold flex items-center gap-1.5 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
            >
              <RefreshCw size={14} className={refreshing ? "animate-spin" : ""} aria-hidden="true" /> Atualizar QR
            </button>
          )}
        </div>
      </div>
      <style jsx>{`.input { width: 100%; padding: 0.5rem 0.75rem; font-size: 0.875rem; border-radius: 0.5rem; border: 1px solid rgb(229,231,235); transition: border-color 0.2s, box-shadow 0.2s; }
       .input:focus { outline: none; border-color: rgb(107,127,94); box-shadow: 0 0 0 3px rgba(107,127,94,0.15); }`}</style>
    </Modal>
  );
}

function Modal({ onClose, title, children }: { onClose: () => void; title: string; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4 bg-black/40 backdrop-blur-sm">
      <div className="bg-white rounded-t-2xl sm:rounded-xl shadow-xl w-full sm:max-w-md max-h-[92dvh] flex flex-col pb-[env(safe-area-inset-bottom)]">
        <div className="px-4 py-3 border-b border-gray-100 flex items-center justify-between">
          <h3 className="font-semibold text-sm text-gray-900">{title}</h3>
          <button onClick={onClose} aria-label="Fechar" className="text-gray-400 hover:text-gray-600 p-1 rounded hover:bg-gray-100 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40">
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className="p-4 overflow-y-auto">{children}</div>
      </div>
    </div>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <label className="text-[11px] text-gray-500 uppercase tracking-wider font-semibold">{label}</label>
      {children}
    </div>
  );
}

/** Indicador de conexão para o topo das Conversas: ponto colorido + abre o modal. */
export function ConnectionPill({ line }: { line: LineRow }) {
  const [status, setStatus] = useState<ConnStatus | null>(null);
  const [open, setOpen] = useState(false);
  const usable = canManageConnection(line);

  const refresh = async () => {
    try {
      setStatus(await api<ConnStatus>(`/api/whatsapp/lines/${line.id}/connection`));
    } catch {
      setStatus({ authorized: false, connected: false, state: "unknown" });
    }
  };

  useEffect(() => {
    if (!usable) return;
    refresh();
    const t = setInterval(refresh, 60_000);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [line.id, usable]);

  if (!usable) return null;
  const ui = STATE_UI[status?.state || "unknown"] || STATE_UI.unknown;
  return (
    <>
      <button
        onClick={() => setOpen(true)}
        title="Conexão do WhatsApp: status, desconectar ou conectar por QR"
        className="ml-auto shrink-0 inline-flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border border-gray-200 bg-white hover:bg-gray-50 transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-400/40"
      >
        <span className={cn("inline-block w-2 h-2 rounded-full", ui.dot)} />
        <span className={ui.text}>{status ? (ui.label === "—" ? "Conexão" : ui.label) : "Conexão"}</span>
      </button>
      {open && <ConnectionModal line={line} onClose={() => { setOpen(false); refresh(); }} onChanged={refresh} />}
    </>
  );
}
