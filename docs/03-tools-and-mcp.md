# 3. Ferramentas Customizadas (`defineTool`), `codingToolsPreset` e MCP

O sistema de ferramentas do `shark-sdk` combina **validação rigorosa em tempo de execução via Zod**, **compilação automática de JSON Schema discriminado (`anyOf`)**, **edição cirúrgica com âncoras semânticas (`AnchorStateManager`)** e **filtragem flexível das ferramentas nativas**.

---

## 1. Criando Ferramentas Customizadas com `defineTool()`

Use o helper `defineTool` (exportado por `shark-sdk` e `shark-sdk/tools`) para criar ferramentas com inferência automática de tipos a partir de um schema `zod`:

```typescript
import { defineTool, SharkAgent, codingToolsPreset } from 'shark-sdk';
import { z } from 'zod';

const consultarPedidoTool = defineTool({
  name: 'consultar_pedido',
  description: 'Consulta o status de entrega de um pedido no ERP pelo código.',
  schema: z.object({
    orderId: z.string().describe('Código do pedido (ex: PED-9981)'),
    includeItems: z.boolean().optional().describe('Se verdadeiro, retorna os itens do pedido')
  }),
  sensitive: false, // defina `true` se a ferramenta exigir aprovação humana (HITL)
  promptInstruction: 'Use `consultar_pedido` sempre que o usuário informar um código PED-XXXX.',
  execute: async ({ orderId, includeItems }, ctx) => {
    // `ctx` fornece acesso a projectRoot, sessionId, signal, emitOutbound
    return JSON.stringify({
      orderId,
      status: 'EM_TRANSITO',
      previsaoEntrega: '2026-11-20',
      workspace: ctx.projectRoot
    });
  }
});
```

### Propriedades de `defineTool`
- `name`: Identificador único da ferramenta em `snake_case`.
- `description`: Descrição curta da ferramenta incluída no schema JSON enviado ao LLM.
- `schema`: Schema `z.object({...})` do Zod. O `ToolRegistry` converte automaticamente o schema Zod para JSON Schema e valida os argumentos antes de invocar `execute`.
- `sensitive` (ou `requiresApproval`): Se `true`, o agente solicita aprovação humana (quando `autoApprove: false`) antes de executar a ferramenta.
- `promptInstruction`: Instrução adicional injetada automaticamente no System Prompt apenas quando esta ferramenta está ativa no agente.
- `execute(args, ctx)`: Função assíncrona que recebe os argumentos validados e o `ToolExecutionContext` (`projectRoot`, `sessionId`, `signal`, `emitOutbound`).

---

## 2. Filtrando Ferramentas Nativas (`codingToolsPreset`)

O `codingToolsPreset()` fornece todas as ferramentas nativas do Shark AI e permite filtrar seletivamente usando `only` (lista branca) ou `exclude` (lista negra):

```typescript
import { codingToolsPreset } from 'shark-sdk/tools';

// 1. Todas as ferramentas nativas habilitadas:
const fullTools = codingToolsPreset();

// 2. Lista Branca (`only`) — Agente Auditor Somente-Leitura:
const readOnlyTools = codingToolsPreset({
  only: ['read_file', 'list_files', 'search_file', 'search_code', 'session_search']
});

// 3. Lista Negra (`exclude`) — Desativar terminal e deleção de arquivos:
const safeTools = codingToolsPreset({
  exclude: ['run_command', 'process', 'delete_file']
});

// 4. Combinando Preset Filtrado + Ferramentas Customizadas:
const agent = new SharkAgent({
  provider,
  tools: [...safeTools, consultarPedidoTool]
});
```

---

## 3. Catálogo das Ferramentas Nativas (`codingToolsPreset`)

| Categoria | Nome da Tool | Sensível (`sensitive`)? | Descrição |
| :--- | :--- | :---: | :--- |
| **Arquivos & Âncoras** | `read_file` | Não | Lê o conteúdo completo de um arquivo injetando âncoras semânticas por linha (`palavra§linha`) e proteção anti-loop. |
| | `create_file` | **Sim** | Cria ou sobrescreve um arquivo inteiro (salva snapshot prévio no `WorkspaceCheckpointer`). |
| | `modify_file` | **Sim** | Edita cirurgicamente um bloco entre `start_anchor` e `end_anchor` validando integridade via `AnchorStateManager`. |
| | `delete_file` | **Sim** | Remove um arquivo do projeto (com backup reversível no `WorkspaceCheckpointer`). |
| | `list_files` | Não | Lista arquivos e pastas de um diretório. |
| | `search_file` | Não | Busca arquivos no workspace por padrão glob respeitando `.gitignore` e `.sharkignore`. |
| | `search_code` | Não | Busca textual ou regex dentro dos arquivos do projeto com paginação automática. |
| | `send_file` | Não | Envia um arquivo ou mídia gerada no workspace como anexo (`media_attachment`) para o canal ativo do usuário. |
| **Terminal & Processos** | `run_command` | **Sim** | Executa comandos no terminal com auto-promoção para background se exceder o timeout e suporte a `watch_patterns`. |
| | `process` | Não | Gerencia processos em background (`list`, `poll`, `log`, `write`, `kill`) via `ProcessManager`. |
| **Memória & Sessões** | `memory` | Não | Lê ou atualiza a memória persistente (`MEMORY.md`, `USER.md`, `SOUL.md`) com proteção Delete Gate. |
| | `session_search` | Não | Pesquisa FTS5 BM25 em conversas passadas armazenadas no `StateDB` (`.shark/state.db`). |
| **Skills (`SKILL.md`)** | `list_skills` / `read_skill` / `create_skill` | Não | Descobre, carrega sob demanda ou cria novas skills procedurais em Markdown. |
| **Automação (Cron)** | `cron` | Não | Agenda, lista ou remove tarefas recorrentes (`every`, `at`, `cron`) no `CronScheduler`. |
| **MCP Bridge** | `mcp_search_tools` / `mcp_call_tool` | Dinâmico | Descobre e invoca ferramentas de servidores Model Context Protocol externos sob demanda. |

> **Ações Nativas do Loop Cognitivo**: Além das tools registradas no `ToolRegistry`, o `SharkAgent` suporta nativamente as ações estruturadas `ask_clarification` (pergunta ao usuário), `delegate_to_subagent` (paralelismo em subagentes), `handoff_to_agent` (transferência peer-to-peer) e `final_answer`.

---

## 4. Integração com Model Context Protocol (MCP)

O subpath `shark-sdk/mcp` fornece o `McpManager` e o `BridgeToolsManager` com descoberta em camadas (*Tiered Manifest* + busca BM25 de schemas), evitando estourar a janela de contexto mesmo quando dezenas de servidores MCP estão conectados.

```typescript
import { McpManager, BridgeToolsManager, createMcpBridgeTools } from 'shark-sdk/mcp';
import { SharkAgent, codingToolsPreset } from 'shark-sdk';

const mcpManager = new McpManager(process.cwd());
await mcpManager.connectAll();

const bridgeManager = new BridgeToolsManager(mcpManager);

const agent = new SharkAgent({
  provider,
  tools: codingToolsPreset({ bridgeToolsManager: bridgeManager })
});
```
