# 4. Lifecycle Hooks (6 Eventos) e Handoffs Peer-to-Peer

O `shark-sdk` implementa um sistema completo de **Lifecycle Hooks determinísticos** e **Orquestração Multi-Agente Dupla** (Handoffs Peer-to-Peer + Subagentes Hierárquicos).

---

## Parte 1: Sistema de Lifecycle Hooks (`HooksManager` & `defineHook`)

Hooks são interceptadores determinísticos que rodam em pontos exatos do ciclo de vida do agente. Diferente de instruções de prompt (que o LLM pode esquecer ou ignorar), **um Hook sempre é executado pelo motor do SDK**.

### Os 6 Eventos do Ciclo de Vida

```mermaid
sequenceDiagram
    participant User as Usuário / Aplicação
    participant Agent as SharkAgent
    participant Hooks as HooksManager
    participant LLM as AIProvider (LLM)
    participant Tool as ToolRegistry / MCP

    Note over Agent,Hooks: 1. SessionStart (Início ou retomada da sessão)
    User->>Agent: agent.run(prompt)
    Agent->>Hooks: 2. PreInvocation (Antes de iniciar o loop do turno)
    loop Loop ReAct (até maxIterations)
        Agent->>LLM: generateResponse(messages)
        LLM-->>Agent: Tool Call (ex: run_command)
        Agent->>Hooks: 3. PreToolUse (allow / deny / ask / force_ask / overwrite)
        alt Decisão = allow
            Agent->>Tool: execute(effectiveArgs)
            Tool-->>Agent: toolOutput
            Agent->>Hooks: 4. PostToolUse (Injeta additionalContext pós-tool)
        else Decisão = deny
            Hooks-->>Agent: Bloqueia tool e devolve reason ao LLM
        end
    end
    Agent->>Hooks: 5. PostInvocation (Após concluir iterações)
    Agent->>Hooks: 6. Stop (Pode forçar continuação com decision: 'continue'!)
    Agent-->>User: SharkRunResult
```

| Evento | Quando Dispara | Capacidades Principais |
| :--- | :--- | :--- |
| **`SessionStart`** | Na primeira invocação de uma `sessionId` (`source: 'startup' \| 'resume' \| 'clear'`). | Injetar contexto inicial dinâmico (`additionalContext`) no início da sessão. |
| **`PreInvocation`** | No início de cada turno do usuário, antes de chamar o LLM. | Enriquecer o turno com regras ou avisos contextuais (`additionalContext`). |
| **`PreToolUse`** | Imediatamente antes de qualquer ferramenta ser executada. | Filtrar por regex (`matcher`), **bloquear** (`decision: 'deny'`), **aprovar sem prompt** (`decision: 'allow'`), **exigir confirmação humana** (`decision: 'ask' \| 'force_ask'`), ou **reescrever argumentos** (`overwrite`). |
| **`PostToolUse`** | Logo após a ferramenta terminar sua execução. | Rodar validações/linters após edição de arquivo e anexar feedback via `additionalContext`. |
| **`PostInvocation`** | Quando o loop de raciocínio do turno termina. | Auditoria, métricas customizadas ou contexto final. |
| **`Stop`** | Antes do agente encerrar o turno e devolver o controle ao usuário. | **Impedir parada prematura!** Se retornar `decision: 'continue'` (ou exit code `2` via CLI) com um `reason`, o agente **não encerra o turno** e executa uma nova rodada de raciocínio para atender ao `reason` (`continuationActive = true`). |

---

### Modo 1: Hooks Programáticos em TypeScript (`defineHook`)

Use `defineHook()` para definir políticas tipadas em código e passá-las para `hooks: [...]` no `SharkAgent`:

```typescript
import { defineHook, SharkAgent, codingToolsPreset } from 'shark-sdk';

const securityAndQualityHooks = defineHook({
  name: 'security-and-quality-gate',
  PreToolUse: [
    {
      matcher: 'run_command|delete_file', // Regex testado contra o nome da tool
      hooks: [
        {
          type: 'function',
          handler: async ({ toolCall }) => {
            const cmd = String(toolCall.args.command || '');

            // 1. Bloquear comandos destrutivos
            if (cmd.includes('rm -rf') || cmd.includes('DROP TABLE')) {
              return {
                decision: 'deny',
                reason: 'Comando destrutivo bloqueado pelo PreToolUse Hook.'
              };
            }

            // 2. Reescrever argumentos (shallow merge via `overwrite`)
            if (cmd === 'npm test') {
              return {
                decision: 'allow',
                overwrite: { command: 'npm test -- --run' }
              };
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
      handler: async ({ continuationActive, terminationReason }) => {
        // Evita loop infinito verificando `continuationActive`
        if (!continuationActive && terminationReason === 'NO_TOOL_CALL') {
          return {
            decision: 'stop' // ou 'continue' com `reason` para exigir mais verificações
          };
        }
        return { decision: 'stop' };
      }
    }
  ]
});

const agent = new SharkAgent({
  provider,
  tools: codingToolsPreset(),
  hooks: [securityAndQualityHooks]
});
```

