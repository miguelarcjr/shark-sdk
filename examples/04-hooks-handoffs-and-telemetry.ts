import {
  SharkAgent,
  defineHook,
  SharkTracer,
  OtlpHttpSpanExporter,
  JsonlTraceExporter,
  createProviderFromConfig
} from 'shark-sdk';
import { codingToolsPreset } from 'shark-sdk/tools';

// 1. Configura Lifecycle Hooks (compatível com hooks.json e programático)
const securityAndQualityHooks = defineHook({
  name: 'security-and-quality-gate',
  PreToolUse: [
    {
      matcher: 'run_command|delete_file',
      hooks: [
        {
          type: 'function',
          handler: async ({ toolCall }) => {
            const cmd = String(toolCall.args.command || '');
            if (cmd.includes('rm -rf') || cmd.includes('DROP TABLE')) {
              return {
                decision: 'deny',
                reason: 'Comando destrutivo bloqueado pelo PreToolUse Hook.'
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
        if (!continuationActive && terminationReason === 'NO_TOOL_CALL') {
          return {
            decision: 'stop'
          };
        }
        return { decision: 'stop' };
      }
    }
  ]
});

async function main() {
  const provider = createProviderFromConfig({ projectRoot: process.cwd() });

  // 2. Configura OpenTelemetry Span Tracer (.shark/traces.jsonl + OTLP HTTP opcional)
  const tracer = new SharkTracer({
    exporters: [
      new JsonlTraceExporter(),
      new OtlpHttpSpanExporter({ endpoint: 'http://localhost:4318/v1/traces' })
    ]
  });

  // 3. Agente Especialista para receber Handoff Peer-to-Peer
  const securityAuditor = new SharkAgent({
    name: 'security-auditor',
    role: 'Especialista em AppSec e Revisão de Vulnerabilidades OWASP',
    provider,
    tracer,
    tools: codingToolsPreset({ only: ['read_file', 'search_code', 'search_file'] })
  });

  // 4. Agente Coordenador / Triagem com Handoffs, Hooks e Checkpointing de Arquivos
  const triageAgent = new SharkAgent({
    name: 'triage-lead',
    role: 'Tech Lead de Triagem e Arquitetura',
    provider,
    tracer,
    hooks: [securityAndQualityHooks],
    handoffs: [securityAuditor],
    tools: codingToolsPreset()
  });

  const result = await triageAgent.run(
    'Faça uma auditoria de segurança nas rotas de autenticação do projeto.',
    { sessionId: 'demo-session' }
  );

  console.log('Resumo:', result.summary);
  console.log('Handoff executado para:', result.handoffAgent || 'nenhum');
  console.log('Telemetria de Uso (Tokens & Latência):', result.usage);

  // 5. Time-Travel Rollback (Reverte conversa + arquivos modificados/criados no disco)
  // const rewindInfo = await triageAgent.rewind('demo-session', 1);
}

main().catch(console.error);

