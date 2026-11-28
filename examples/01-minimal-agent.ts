import {
  SharkAgent,
  createProviderFromConfig
} from 'shark-sdk';
import { codingToolsPreset } from 'shark-sdk/tools';

async function main() {
  const provider = createProviderFromConfig({
    projectRoot: process.cwd()
  });

  const agent = new SharkAgent({
    name: 'minimal-dev-agent',
    provider,
    projectRoot: process.cwd(),
    tools: codingToolsPreset({
      only: ['read_file', 'list_files', 'search_file', 'search_code']
    }),
    autoApprove: true
  });

  console.log('🚀 Streaming agent events:\n');
  for await (const event of agent.stream('Liste os arquivos na raiz do projeto e resuma a estrutura.')) {
    if (event.type === 'reasoning_delta') {
      process.stdout.write(`💭 ${event.delta}\n`);
    } else if (event.type === 'tool_progress' && event.status === 'starting') {
      console.log(`⚙️ [${event.toolName}] ${event.details || ''}`);
    } else if (event.type === 'turn_completed') {
      console.log(`\n✅ Resposta final:\n${event.summary}`);
    }
  }
}

main().catch(console.error);

