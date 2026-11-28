# 1. Guia Completo do `SharkAgent` (API Direta)

O `SharkAgent` é a unidade fundamental de raciocínio e execução do `shark-sdk`. Ele encapsula o loop ReAct orientando o provedor LLM, executando ferramentas locais ou MCP, disparando Lifecycle Hooks, registrando spans OpenTelemetry e mantendo snapshots de arquivos para Time-Travel (`rewind`).

---

## Instanciação Rápida

```typescript
import {
  SharkAgent,
  createProviderFromConfig,
  OpenAICompatibleProvider,
  codingToolsPreset
} from 'shark-sdk';

// 1. Carregando de .sharkrc.json / variáveis de ambiente:
const provider = createProviderFromConfig({ projectRoot: process.cwd() });

// Ou instanciando explicitamente:
// const provider = new OpenAICompatibleProvider({
//   apiKey: process.env.OPENAI_API_KEY!,
//   model: 'gpt-4o',
//   baseUrl: 'https://api.openai.com/v1'
// });

const agent = new SharkAgent({
  name: 'engenheiro-principal',
  role: 'Arquiteto de Software especialista em TypeScript e Node.js',
  provider,
  projectRoot: process.cwd(),
  tools: codingToolsPreset(),
  maxIterations: 25,
  autoApprove: false
});
```

---

## Opções do Construtor (`SharkAgentOptions`)

| Propriedade | Tipo | Padrão | Descrição |
| :--- | :--- | :--- | :--- |
| `name` | `string` | `'shark-agent'` | Nome identificador do agente (usado em traces, logs, subagentes e handoffs peer-to-peer). |
| `role` | `string` | `undefined` | Papel/especialidade do agente (exibido no prompt e no manifesto de handoffs/subagentes). |
| `systemPrompt` | `string` | `undefined` | Instruções customizadas adicionais injetadas no prompt de sistema do agente. |
| `projectRoot` | `string` | `process.cwd()` | Diretório raiz do workspace (onde as tools de arquivo operam e onde `.shark/` é mantido). |
| `sessionId` | `string` | `'default'` | Identificador padrão da sessão de conversa. |
| `provider` | `AIProvider` | Auto (`createProviderFromConfig`) | Instância de `OpenAICompatibleProvider`, `StackSpotProvider` ou implementação de `AIProvider`. |
| `tools` | `ToolDefinition<any>[]` | `codingToolsPreset()` | Lista de ferramentas criadas com `defineTool()` ou `codingToolsPreset({ only, exclude })`. |
| `subagents` | `SharkAgent[]` | `[]` | Subagentes filhos disponíveis para delegação hierárquica (`delegate_to_subagent`). |
| `isolation` | `'in-process' \| 'process'` | `'in-process'` | Modo de isolamento dos subagentes (`'process'` executa em Worker/Child Process isolado). |
| `handoffs` | `SharkAgent[]` | `[]` | Agentes pares para os quais este agente pode transferir o controle da sessão (`handoff_to_agent`). |
| `hooks` | `HooksJsonConfig \| NamedHookConfig[]` | `undefined` | Hooks de ciclo de vida criados com `defineHook()` ou objeto no formato `hooks.json`. |
| `loadDiskHooks` | `boolean` | `true` | Quando `true`, carrega automaticamente `.shark/hooks.json`, `.agents/hooks.json` e `~/.shark/hooks.json`. |
| `checkpointer` | `WorkspaceCheckpointer` | Auto-criado | Gerenciador de snapshots de arquivos para rollback no disco via `agent.rewind()`. |
| `tracer` | `SharkTracer` | Auto-criado | Instância do `SharkTracer` para spans OpenTelemetry. |
| `enableTraceFile` | `boolean` | `true` (fora de testes) | Quando `true`, grava automaticamente spans em `.shark/traces.jsonl`. |
| `enableDebugLog` | `boolean` | `true` (fora de testes) | Quando `true`, grava automaticamente logs detalhados em `.shark/shark-debug.log`. |
| `logger` | `SdkLogger` | `createFileLogger()` | Logger customizado (`noopLogger` para silenciar ou `createFileLogger`). |
| `autoApprove` | `boolean` | `false` | Quando `true`, aprova automaticamente ferramentas sensíveis (`sensitive: true`) sem confirmação humana. |
| `maxIterations` | `number` | `25` | Limite máximo de iterações ReAct em um único turno. |
| `maxTokensBudget` | `number` | `120000` | Limite de tokens da janela de contexto antes de acionar o `ContextCompressor`. |
| `learningLoop` | `boolean \| LearningLoopConfig` | `false` | Habilita o `ForkReviewAgent` em background para extrair memórias e skills automaticamente. |

