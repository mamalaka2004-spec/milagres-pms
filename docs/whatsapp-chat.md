# WhatsApp Chat — arquitetura (Reservas + Vendas)

Visão geral de como o chat do PMS conversa com o WhatsApp via **Evolution API**.
Vale para as duas linhas (`booking`/Reservas e `sales`/Vendas).

## Linhas e instâncias

Cada linha vive em `whatsapp_lines`:

| coluna | papel |
|---|---|
| `provider` | sempre `evolution` |
| `provider_instance` | nome da instância no Evolution (ex.: `milagres_hosp_res`, `milagres`) |
| `provider_token` | **token da instância**. Se `null`, cai no env `EVOLUTION_API_KEY`. |
| `phone` | número E.164 da linha (casado no webhook de entrada) |

> A key do env só autoriza UMA instância. Para a outra, cadastre o `provider_token`
> da instância no painel **Ajustes → WhatsApp → Conexão** (não usar a key global do
> servidor compartilhado — daria acesso a instâncias de outros tenants).

## Conexão / QR (Ajustes → WhatsApp)

- `GET /api/whatsapp/lines/[id]/connection` → `{ state, connected, authorized }`.
  Com `?connect=1` retorna também `{ qr (base64), pairingCode }`.
- Helpers: `getConnectionState` / `connectInstance` em `src/lib/whatsapp/evolution.ts`.
- A UI (`whatsapp-lines-shell.tsx` → `ConnectionModal`) faz polling do estado e
  mostra o QR/código dentro do PMS; fecha sozinha ao conectar. `authorized:false`
  (HTTP 401 do Evolution) → pede o `provider_token` da instância.

## Entrada (inbound)

### Recomendado: webhook direto da Evolution (sem n8n)

`Evolution → POST /api/webhooks/evolution?secret=<EVOLUTION_WEBHOOK_SECRET>`

`EVOLUTION_WEBHOOK_SECRET` (env da Vercel) é um segredo só desta rota, para não expor o
`WHATSAPP_WEBHOOK_SECRET` que o n8n usa em outras automações. Se não existir, a rota aceita o
`WHATSAPP_WEBHOOK_SECRET`. Mínimo de 16 caracteres.

Configuração na instância (Evolution → Webhook):

| campo | valor |
|---|---|
| URL | `https://milagres-pms.vercel.app/api/webhooks/evolution?secret=<EVOLUTION_WEBHOOK_SECRET>` |
| Eventos | `MESSAGES_UPSERT`, `MESSAGES_UPDATE`, `CONNECTION_UPDATE` |
| Webhook by events | desligado |
| Base64 | desligado (a mídia é baixada pelo PMS) |

- A linha é encontrada pelo nome da instância (`provider_instance`).
- O envelope cru (`data.message`) é decodificado em `src/lib/whatsapp/decode.ts`:
  - **reação** → vai para `metadata.reactions` da mensagem original (não vira mensagem nova, não aciona a IA);
  - **apagada** → `metadata.deleted` na original; **editada** → atualiza o texto (`metadata.edited`, `original_text`);
  - **localização / contato / enquete / resposta de botão** → texto legível;
  - **figurinha** → imagem registrada, sem acionar a IA;
  - **documento com legenda, visualização única, efêmera** → desembrulhadas;
  - **álbum, votos, sincronização** → ignorados;
  - **tipo novo** → nota "tipo ainda não suportado: X", sem acionar a IA.
- `metadata.wa_type` guarda o tipo original; `metadata.wa_sent_at` a hora real do envio e
  `metadata.lag_s` o atraso até chegar no PMS (> 5 min gera `console.warn` nos logs da Vercel).
- `CONNECTION_UPDATE` registra quedas/reconexões da instância nos logs (`[evolution-webhook] conexão …`).
- `MESSAGES_UPDATE` atualiza entregue/lido (mesma lógica de `src/lib/whatsapp/status.ts`).

### Vigia da entrega (reinício automático)

