import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentOutboundEvent } from '../events.js';
import type { SharkAgent } from './shark-agent.js';
import { HistoryManager } from '../memory/history-manager.js';
import { ContextCompressor } from '../memory/context-compressor.js';
import { SharkTracer } from '../telemetry/tracer.js';

export interface SlashCommandContext {
  sessionId: string;
  projectRoot: string;
  args: string;
  rawInput: string;
  agent: SharkAgent;
  autoApprove: boolean;
  emit: (event: AgentOutboundEvent) => Promise<void>;
  requestClarification?: (question: string, options?: string[]) => Promise<string | null>;
}

export interface SlashCommandResult {
  handled: boolean;
  summary?: string;
  delegateToAgentPrompt?: string;
  autoApprove?: boolean;
  activeSessionId?: string;
}

export interface SlashCommandDefinition {
  name: string;
  aliases?: string[];
  description: string;
  execute: (ctx: SlashCommandContext) => Promise<SlashCommandResult> | SlashCommandResult;
}

export function defineSlashCommand(definition: SlashCommandDefinition): SlashCommandDefinition {
  return definition;
}

export class SlashCommandRegistry {
  private commands = new Map<string, SlashCommandDefinition>();
  private aliasMap = new Map<string, string>();

  constructor(initialCommands: SlashCommandDefinition[] = []) {
    for (const cmd of initialCommands) {
      this.register(cmd);
    }
  }

  public register(cmd: SlashCommandDefinition): this {
    const normalized = cmd.name.startsWith('/') ? cmd.name.toLowerCase() : `/${cmd.name.toLowerCase()}`;
    this.commands.set(normalized, { ...cmd, name: normalized });
    if (cmd.aliases) {
      for (const alias of cmd.aliases) {
        const normAlias = alias.startsWith('/') ? alias.toLowerCase() : `/${alias.toLowerCase()}`;
        this.aliasMap.set(normAlias, normalized);
      }
    }
    return this;
  }

  public unregister(name: string): boolean {
    const normalized = name.startsWith('/') ? name.toLowerCase() : `/${name.toLowerCase()}`;
    return this.commands.delete(normalized);
  }

  public resolve(input: string): { definition: SlashCommandDefinition; args: string } | null {
    const trimmed = input.trim();
    if (!trimmed.startsWith('/')) return null;

    const spaceIdx = trimmed.indexOf(' ');
    const cmdToken = (spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx)).toLowerCase();
    const args = spaceIdx === -1 ? '' : trimmed.slice(spaceIdx + 1).trim();

    const canonicalName = this.aliasMap.get(cmdToken) || cmdToken;
    const definition = this.commands.get(canonicalName);
    if (!definition) return null;

    return { definition, args };
  }

  public list(): SlashCommandDefinition[] {
    return Array.from(this.commands.values());
  }
}

