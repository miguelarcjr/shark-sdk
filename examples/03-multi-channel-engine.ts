import {
  SharkEngine,
  defineSlashCommand,
  ConsoleAdapter
} from 'shark-sdk';

// 1. Define um Slash Command customizado para o motor multi-canal
const deployCommand = defineSlashCommand({
  name: '/deploy',
  aliases: ['/ship'],
  description: 'Executa checklist de deploy no ambiente informado',
  execute: async ({ args, sessionId }) => {
    const targetEnv = args.trim() || 'staging';
    return {
      handled: true,
      summary: `🚀 Deploy iniciado na sessão [${sessionId}] para o ambiente: ${targetEnv}`,
      delegateToAgentPrompt: `Execute uma verificação de prontidão de deploy para o ambiente "${targetEnv}" inspecionando o package.json e os testes do projeto.`
    };
  }
});

async function main() {
  // 2. Inicializa o SharkEngine com comandos nativos (/help, /compact, /skills...) + /deploy
  const engine = new SharkEngine({
    projectRoot: process.cwd(),
    slashCommands: [deployCommand],
    autoApprove: true
  });

  const consoleAdapter = new ConsoleAdapter();
  engine.attachAdapter(consoleAdapter);

  // 3. Testa o comando /help (nativo) seguido do /deploy (customizado)
  await consoleAdapter.dispatchUserText('/help', 'cli:demo');
}

main().catch(console.error);