> **Nota sobre `overwrite` no `PreToolUse`**: Quando um hook retorna `overwrite: { chave: novoValor }`, o SDK faz um *shallow merge* sobre os argumentos originais da ferramenta e anexa um aviso automático à saída da ferramenta informando ao modelo quais chaves foram sobrescritas pelo hook (evitando que o LLM pense que houve erro na chamada).

---

### Modo 2: Hooks Declarativos via Linha de Comando (`hooks.json`)

Quando `loadDiskHooks` está ativo (padrão `true`), o `HooksManager` descobre e mescla automaticamente arquivos `hooks.json` nos seguintes caminhos (executando todos em ordem):
1. `~/.shark/hooks.json` (Escopo do Usuário)
2. `<projectRoot>/.agents/hooks.json` (Escopo do Workspace - Compatível com AGY)
3. `<projectRoot>/.shark/hooks.json` (Escopo do Workspace Shark)

#### Exemplo de `.shark/hooks.json`
```json
{
  "SessionStart": [
    {
      "type": "command",
      "command": "node ./scripts/inject-git-status.js",
      "timeout": 10
    }
  ],
  "PreToolUse": [
    {
      "matcher": "create_file|modify_file",
      "hooks": [
        {
          "type": "command",
          "command": "node ./scripts/check-protected-paths.js",
          "timeout": 10
        }
      ]
    }
  ]
}
```

#### Protocolo `stdin` / `stdout` / `exit code` para Hooks de Comando:
- **Entrada (`stdin`)**: O processo recebe um JSON contendo `sessionId`, `projectRoot`, `hookEventName` e os dados do evento (`toolCall`, `toolResult`, `continuationActive`, etc.).
- **Códigos de Saída (`exit code`)**:
  - `0`: Sucesso. Se o `stdout` contiver um JSON válido (`{ "decision": "allow" | "deny" | "ask" | "force_ask" | "continue", "reason": "...", "overwrite": {...}, "additionalContext": "..." }`), ele é aplicado.
  - `2`: **Bloqueio / Continuação Forçada**. Em `PreToolUse`, bloqueia imediatamente a ferramenta (`decision: 'deny'`) usando o `stderr` como motivo. Em `Stop`, força o agente a continuar trabalhando (`decision: 'continue'`) usando o `stderr` como instrução.
  - Outros códigos (`!= 0` e `!= 2`): Aviso não-bloqueante (a execução continua normalmente).

---

## Parte 2: Handoffs Peer-to-Peer vs Subagentes Hierárquicos

O `shark-sdk` suporta dois modelos de arquitetura multi-agente:

| Característica | **Handoff Peer-to-Peer (`handoffs` / `handoff_to_agent`)** | **Subagente Filho (`subagents` / `delegate_to_subagent`)** |
| :--- | :--- | :--- |
| **Controle da Conversa** | **Transfere o controle da sessão** para o agente especialista de destino. | O agente coordenador **mantém o controle**, dispara até 4 subagentes em paralelo e consolida o resultado. |
| **Histórico de Sessão** | Compartilhado na mesma `sessionId` (com `context` de transição). | Isolado por subagente (em memória ou em processo filho com `isolation: 'process'`). |
| **Pinning em Sessões Futuras** | No `SharkEngine`, a sessão permanece conectada ao especialista até novo handoff ou `/clear`. | Efêmero: encerra assim que devolve o resumo ao agente pai. |

### Exemplo de Handoff Peer-to-Peer (`handoffs`)

```typescript
import { SharkAgent, codingToolsPreset } from 'shark-sdk';

const securityAuditor = new SharkAgent({
  name: 'security-auditor',
  role: 'Especialista em AppSec e Revisão de Vulnerabilidades OWASP',
  provider,
  tools: codingToolsPreset({ only: ['read_file', 'search_code', 'search_file'] })
});

const dbSpecialist = new SharkAgent({
  name: 'db-specialist',
  role: 'Especialista em SQLite, FTS5 e Otimização de Queries',
  provider,
  tools: codingToolsPreset()
});

const triageAgent = new SharkAgent({
  name: 'triage-lead',
  role: 'Tech Lead de Triagem e Arquitetura',
  provider,
  handoffs: [securityAuditor, dbSpecialist],
  tools: codingToolsPreset()
});

const result = await triageAgent.run(
  'Faça uma auditoria de segurança nas rotas de autenticação.',
  { sessionId: 'sessao-1' }
);

console.log('Especialista que assumiu:', result.handoffAgent); // 'security-auditor'
console.log('Resposta final:', result.summary);
```