export function createBuiltinSlashCommands(registryRef?: SlashCommandRegistry): SlashCommandDefinition[] {
  const helpCmd = defineSlashCommand({
    name: '/help',
    aliases: ['/?'],
    description: 'Exibe a lista de comandos slash disponíveis',
    execute: async ({ sessionId, emit }) => {
      const cmds = registryRef ? registryRef.list() : [];
      const lines = [
        '🦈 **Comandos Slash Disponíveis no Shark SDK:**',
        ...cmds.map(c => {
          const aliasesStr = c.aliases?.length ? `, ${c.aliases.join(', ')}` : '';
          return `• \`${c.name}\`${aliasesStr} — ${c.description}`;
        })
      ];
      const msg = lines.join('\n');
      await emit({ type: 'log_event', sessionId, level: 'info', message: msg });
      return { handled: true, summary: msg };
    }
  });

  const clearCmd = defineSlashCommand({
    name: '/clear',
    aliases: ['/reset', '/new'],
    description: 'Limpa a conversa atual e inicia uma nova sessão',
    execute: async ({ sessionId, projectRoot, emit }) => {
      await HistoryManager.clearHistory(sessionId, projectRoot);
      const msg = '🧹 Conversa resetada com sucesso! Um novo chat foi iniciado.';
      await emit({ type: 'log_event', sessionId, level: 'success', message: msg });
      return { handled: true, summary: msg };
    }
  });

  const compactCmd = defineSlashCommand({
    name: '/compact',
    description: 'Executa compactação manual da memória com Tail Protection',
    execute: async ({ sessionId, projectRoot, agent, emit }) => {
      const rawHistory = await HistoryManager.getRawHistory(sessionId, projectRoot);
      if (rawHistory.length === 0) {
        const msg = '⚠️ Nenhuma conversação ativa para compactar.';
        await emit({ type: 'log_event', sessionId, level: 'warning', message: msg });
        return { handled: true, summary: msg };
      }
      const { history: compressed, wasCompressed } = await ContextCompressor.compress(rawHistory, {
        tokenLimit: 1000,
        thresholdRatio: 0.0,
        tailSize: 15,
        provider: agent.getProvider()
      });
      if (wasCompressed) {
        await HistoryManager.saveRawHistory(sessionId, compressed, projectRoot);
        const msg = `✔ Memória compactada com sucesso (Tail Protection)! De ${rawHistory.length} para ${compressed.length} mensagens.`;
        await emit({ type: 'log_event', sessionId, level: 'success', message: msg });
        return { handled: true, summary: msg };
      }
      const msg = `ℹ Histórico com apenas ${rawHistory.length} mensagens — muito curto para compactação.`;
      await emit({ type: 'log_event', sessionId, level: 'info', message: msg });
      return { handled: true, summary: msg };
    }
  });

  const rewindCmd = defineSlashCommand({
    name: '/rewind',
    description: 'Retrocede N turnos lógicos da conversa e restaura os arquivos do disco (/rewind [n])',
    execute: async ({ sessionId, args, agent, emit }) => {
      const parsedCount = parseInt(args, 10);
      const count = isNaN(parsedCount) || parsedCount < 1 ? 1 : parsedCount;
      const result = await agent.rewind(sessionId, count, { restoreFiles: true });
      const fileDetails: string[] = [];
      if (result.files.restoredFiles.length > 0) {
        fileDetails.push(`arquivos restaurados: [${result.files.restoredFiles.join(', ')}]`);
      }
      if (result.files.deletedFiles.length > 0) {
        fileDetails.push(`arquivos novos removidos: [${result.files.deletedFiles.join(', ')}]`);
      }
      const filesSuffix = fileDetails.length > 0 ? ` | Checkpoints em disco (${fileDetails.join('; ')})` : '';
      if (result.messagesRemoved > 0 || result.files.turnsRewound > 0) {
        const msg = `⏪ Histórico retrocedido em ${count} turno(s) lógico(s)! Removidas ${result.messagesRemoved} mensagens (restam ${result.remainingMessages})${filesSuffix}.`;
        await emit({ type: 'log_event', sessionId, level: 'success', message: msg });
        return { handled: true, summary: msg };
      }
      const msg = 'ℹ Não foi possível retroceder: histórico ou checkpoints insuficientes.';
      await emit({ type: 'log_event', sessionId, level: 'info', message: msg });
      return { handled: true, summary: msg };
    }
  });

  const contextCmd = defineSlashCommand({
    name: '/context',
    description: 'Exibe contagem de mensagens e uso estimado de tokens da sessão',
    execute: async ({ sessionId, projectRoot, emit }) => {
      const rawHistory = await HistoryManager.getRawHistory(sessionId, projectRoot);
      const totalTokensEst = Math.ceil(JSON.stringify(rawHistory).length / 4);
      const limit = 120_000;
      const pct = Math.round((totalTokensEst / limit) * 100);
      const msg = `📊 *Status de Contexto*\n• Histórico ativo: ${rawHistory.length} mensagens\n• Tokens estimados: ~${totalTokensEst.toLocaleString()} / ${limit.toLocaleString()} (${pct}%)`;
      await emit({ type: 'log_event', sessionId, level: 'info', message: msg });
      return { handled: true, summary: msg };
    }
  });

  const refineCmd = defineSlashCommand({
    name: '/refine',
    description: 'Dispara revisão manual do Learning Loop em segundo plano (/refine [foco])',
    execute: async ({ sessionId, projectRoot, args, agent, emit }) => {
      if (!agent.forkReviewAgent) {
        const msg = '⚠️ Learning Loop (ForkReviewAgent) não está habilitado neste agente.';
        await emit({ type: 'log_event', sessionId, level: 'warning', message: msg });
        return { handled: true, summary: msg };
      }
      const history = await HistoryManager.getRawHistory(sessionId, projectRoot);
      const triggered = await agent.forkReviewAgent.triggerManualReview(
        sessionId,
        history,
        args || undefined
      );
      const msg = triggered
        ? '🧠 Revisão do Learning Loop concluída com sucesso.'
        : '⚠️ Revisão já está em andamento, aguarde a conclusão.';
      await emit({
        type: 'log_event',
        sessionId,
        level: triggered ? 'success' : 'warning',
        message: msg
      });
      return { handled: true, summary: msg };
    }
  });

  const autoCmd = defineSlashCommand({
    name: '/auto',
    description: 'Alterna aprovação automática de ferramentas sensíveis',
    execute: async ({ sessionId, autoApprove, emit }) => {
      const nextState = !autoApprove;
      const msg = nextState
        ? '⚡ Auto-aprovação de ferramentas ATIVADA.'
        : '🔒 Auto-aprovação de ferramentas DESATIVADA (solicitando confirmação manual).';
      await emit({ type: 'log_event', sessionId, level: 'info', message: msg });
      return { handled: true, autoApprove: nextState, summary: msg };
    }
  });

  const onboardingCmd = defineSlashCommand({
    name: '/onboarding',
    description: 'Inicia o fluxo de personalização e onboarding do agente',
    execute: async ({ sessionId, emit }) => {
      await emit({
        type: 'log_event',
        sessionId,
        level: 'info',
        message: '🦈 Iniciando processo de Onboarding e Personalização...'
      });
      return {
        handled: true,
        delegateToAgentPrompt:
          'Inicie a skill de onboarding com o usuário: execute o passo a passo de 4 etapas para conhecê-lo, co-criar o nome e personalidade do agente (SOUL.md), equipar skills/MCPs necessários e propor rotinas automatizadas (cronjobs).'
      };
    }
  });

  const skillsCmd = defineSlashCommand({
    name: '/skills',
    description: 'Lista ou visualiza skills procedurais disponíveis (/skills [nome])',
    execute: async ({ sessionId, args, agent, emit, requestClarification }) => {
      const skillManager = agent.skillManager;
      if (!skillManager) {
        const msg = '⚠️ SkillManager não configurado neste agente.';
        await emit({ type: 'log_event', sessionId, level: 'warning', message: msg });
        return { handled: true, summary: msg };
      }

      const metadata = await skillManager.getAvailableSkillsMetadata();
      if (metadata.length === 0) {
        const msg = '⚠️ Nenhuma skill encontrada no workspace ou globalmente.';
        await emit({ type: 'log_event', sessionId, level: 'warning', message: msg });
        return { handled: true, summary: msg };
      }

      let selectedName = args.trim();
      if (!selectedName && requestClarification) {
        const chosen = await requestClarification(
          'Selecione uma Skill para inspecionar/ativar:',
          metadata.map(s => s.name)
        );
        if (chosen) selectedName = chosen;
      }

      if (selectedName) {
        const match = metadata.find(s => s.name.toLowerCase() === selectedName.toLowerCase());
        if (!match) {
          const msg = `❌ Skill '${selectedName}' não encontrada.\nDisponíveis: ${metadata.map(s => s.name).join(', ')}`;
          await emit({ type: 'log_event', sessionId, level: 'error', message: msg });
          return { handled: true, summary: msg };
        }
        const msg = `✔ Skill '${match.name}' selecionada (${match.description}).`;
        await emit({ type: 'log_event', sessionId, level: 'success', message: msg });
        return { handled: true, summary: msg };
      }

      const listFormatted = await skillManager.listSkills();
      const msg = `🛠️ *Skills Disponíveis:*\n${listFormatted}\n\nPara selecionar uma skill, envie: \`/skills <nome-da-skill>\``;
      await emit({ type: 'log_event', sessionId, level: 'info', message: msg });
      return { handled: true, summary: msg };
    }
  });

  const chatCmd = defineSlashCommand({
    name: '/chat',
    description: 'Lista ou alterna entre conversas salvas no histórico (/chat [id])',
    execute: async ({ sessionId, projectRoot, args, emit, requestClarification }) => {
      const historyDir = path.resolve(projectRoot, '_sharkrc', 'history');
      let sessions: string[] = [];
      if (fs.existsSync(historyDir)) {
        const files = fs.readdirSync(historyDir).filter(f => f.endsWith('.raw.json') && !f.startsWith('review_'));
        sessions = files.map(f => f.replace('.raw.json', ''));
      }

      let targetSession = args.trim();
      if (!targetSession && requestClarification && sessions.length > 0) {
        const chosen = await requestClarification('Selecione a sessão para retomar:', sessions);
        if (chosen) targetSession = chosen;
      }

      if (targetSession) {
        const msg = `💬 Sessão ativa alterada para: ${targetSession}`;
        await emit({ type: 'log_event', sessionId, level: 'success', message: msg });
        return { handled: true, activeSessionId: targetSession, summary: msg };
      }

      const listText =
        sessions.length > 0
          ? sessions.map((s, i) => `${i + 1}. \`${s}\`${s === sessionId ? ' *(atual)*' : ''}`).join('\n')
          : `• \`${sessionId}\` *(atual)*`;
      const msg = `💬 *Sessões Disponíveis:*\n${listText}\n\nPara alternar, envie: \`/chat <session-id>\``;
      await emit({ type: 'log_event', sessionId, level: 'info', message: msg });
      return { handled: true, summary: msg };
    }
  });

  const traceCmd = defineSlashCommand({
    name: '/trace',
    aliases: ['/traces'],
    description: 'Exibe a árvore de spans OpenTelemetry (latência e tokens) dos últimos turnos',
    execute: async ({ sessionId, projectRoot, agent, emit }) => {
      const memSpans = agent.tracer.getRecordedSpans();
      const diskSpans =
        memSpans.length > 0
          ? memSpans
          : SharkTracer.readFromJsonl(path.join(projectRoot, '.shark', 'traces.jsonl'), {
              limit: 25
            });
      const tree = SharkTracer.formatTraceTree(diskSpans.slice(-25));
      const msg = `🔍 *OpenTelemetry Trace Tree*\n\`\`\`\n${tree}\n\`\`\``;
      await emit({ type: 'log_event', sessionId, level: 'info', message: msg });
      return { handled: true, summary: msg };
    }
  });

  return [
    helpCmd,
    clearCmd,
    compactCmd,
    rewindCmd,
    contextCmd,
    refineCmd,
    autoCmd,
    onboardingCmd,
    skillsCmd,
    chatCmd,
    traceCmd
  ];
}