---

## Executando Turnos: `agent.run()` vs `agent.stream()`

### 1. Execução Direta (`agent.run`)
Ideal para APIs REST, jobs em background, testes automatizados ou scripts CLI. Retorna uma `Promise<SharkRunResult>` contendo o resumo final (`summary`), número de iterações, agente de handoff (se houve transferência) e as métricas de consumo (`usage`):

```typescript
const result = await agent.run('Refatore a função calculateTax em src/tax.ts', {
  sessionId: 'sessao-usuario-42',
  autoApprove: true
});

console.log('Sucesso:', result.success);
console.log('Resumo final:', result.summary);
console.log('Handoff para:', result.handoffAgent ?? 'nenhum');
console.log('Iterações:', result.iterations);
console.log('Métricas do turno:', result.usage);
// {
//   traceId: 'a1b2c3...',
//   inputTokens: 1420,
//   outputTokens: 380,
//   totalTokens: 1800,
//   llmCalls: 2,
//   toolCalls: 1,
//   durationMs: 3120
// }
```

### 2. Streaming de Eventos em Tempo Real (`agent.stream`)
Retorna um `AsyncGenerator<AgentOutboundEvent>` que emite cada etapa do pensamento, início/fim de ferramentas, handoffs e conclusão do turno em tempo real:

```typescript
for await (const event of agent.stream('Analise a cobertura de testes do projeto', {
  sessionId: 'sessao-usuario-42'
})) {
  switch (event.type) {
    case 'thought_delta':
      console.log(`💭 [Pensamento]: ${event.content}`);
      break;
    case 'tool_call_started':
      console.log(`🔧 Executando ${event.toolName}:`, event.argsSummary);
      break;
    case 'tool_call_Result':
      console.log(`✅ ${event.toolName} (${event.durationMs}ms) -> Sucesso: ${event.isSuccess}`);
      break;
    case 'agent_handoff':
      console.log(`🔀 Handoff: ${event.fromAgent} -> ${event.toAgent} (${event.reason})`);
      break;
    case 'turn_completed':
      console.log(`\n🤖 Resumo:\n${event.summary}`);
      console.log(`📊 Tokens: ${event.usage?.totalTokens} | Tempo: ${event.usage?.durationMs}ms`);
      break;
  }
}
```

---

## Aprovações Human-in-the-Loop (HITL)

Quando `autoApprove` é `false` (padrão), ferramentas marcadas com `sensitive: true` (`create_file`, `modify_file`, `delete_file`, `run_command`) exigem aprovação antes de executar.

Você pode tratar aprovações de duas maneiras no `SharkAgent`:

### Opção A: Callback `onApprovalRequest` em `run()` ou `stream()`
```typescript
const result = await agent.run('Crie o arquivo hello.txt', {
  onApprovalRequest: async ({ approvalId, toolName, toolArgs }) => {
    console.log(`Aprovar ${toolName}? Args:`, toolArgs);
    return true; // ou false para rejeitar a execução
  }
});
```

### Opção B: Evento `approval_requested` no Stream + `agent.resolveApproval()`
```typescript
for await (const event of agent.stream('Crie o arquivo hello.txt')) {
  if (event.type === 'approval_requested') {
    // Exiba um modal na UI ou botões no chat e depois resolva:
    agent.resolveApproval(event.approvalId, true);
  }
}
```

---

## Time-Travel File Checkpointing (`agent.rewind`)

O `SharkAgent` integra nativamente o `WorkspaceCheckpointer`. Sempre que o agente executa `create_file`, `modify_file` ou `delete_file`, o estado anterior do arquivo no disco é salvo em `.shark/checkpoints/<sessionId>.json`.

Se o agente fizer uma modificação indesejada, você pode **voltar no tempo** (revertendo tanto o histórico da conversa quanto os arquivos físicos no disco):

```typescript
// Desfaz o último turno lógico da sessão 'demo-session' E restaura os arquivos no disco:
const rewindInfo = await agent.rewind('demo-session', 1);

console.log(`Mensagens removidas: ${rewindInfo.messagesRemoved}`);
console.log(`Arquivos restaurados:`, rewindInfo.files.restoredFiles);
console.log(`Arquivos novos excluídos:`, rewindInfo.files.deletedFiles);
```
