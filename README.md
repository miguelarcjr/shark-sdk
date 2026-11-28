# `shark-sdk` — Shark AI Headless Agent & Multi-Channel Engine SDK

SDK oficial 100% Headless do **Shark AI** para construção de agentes autônomos de engenharia de software, bots multi-canal (WhatsApp, CLI, WebSockets, Slack) e fluxos multi-agentes em TypeScript/Node.js (`>=22.0.0`).

> 📚 **Documentação Completa**: Consulte a pasta [`./docs/index.md`](./docs/index.md) para os guias detalhados de arquitetura, API do `SharkAgent`, `SharkEngine`, Tools & MCP, Lifecycle Hooks, Handoffs, Memória SQLite FTS5 e Observabilidade OpenTelemetry.

---

## 📦 Subpath Exports Modulares

| Subpath | Conteúdo Principal |
| :--- | :--- |
| `shark-sdk` | `SharkAgent`, `SharkEngine` (`AgentEngine`), `defineTool`, `ToolRegistry`, `codingToolsPreset`, `defineHook`, `HooksManager`, `WorkspaceCheckpointer`, `SharkTracer`, `JsonlTraceExporter`, `OtlpHttpSpanExporter`, `defineSlashCommand`, `SlashCommandRegistry`, `SubagentManager`, `ForkReviewAgent`, `StackSpotProvider`, `OpenAICompatibleProvider`, `loadSharkConfig`, `createProviderFromConfig`, `createFileLogger` |
| `shark-sdk/tools` | `defineTool`, `ToolRegistry`, `codingToolsPreset`, `AnchorStateManager`, `ProcessManager`, `SkillManager`, `IgnoreFilterManager` |
| `shark-sdk/memory` | `StateDB` (`node:sqlite` + FTS5 + WAL), `MemoryStore` (`MEMORY.md`, `USER.md`, `SOUL.md`), `HistoryManager`, `ContextCompressor`, `WorkspaceCheckpointer` |
| `shark-sdk/cron` | `CronScheduler`, `CronExecutor`, `CronStorage`, `CronToolHandler`, `CronDeliveryMirror`, `createCronTool` |
| `shark-sdk/mcp` | `McpManager`, `BridgeToolsManager`, `ToolCatalogSearch`, `generateTieredManifest`, `createMcpBridgeTools` |
| `shark-sdk/adapters` | `AgentChannelAdapter`, `ConsoleAdapter` (`CliAdapter`), `WhatsAppAdapter`, `SessionWorkspaceManager`, `splitWhatsAppMessage` |
| `shark-sdk/worker` | Worker entrypoint (`subagent-worker`) para subagentes em processos isolados (`isolation: 'process'`) |

---

## 🚀 Uso Rápido

### 1. API Moderna (`SharkAgent.run` / `SharkAgent.stream`)

```ts
import { SharkAgent, createProviderFromConfig } from 'shark-sdk';
import { codingToolsPreset } from 'shark-sdk/tools';

const provider = createProviderFromConfig({ projectRoot: process.cwd() });

const agent = new SharkAgent({
  name: 'reviewer',
  provider,
  tools: codingToolsPreset({
    only: ['read_file', 'list_files', 'search_code', 'search_file']
  }),
  autoApprove: true
});

for await (const event of agent.stream('Analise a arquitetura deste projeto')) {
  if (event.type === 'turn_completed') {
    console.log(event.summary);
  }
}
```

### 2. Criando Tools Customizadas (`defineTool`) e Desativando Tools Nativas (`exclude` / `only`)

O `ToolRegistry` compila automaticamente um JSON Schema estrito (`anyOf` discriminado por tool) e monta o System Prompt dinâmico injetando apenas os guias das ferramentas ativas:

```ts
import { z } from 'zod';
import { SharkAgent, defineTool, codingToolsPreset } from 'shark-sdk';

const consultarPedidoTool = defineTool({
  name: 'consultar_pedido',
  description: 'Busca o status de um pedido pelo código.',
  schema: z.object({
    pedidoId: z.string(),
    incluirItens: z.boolean()
  }),
  execute: async ({ pedidoId }) => `Pedido ${pedidoId}: Em transporte`
});

const tools = [
  ...codingToolsPreset({
    exclude: ['run_command', 'process', 'delete_file']
  }),
  consultarPedidoTool
];
```

### 3. Slash Commands Nativos e Customizados (`SharkEngine` + `defineSlashCommand`)

O `SharkEngine` inclui 10 comandos nativos (`/help`, `/clear`, `/compact`, `/rewind`, `/context`, `/refine`, `/auto`, `/onboarding`, `/skills`, `/chat`) e permite registrar novos comandos via `defineSlashCommand`:

```ts
import { SharkEngine, defineSlashCommand, ConsoleAdapter } from 'shark-sdk';

const deployCmd = defineSlashCommand({
  name: '/deploy',
  description: 'Inicia pipeline de deploy',
  execute: async ({ args }) => ({
    handled: true,
    summary: `Deploy agendado para ${args || 'staging'}`
  })
});

const engine = new SharkEngine({
  projectRoot: process.cwd(),
  slashCommands: [deployCmd]
});

engine.attachAdapter(new ConsoleAdapter());
```

### 4. Lifecycle Hooks (`hooks.json` & `defineHook`)

Suporta todos os 6 eventos de ciclo de vida (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`) tanto via arquivos declarativos (`.shark/hooks.json`, `.agents/hooks.json`, `~/.shark/hooks.json`) quanto programaticamente via `defineHook`:

```ts
import { SharkAgent, defineHook } from 'shark-sdk';

const safetyHook = defineHook({
  name: 'command-guard',
  PreToolUse: [
    {
      matcher: 'run_command|delete_file',
      hooks: [
        {
          type: 'function',
          handler: async ({ toolCall }) => {
            if (String(toolCall.args.command).includes('rm -rf')) {
              return { decision: 'deny', reason: 'Comando rm -rf bloqueado.' };
            }
            return { decision: 'allow' };
          }
        }
      ]
    }
  ],
  Stop: [
    {
      type: 'function',
      handler: async ({ continuationActive }) => {
        if (!continuationActive) {
          return { decision: 'continue', reason: 'Valide os testes antes de encerrar.' };
        }
        return { decision: 'stop' };
      }
    }
  ]
});
```

### 5. Peer-to-Peer Agent Handoffs (`handoffs`), Checkpointing (`/rewind`) e OpenTelemetry (`SharkTracer`)

- **Handoffs Diretos (`handoff_to_agent`)**: Passe `handoffs: [securityAgent, dbAgent]` no `SharkAgent` para permitir transferência direta de controle da sessão entre especialistas.
- **Time-Travel File Checkpointing (`WorkspaceCheckpointer`)**: O método `await agent.rewind(sessionId, turns)` (e o comando `/rewind [n]`) reverte tanto as mensagens da conversa quanto os arquivos modificados/criados/excluídos no disco.
- **OpenTelemetry Spans & Métricas (`SharkTracer`)**: Cada turno retorna `result.usage` (`inputTokens`, `outputTokens`, `totalTokens`, `llmCalls`, `toolCalls`, `durationMs`) e exporta spans hierárquicos para `.shark/traces.jsonl` (`JsonlTraceExporter`) ou coletores OTLP (`OtlpHttpSpanExporter`).

