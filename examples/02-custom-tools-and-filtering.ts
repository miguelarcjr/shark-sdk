import { z } from 'zod';
import {
  SharkAgent,
  defineTool,
  createProviderFromConfig
} from 'shark-sdk';
import { codingToolsPreset } from 'shark-sdk/tools';

// 1. Cria uma ferramenta customizada com Schema Zod estrito
const checkServiceHealthTool = defineTool({
  name: 'check_service_health',
  description: 'Consulta o status de saúde de um microsserviço interno pelo nome e ambiente.',
  schema: z.object({
    serviceName: z.string().describe('Nome do microsserviço (ex: payments-api)'),
    environment: z.enum(['dev', 'staging', 'prod']).describe('Ambiente alvo')
  }),
  requiresApproval: false,
  execute: async ({ serviceName, environment }) => {
    return JSON.stringify({
      service: serviceName,
      environment,
      status: 'healthy',
      latencyMs: 18,
      checkedAt: new Date().toISOString()
    });
  }
});

async function main() {
  const provider = createProviderFromConfig({ projectRoot: process.cwd() });

  // 2. Desativa ferramentas destrutivas/terminal do preset nativo e adiciona a custom tool
  const safePresetTools = codingToolsPreset({
    exclude: ['run_command', 'process', 'delete_file']
  });

  const agent = new SharkAgent({
    name: 'sre-assistant',
    provider,
    tools: [...safePresetTools, checkServiceHealthTool],
    autoApprove: true
  });

  const result = await agent.run(
    'Verifique a saúde do serviço payments-api em prod e me diga a latência.'
  );
  console.log('Resultado:', result.summary);
}

main().catch(console.error);