A sessão da Evolution às vezes fica "conectada" mas para de entregar mensagens (elas chegam
em lotes, horas depois). `src/lib/whatsapp/watchdog.ts` reinicia a instância sozinho
(`POST /instance/restart/{instância}`, o mesmo botão Restart do painel — não pede QR):

- **reativo** (webhook): mensagens com atraso > 10 min em pelo menos 2 conversas nos últimos
  5 min → reinicia e notifica a equipe;
- **preventivo** (worker `ai-tick`, 1/min): das 7h às 23h, 30 min sem nenhuma mensagem pelo
  webhook → reinicia sem notificar.

Intervalo mínimo entre reinícios: 20 min (30 no preventivo), em `whatsapp_lines.last_restart_at`.
Só vale para linhas que receberam mensagem pelo webhook direto nas últimas 24 h.
Nos logs da Vercel: `[watchdog] instância … reiniciada: …`.

### Legado: via n8n

`Evolution (MESSAGES_UPSERT) → n8n "MILAGRES - WhatsApp Reservas - Inbound" →
POST /api/webhooks/whatsapp/inbound` (autenticado por `x-webhook-secret`).

- O nó Transform monta `{ line_phone, contact_phone, text, ... }`. Tipos que ele não conhece
  chegam como `"[mensagem não suportada]"`: o PMS grava como nota discreta, **sem notificar e
  sem acionar a IA**.
- Se mantiver o n8n, envie também `raw_message: {{$json.body.data.message}}` e
  `raw_type: {{$json.body.data.messageType}}`: com isso o PMS decodifica tudo como no webhook direto.
- Nunca deixe os dois caminhos ligados ao mesmo tempo para a mesma instância (o dedup por
  `external_id` evita duplicar, mas a mídia seria baixada duas vezes).

Os dois caminhos usam o mesmo processamento: `src/lib/whatsapp/inbound.ts` (`processInbound`).

## Saída (outbound) — envio direto via Evolution

`POST /api/whatsapp/conversations/[id]/messages` → grava a mensagem como `pending`
→ envia via `sendText`/`sendMedia` (passando `line.provider_instance` +
`line.provider_token`) → marca `sent`/`failed` + `external_id`.

### Contatos `@lid`

Muitos contatos do WhatsApp se apresentam como identificador privado `@lid`
(número grande, 14-15 dígitos) e **não expõem o telefone real**. `toEvolutionRecipient()`
detecta isso (≥14 dígitos ou sufixo `@lid`) e envia para o JID `<lid>@lid` — o
Evolution resolve para o número real e entrega.

## Mídia (imagem / vídeo / áudio / documento)

1. O composer (`src/components/chat/chat-composer.tsx`, compartilhado pelos 2 chats)
   sobe o arquivo em `POST /api/whatsapp/media` (multipart, ≤16MB) → bucket **público**
   `property-images/whatsapp/...` → retorna `{ url, mime, name }`.
2. Em seguida posta a mensagem com `media_url` (a URL **pública** é necessária para o
   Evolution baixar o arquivo ao enviar).
3. Áudio é gravado com `MediaRecorder` nativo (webm/mp4) e segue o mesmo fluxo.
4. Render das bolhas: `src/components/chat/media-content.tsx` (img / `<video>` /
   `<audio>` / chip de download para documentos).
5. Emoji: `src/components/chat/emoji-picker.tsx` (sem dependência; categorias +
   busca + recentes), embutido no `ComposerTools`.

## Arquivos-chave

- `src/lib/whatsapp/evolution.ts` — cliente Evolution (send, connection, `@lid`).
- `src/components/chat/chat-composer.tsx` — composer único (texto + mídia + áudio + emoji).
- `src/components/chat/media-content.tsx` — render de mídia nas bolhas.
- `src/app/api/whatsapp/media/route.ts` — upload de mídia do chat.
- `src/app/api/whatsapp/lines/[id]/connection/route.ts` — estado + QR.
