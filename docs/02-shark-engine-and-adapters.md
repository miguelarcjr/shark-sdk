# 2. Orquestração Multi-Canal com `SharkEngine`, Adapters e Slash Commands

Enquanto o `SharkAgent` gerencia o ciclo cognitivo de um agente, o **`SharkEngine`** (também exportado como `AgentEngine`) é o orquestrador **multi-sessão, multi-canal e multi-tenant** do `shark-sdk`.

Ele desacopla completamente o transporte de mensagens (Terminal, WhatsApp, Discord, Slack, HTTP/SSE, WebSockets) da lógica de execução agêntica.

---

## Recursos Principais do `SharkEngine`

1. **Roteamento Multi-Canal (`AgentChannelAdapter`)**: Conecte múltiplos adaptadores simultaneamente via `engine.attachAdapter(adapter)`.
2. **Isolamento Multi-Tenant por Sessão**: Cada `sessionId` (ex.: `whatsapp:5511999999999`) pode ter seu próprio diretório de workspace isolado (`setSessionWorkspace`) e seu próprio diretório de perfil/memória (`setSessionGlobalDir`), provisionando instâncias dedicadas de `MemoryStore`, `StateDB` e `CronScheduler`.
3. **Pinning Automático de Handoffs por Sessão**: Quando um agente transfere o atendimento para outro especialista via `handoff_to_agent`, o `SharkEngine` fixa o especialista naquela sessão para que as próximas mensagens do usuário continuem com ele.
4. **11 Comandos Slash Nativos + Customizados (`defineSlashCommand`)**: Intercepta comandos iniciados por `/` antes de acionar o LLM.
5. **Agendador Cron Integrado (`CronScheduler`)**: Dispara tarefas recorrentes em background e entrega o resultado diretamente na sessão/canal onde a tarefa foi agendada.

---

## Exemplo Completo: Engine Multi-Tenant + Slash Command Customizado

```typescript
import {
  SharkEngine,
  SharkAgent,
  createProviderFromConfig,
  ConsoleAdapter,
  SessionWorkspaceManager,
  defineSlashCommand,
  codingToolsPreset
} from 'shark-sdk';

const provider = createProviderFromConfig({ projectRoot: process.cwd() });

const agent = new SharkAgent({
  name: 'assistente-principal',
  provider,
  tools: codingToolsPreset()
});

// Criando um Slash Command customizado:
const deployCmd = defineSlashCommand({
  name: '/deploy',
  aliases: ['/ship'],
  description: 'Dispara o fluxo de deploy para o ambiente informado (/deploy [env])',
  execute: async ({ sessionId, args, emit }) => {
    const env = args.trim() || 'staging';
    const msg = `🚀 Pipeline de deploy iniciado para o ambiente: ${env}`;
    await emit({ type: 'log_event', sessionId, level: 'success', message: msg });
    return { handled: true, summary: msg };
  }
});

const engine = new SharkEngine({
  projectRoot: process.cwd(),
  agent,
  slashCommands: [deployCmd]
});

// Conectar adaptador de Console (ou WhatsAppAdapter)
engine.attachAdapter(new ConsoleAdapter());

// Iniciar agendador Cron em background
await engine.startScheduler();
```

---

## Catálogo dos 11 Slash Commands Nativos

Todos os canais conectados ao `SharkEngine` contam automaticamente com os seguintes comandos:

| Comando | Aliases | Descrição |
| :--- | :--- | :--- |
| `/help` | `/?` | Lista todos os comandos slash nativos e customizados registrados. |
| `/clear` | `/reset`, `/new` | Limpa a conversa atual e inicia uma sessão limpa. |
| `/compact` | — | Executa compactação manual da memória com *Tail Protection* (`ContextCompressor`). |
| `/rewind [n]` | — | Retrocede `n` turnos lógicos da conversa (padrão: `1`) e restaura os arquivos do disco via `WorkspaceCheckpointer`. |
| `/trace` | `/traces` | Exibe a árvore de spans OpenTelemetry ASCII (latência em ms e tokens) dos últimos turnos. |
| `/context` | — | Exibe a quantidade de mensagens no histórico ativo e o consumo estimado de tokens. |
| `/refine [foco]` | — | Dispara manualmente uma revisão em background do `ForkReviewAgent` (Learning Loop). |
| `/auto` | — | Alterna em tempo real a aprovação automática (`autoApprove`) de ferramentas sensíveis na sessão. |
| `/onboarding` | — | Inicia o fluxo interativo de 4 etapas para configurar `USER.md`, `SOUL.md`, skills e rotinas. |
| `/skills [nome]` | — | Lista todas as skills procedurais (`SKILL.md`) disponíveis ou inspeciona uma específica. |
| `/chat [id]` | — | Lista as sessões salvas no histórico ou alterna a sessão ativa. |

---

## Integração Nativa com WhatsApp (`WhatsAppAdapter` + `SessionWorkspaceManager`)

O `shark-sdk/adapters` inclui o `WhatsAppAdapter` e o `SessionWorkspaceManager` prontos para bots multi-usuário (ex.: usando Baileys):

```typescript
import {
  SharkEngine,
  WhatsAppAdapter,
  SessionWorkspaceManager,
  type WhatsAppTransport
} from 'shark-sdk';

const engine = new SharkEngine({ projectRoot: process.cwd() });
const workspaceManager = new SessionWorkspaceManager({
  baseDir: './workspaces'
});

const transport: WhatsAppTransport = {
  sendText: async (jid, text) => {
    await sock.sendMessage(jid, { text });
  },
  sendMedia: async (jid, filePath, mimeType, caption) => {
    // Envio de documento/imagem/áudio via Baileys
  }
};

const whatsappAdapter = new WhatsAppAdapter({ transport });
engine.attachAdapter(whatsappAdapter);

// Ao receber mensagem de um contato no WhatsApp:
const session = await workspaceManager.ensureWorkspace(remoteJid);
engine.setSessionWorkspace(`whatsapp:${remoteJid}`, session.workspaceDir);
engine.setSessionGlobalDir(`whatsapp:${remoteJid}`, session.profileDir);

await whatsappAdapter.receiveWhatsAppMessage({
  remoteJid,
  text: incomingText,
  pushName: 'Miguel'
});
```

---

## Métodos Principais do `SharkEngine`

| Método | Descrição |
| :--- | :--- |
| `attachAdapter(adapter)` | Conecta um `AgentChannelAdapter` (`ConsoleAdapter`, `WhatsAppAdapter`, WebSocket, etc.) ao barramento do engine. |
| `setSessionWorkspace(sessionId, dir)` | Define um diretório de trabalho exclusivo para a sessão informada (multi-tenant). |
| `setSessionGlobalDir(sessionId, dir)` | Define um diretório de perfil/memória (`MEMORY.md`, `USER.md`, `SOUL.md`, `state.db`) exclusivo para a sessão. |
| `registerSlashCommand(cmd)` | Registra dinamicamente um novo comando slash em tempo de execução. |
| `abortCurrentTurn(sessionId?)` | Cancela imediatamente a execução do turno ativo via `AbortController`. |
| `resetSessionConversation(sessionId?)` | Limpa o histórico da sessão e redefine o agente ativo para o agente raiz. |
| `startScheduler()` / `stopScheduler()` | Inicia ou para o loop de execução do `CronScheduler` em background. |
