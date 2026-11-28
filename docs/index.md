# Documentação Oficial — `shark-sdk`

Bem-vindo à documentação completa do **`shark-sdk`**, o framework **100% Headless de Desenvolvimento e Orquestração Multi-Agente (SDK/ADK)** em TypeScript/Node.js.

O `shark-sdk` foi projetado para permitir que você construa desde agentes autônomos minimalistas em scripts de 10 linhas até plataformas multi-inquilino (multi-tenant) conectadas ao WhatsApp, Slack, Discord, APIs HTTP ou CLIs interativas — sem nenhuma dependência de interface gráfica ou terminal acoplada ao núcleo.

---

## Sumário da Documentação

1. [**Guia do `SharkAgent` (API Direta & Time-Travel)**](./01-shark-agent.md)
   - Instanciação, `agent.run()`, `agent.stream()`, eventos em tempo real, aprovações HITL programáticas, Slash Commands embutidos e Time-Travel File Checkpointing (`agent.rewind()`).
2. [**Orquestração Multi-Canal (`SharkEngine` & Adapters)**](./02-shark-engine-and-adapters.md)
   - Roteamento multi-sessão, isolamento multi-tenant de workspaces (`SessionWorkspaceManager`), `ChannelAdapter` (`ConsoleAdapter`, `WhatsAppAdapter`), aprovações por chat e agendador Cron.
3. [**Ferramentas (`defineTool`), `codingToolsPreset` e MCP**](./03-tools-and-mcp.md)
   - Criação de tools tipadas com Zod, catálogo completo das 21 ferramentas nativas, filtragem (`include`/`exclude` por perfil de segurança) e integração com servidores Model Context Protocol (MCP).
