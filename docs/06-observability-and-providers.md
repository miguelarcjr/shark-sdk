# 6. Observabilidade (OpenTelemetry `SharkTracer` & Debug Logs) e Providers LLM

Em sistemas agênticos de produção, entender **por que** o agente tomou uma decisão, **quantos tokens** cada chamada consumiu e **quanto tempo** cada ferramenta ou subagente levou é indispensável.

O `shark-sdk` fornece observabilidade nativa em duas frentes:
1. **Rastreamento Distribuído OpenTelemetry (`SharkTracer`)** em `.shark/traces.jsonl` + exportação OTLP HTTP.
2. **Logs Estruturados de Depuração (`createFileLogger`)** em `.shark/shark-debug.log`.

---

## Parte 1: OpenTelemetry Tracing (`SharkTracer`)

Cada execução de `agent.run()` ou `agent.stream()` cria automaticamente uma árvore hierárquica de **Spans compatíveis com OpenTelemetry**:

- **`agent.turn`** (Span Raiz do turno — inclui `session.id`, `agent.name`, `llm.input_tokens`, `llm.output_tokens`, `llm.total_tokens`, `agent.llm_calls`, `agent.tool_calls`, `agent.iterations`).
  - **`llm.generate`** (Cada chamada ao provedor LLM — inclui `agent.iteration`, `llm.input_tokens`, `llm.output_tokens`, `llm.action_type`).
  - **`tool.<toolName>`** (Cada execução de ferramenta — inclui `tool.name`, `agent.iteration`, duração em ms e status `OK` / `ERROR`).
  - **`agent.handoff`** (Transferências peer-to-peer entre agentes — inclui `handoff.from`, `handoff.to`, `handoff.reason`).

---

### Como Ler os Traces (4 Formas)

#### 1. Pelo Chat ou CLI com o comando `/trace`
Digite `/trace` (ou `/traces`) em qualquer canal conectado ao `SharkEngine` ou na CLI:

```text
🔍 OpenTelemetry Trace Tree
Trace 8f91a2b4c5d6e7f8...
└─ ✅ agent.turn (1420ms) [tokens=1850, in=1400, out=450, tools=1]
   ├─ ✅ llm.generate (610ms) [in=680, out=140, action=tool_call]
   ├─ ✅ tool.read_file (12ms) [tool=read_file]
   └─ ✅ llm.generate (790ms) [in=720, out=310, action=final_answer]
```

#### 2. Programaticamente no Código (`readFromJsonl` e `formatTraceTree`)
```typescript
import { SharkTracer } from 'shark-sdk';

// 1. Ler os spans gravados em .shark/traces.jsonl (com filtro opcional por sessionId, traceId ou limit):
const spans = SharkTracer.readFromJsonl('.shark/traces.jsonl', {
  sessionId: 'demo-session',
  limit: 25
});

// 2. Formatar e imprimir a árvore visual ASCII:
console.log(SharkTracer.formatTraceTree(spans));
```

#### 3. Diretamente pelo Retorno de `agent.run()` ou Evento `turn_completed`
```typescript
const result = await agent.run('Explique o arquivo package.json');
console.log(result.usage);
// {
//   traceId: '8f91a2b4c5d6...',
//   inputTokens: 612,
//   outputTokens: 198,
//   totalTokens: 810,
//   llmCalls: 2,
//   toolCalls: 1,
//   durationMs: 1340
// }
```

#### 4. Exportando para Jaeger, Grafana Tempo, Langfuse ou Arize Phoenix (`OtlpHttpSpanExporter`)
Se você quiser visualizar gráficos de cascata (Flamegraphs) em um coletor OpenTelemetry padrão:

```typescript
import {
  SharkAgent,
  SharkTracer,
  JsonlTraceExporter,
  OtlpHttpSpanExporter
} from 'shark-sdk';

const tracer = new SharkTracer({
  exporters: [
    new JsonlTraceExporter(), // Continua salvando localmente em .shark/traces.jsonl
    new OtlpHttpSpanExporter({
      endpoint: 'http://localhost:4318/v1/traces', // Jaeger / OTEL Collector / Phoenix
      serviceName: 'meu-agente-producao',
      headers: { Authorization: 'Bearer meu-token' }
    })
  ]
});

const agent = new SharkAgent({
  provider,
  tracer
});
```

---

## Parte 2: Logs de Depuração (`.shark/shark-debug.log`)

Além dos spans de telemetria, o `SharkAgent` habilita automaticamente o `createFileLogger()` (sempre que não estiver rodando em ambiente de teste `VITEST`), gravando em **`.shark/shark-debug.log`**:
- Início e término de turnos, chamadas de ferramentas e handoffs;
- Avisos de reparo de JSON (`jsonrepair`), validação de schema e truncamento;
- Erros detalhados de execução de ferramentas ou de rede.

Para acompanhar em tempo real no PowerShell:
```powershell
Get-Content .shark/shark-debug.log -Wait -Tail 50
```

Para desativar o log em arquivo (ex.: em ambientes serverless read-only) ou redirecionar para seu próprio logger (Pino/Winston):
```typescript
import { SharkAgent, noopLogger, type SdkLogger } from 'shark-sdk';

// Desativar o arquivo .shark/shark-debug.log:
const silentAgent = new SharkAgent({
  provider,
  enableDebugLog: false,
  logger: noopLogger
});

// Ou injetar logger customizado (Pino/Winston):
const customLogger: SdkLogger = {
  debug: (msg, meta) => pinoLogger.debug(meta, msg),
  info: (msg, meta) => pinoLogger.info(meta, msg),
  warn: (msg, meta) => pinoLogger.warn(meta, msg),
  error: (msg, meta) => pinoLogger.error(meta, msg)
};
```

---

## Parte 3: Provedores LLM (`OpenAICompatibleProvider` & `StackSpotProvider`)

O `shark-sdk` suporta qualquer LLM compatível com a especificação OpenAI Chat Completions, além de integração nativa com a plataforma corporativa **StackSpot AI** (com autenticação OAuth2 e SSE streaming).

### 1. Carregamento Automático via `.sharkrc` (`createProviderFromConfig`)
```typescript
import { createProviderFromConfig, SharkAgent } from 'shark-sdk';

const provider = createProviderFromConfig({ projectRoot: process.cwd() });
const agent = new SharkAgent({ provider });
```

### 2. `OpenAICompatibleProvider` (OpenAI, OpenRouter, Groq, Ollama, vLLM, DeepSeek)
```typescript
import { OpenAICompatibleProvider } from 'shark-sdk';

const provider = new OpenAICompatibleProvider({
  apiKey: process.env.OPENAI_API_KEY!,
  model: 'gpt-4o',
  baseUrl: 'https://api.openai.com/v1' // Altere para http://localhost:11434/v1 no Ollama
});
```

### 3. `StackSpotProvider` (StackSpot AI Corporativo)
```typescript
import { StackSpotProvider } from 'shark-sdk';

const stackspot = new StackSpotProvider({
  clientId: process.env.STACKSPOT_CLIENT_ID!,
  clientKey: process.env.STACKSPOT_CLIENT_KEY!,
  realm: process.env.STACKSPOT_REALM!,
  agentId: process.env.STACKSPOT_AGENT_ID!
});
```
