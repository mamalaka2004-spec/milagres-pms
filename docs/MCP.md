# Conector MCP do Milagres PMS

Permite usar o PMS de dentro do Claude, do ChatGPT e de agentes GPT, com o login de cada pessoa da equipe.

- **Endereço:** `https://<domínio do PMS>/api/mcp`
- **Transporte:** Streamable HTTP, sem estado (cada POST recebe a resposta em JSON; sem SSE).
- **Login:** OAuth 2.1 próprio do PMS (registro dinâmico de cliente, PKCE S256, refresh com rotação). A pessoa entra com o usuário do PMS e escolhe "Só consultar" ou "Consultar e fazer ações".
- **Gerenciar:** Ajustes › Conexões de IA (copiar o endereço e desconectar aplicativos).

## Como conectar

- **Claude:** Configurações › Conectores › Adicionar conector personalizado › cole o endereço.
- **ChatGPT:** Configurações › Apps e conectores › modo desenvolvedor › Criar › cole o endereço, autenticação OAuth.
- **Agentes GPT no PMS (API da OpenAI):** próximo passo. A API aceita servidores MCP remotos; falta um token de serviço (sem login interativo) para os agentes internos.

## Ferramentas

Consulta (`pms.read`): `resumo_hoje`, `listar_imoveis`, `disponibilidade`, `buscar_reservas`, `ver_reserva`, `buscar_hospede`, `calendario`, `ocupacao_receita`, `tarefas`, `conversas`, `ver_conversa`, `base_conhecimento`.

Ações (`pms.write`): `criar_reserva`, `mudar_status_reserva`, `bloquear_datas`, `remover_bloqueio`, `criar_tarefa`, `controlar_ia_conversa`, `reengajamento_periodo`, `gerar_link_pagamento`.

Airbnb via GeckoAPI (admin/gerente, consomem créditos da Gecko; fora do "ao vivo"): `airbnb_anuncio` (lê o anúncio: comodidades completas, nota, cancelamento, campos de preço), `preco_airbnb` (total do período como o hóspede vê na busca), `sincronizar_airbnb` (ação: cadastra as comodidades que faltam e grava nota/avaliações na página de vendas).

Toda ação funciona em duas etapas: sem `confirmar` devolve uma prévia e não altera nada; com `confirmar: true` executa.

## Painel visual e "ao vivo"

- **Na conversa:** todas as ferramentas apontam para o painel `ui://milagres/painel.html` (extensão MCP Apps). Claude e ChatGPT desenham o resultado em cartões e listas na paleta da Milagres (sálvia, creme, Cormorant Garamond + DM Sans), com tema claro/escuro. Prévias de ação têm botão **Confirmar**; disponibilidade tem **Reservar** (pede ao assistente para criar a reserva).
- **Ao vivo:** cada consulta traz um link `/ia/preview?t=<ferramenta>&a=<args>` que abre a mesma visão no navegador, com o login normal do PMS, atualizando a cada minuto. Os dados vêm de `/api/mcp/preview` (só ferramentas de consulta).
- O HTML fica em `src/lib/mcp/ui/painel.html` (sem dependências; incluído no deploy por `outputFileTracingIncludes`). CSP do painel: fontes do Google e o Storage do Supabase (fotos dos imóveis).
- Onde o app não mostra o painel (alguns clientes móveis), a resposta em texto continua completa e o link "ao vivo" funciona em qualquer lugar.

## Como funciona por dentro

- `src/app/api/mcp/route.ts` valida o Bearer e abre o contexto do usuário (`runWithMcpAuth`).
- `getAuthUser()` devolve o usuário do token quando a chamada vem do conector. Por isso as ações chamam as **rotas existentes** do PMS (`src/lib/mcp/internal.ts`): mesmas validações, regra de status, preço no servidor, auditoria e notificações. Nada de regra de negócio duplicada.
- Papéis: admin, gerente e equipe podem conectar; camareira não. Cada rota continua aplicando o próprio `requireRole`. Ocupação/receita, reengajamento e cobrança ficam com admin/gerente. WhatsApp respeita o acesso por linha.
- Nunca expõe Wi-Fi, senhas, códigos de acesso nem artigos restritos da base de conhecimento.
- Tokens e códigos ficam só como hash SHA-256 (`mcp_oauth_*`, migration 050). Acesso: 1 h; refresh: 30 dias, renovado a cada uso. Reuso de refresh token derruba a conexão inteira.
- Ações executadas viram `mcp.tool` em Atividade, além do registro normal da própria rota.

## Variáveis de ambiente

- `MCP_PUBLIC_URL` (opcional): origem pública usada nos metadados OAuth. Sem ela, usa `NEXT_PUBLIC_APP_URL` e depois o host da requisição.

## Testar

```bash
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP · URL: https://<pms>/api/mcp · Connect → faz o login OAuth
```