4. [**Lifecycle Hooks (6 Eventos) & Handoffs Peer-to-Peer**](./04-hooks-and-handoffs.md)
   - Interceptação determinística com `defineHook()` e `hooks.json` (`SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `PostInvocation`, `Stop`), transferência direta entre especialistas (`handoff_to_agent`) e subagentes em Worker Threads (`delegate_to_subagent`).
5. [**Memória Híbrida (SQLite FTS5 + Markdown), Contexto e Skills**](./05-memory-and-context.md)
   - Banco unificado `.shark/state.db` (WAL + FTS5 BM25), `MEMORY.md` / `USER.md` / `SOUL.md`, compactação automática de janela de contexto (`ContextCompactor`) e carregamento progressivo de Skills (`SKILL.md`).
6. [**Observabilidade (OpenTelemetry `SharkTracer` & Logs) e Providers LLM**](./06-observability-and-providers.md)
   - Rastreamento de spans OpenTelemetry (`.shark/traces.jsonl` e OTLP HTTP para Jaeger/Grafana/Phoenix), leitura via `/trace` e `SharkTracer.formatTraceTree()`, logs estruturados em `.shark/shark-debug.log` e configuração de provedores (`OpenAICompatibleProvider` e `StackSpotProvider`).

---

## Arquitetura em Camadas e Subpath Exports

O pacote `shark-sdk` expõe **7 subpaths modulares** para que você importe apenas o que precisa:

| Subpath Import | Responsabilidade Principal | Principais Exportações |
| :--- | :--- | :--- |
| `shark-sdk` | Núcleo do Agente, Engine, Hooks, Tracer, Checkpointer e Providers | `SharkAgent`, `SharkEngine`, `defineHook`, `HooksManager`, `SharkTracer`, `WorkspaceCheckpointer`, `OpenAICompatibleProvider`, `StackSpotProvider`, `codingToolsPreset`, `defineTool` |
| `shark-sdk/tools` | Registro de ferramentas, validação Zod, Sandbox e AST | `defineTool`, `ToolRegistry`, `codingToolsPreset`, `PathSandbox`, `AstEngine`, `LspClientManager` |
| `shark-sdk/memory` | Persistência SQLite FTS5, Memória em Markdown, Compactação e Checkpoints | `StateDB`, `HistoryManager`, `MemoryStore`, `ContextCompactor`, `SkillLoader`, `WorkspaceCheckpointer` |
| `shark-sdk/mcp` | Cliente e Registro Model Context Protocol (stdio / SSE) | `McpClientManager`, `McpRegistry`, `McpInstaller` |
| `shark-sdk/cron` | Agendador de tarefas recorrentes e timers persistidos | `CronStore`, `CronScheduler` |
| `shark-sdk/adapters` | Adaptadores de canais de entrada/saída e isolamento de sessão | `ChannelAdapter`, `ConsoleAdapter`, `WhatsAppAdapter`, `WhatsAppTransport`, `SessionWorkspaceManager` |
| `shark-sdk/worker` | Runtime de execução isolada para subagentes em Worker Threads | `subagent-worker` |

```mermaid
flowchart TD
    subgraph Consumers["Consumidores (Apps, Bots, CLIs, APIs)"]
        CLI["CLI (bmadspot)"]
        WA["WhatsApp / Discord Bot"]
        API["Microserviço / Script Node.js"]
    end

    subgraph SDK["shark-sdk (100% Headless)"]
        Engine["SharkEngine (Multi-Session / Multi-Channel)"]
        Agent["SharkAgent (Loop ReAct, Handoffs, Time-Travel)"]
        Hooks["HooksManager (6 Lifecycle Events)"]
        Tools["ToolRegistry & codingToolsPreset (21 Tools + MCP)"]
        Mem["StateDB (SQLite FTS5) + MemoryStore + Checkpointer"]
        Trace["SharkTracer (OpenTelemetry JSONL / OTLP) + FileLogger"]
    end

    CLI --> Engine
    WA --> Engine
    API --> Agent
    Engine --> Agent
    Agent --> Hooks
    Agent --> Tools
    Agent --> Mem
    Agent --> Trace
```

---

## Filosofia Dual API: `SharkAgent` vs `SharkEngine`

- **Use `SharkAgent`** quando você quiser controle direto no código sobre uma instância de agente: chamar `await agent.run("...")` ou `for await (const event of agent.stream("..."))`, passar aprovações programaticamente, ler o resultado estruturado (`text`, `steps`, `usage`) ou rebobinar arquivos (`await agent.rewind(1)`).
- **Use `SharkEngine`** quando você estiver construindo um **servidor, bot ou aplicação multi-usuário**: o `SharkEngine` conecta múltiplos adaptadores (`WhatsAppAdapter`, `ConsoleAdapter`, WebSockets), isola cada `sessionId` em seu próprio diretório de trabalho e perfil de memória, gerencia filas de aprovação HITL via mensagens de chat (`1` para aprovar, `2` para recusar) e executa jobs do `CronScheduler` em background.

---

## Estrutura do Diretório `.shark/` no Workspace

Por padrão, o `shark-sdk` mantém a raiz do projeto limpa, concentrando todo o estado operacional dentro da pasta oculta `.shark/` do `workingDir`:

```text
<workingDir>/
└── .shark/
    ├── state.db                 # Banco SQLite unificado (WAL + FTS5 BM25: histórico, memórias, sessões, cron)
    ├── traces.jsonl             # Spans OpenTelemetry de turnos, chamadas LLM, tools e subagentes
    ├── shark-debug.log          # Log textual detalhado de requisições LLM, pensamentos e diffs
    ├── hooks.json               # (Opcional) Hooks declarativos de linha de comando do projeto
    ├── checkpoints/
    │   └── <sessionId>.json     # Snapshots de arquivos antes de edições para rollback via /rewind
    └── memory/
        ├── MEMORY.md            # Memória semântica/episódica de longo prazo do projeto
        ├── USER.md              # Preferências e perfil do usuário
        └── SOUL.md              # Identidade comportamental e regras fundamentais do agente
```

