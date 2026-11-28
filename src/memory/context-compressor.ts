import { encode } from 'gpt-tokenizer';
import type { ChatMessage } from './history-manager.js';
import { HERMES_COMPRESSION_SYSTEM_PROMPT, buildCompressionUserPrompt } from './compression-prompt.js';

export interface SummarizerProvider {
  completePrompt?(
    prompt: string,
    options?: { systemPrompt?: string; temperature?: number; timeoutMs?: number; signal?: AbortSignal }
  ): Promise<string>;
}

export interface CompressOptions {
  tokenLimit: number;
  thresholdRatio?: number;
  tailSize?: number;
  summarizer?: (messages: ChatMessage[]) => Promise<string>;
  provider?: SummarizerProvider;
  previousSummary?: string;
  force?: boolean;
}

export class ContextCompressor {
  static countTokens(text: string): number {
    if (!text) return 0;
    try {
      return encode(text).length;
    } catch {
      return Math.ceil(text.length / 4);
    }
  }

  static calculateHistoryTokens(history: ChatMessage[]): number {
    return history.reduce((sum, msg) => sum + ContextCompressor.countTokens(msg.content), 0);
  }

  static applyStructuralReadDeduplication(rawHistory: ChatMessage[]): ChatMessage[] {
    if (rawHistory.length <= 2) {
      return rawHistory;
    }

    const pinnedIndices = new Set<number>();
    pinnedIndices.add(0);
    pinnedIndices.add(rawHistory.length - 1);
    if (rawHistory.length > 2) {
      pinnedIndices.add(rawHistory.length - 2);
    }

    const firstUserMsgIdx = rawHistory.findIndex(
      (m, idx) => m.role === 'user' && !m.content.startsWith('[Action ') && idx > 0
    );
    if (firstUserMsgIdx !== -1) {
      pinnedIndices.add(firstUserMsgIdx);
    }

    let latestHumanUserMsgIdx = -1;
    for (let i = rawHistory.length - 1; i >= 0; i--) {
      const msg = rawHistory[i];
      if (
        msg.role === 'user' &&
        !msg.content.startsWith('[Action ') &&
        !msg.content.startsWith('[MEMÓRIA')
      ) {
        latestHumanUserMsgIdx = i;
        break;
      }
    }
    if (latestHumanUserMsgIdx !== -1) {
      pinnedIndices.add(latestHumanUserMsgIdx);
    }

    const seenReadFiles = new Set<string>();
    const forceDropIndices = new Set<number>();

    for (let i = rawHistory.length - 1; i >= 0; i--) {
      const msg = rawHistory[i];
      if (msg.role === 'user' || msg.role === 'system') {
        if (msg.content.startsWith('[Action read_file(')) {
          const pathMatch = msg.content.match(/\[Action read_file\(([^)]+)\)/);
          const filePath = pathMatch ? pathMatch[1] : '';
          if (filePath) {
            if (seenReadFiles.has(filePath)) {
              if (!pinnedIndices.has(i)) {
                forceDropIndices.add(i);
                if (i > 0 && !pinnedIndices.has(i - 1) && rawHistory[i - 1].role === 'assistant') {
                  forceDropIndices.add(i - 1);
                }
              }
            } else {
              seenReadFiles.add(filePath);
            }
          }
        }
      }
    }

    return rawHistory.filter((_, idx) => !forceDropIndices.has(idx));
  }

  static async compress(
    history: ChatMessage[],
    options: CompressOptions
  ): Promise<{ history: ChatMessage[]; wasCompressed: boolean }> {
    const deduplicatedHistory = ContextCompressor.applyStructuralReadDeduplication(history);
    const wasDeduplicated = deduplicatedHistory.length !== history.length;

    const thresholdRatio = options.thresholdRatio ?? 0.8;
    const tailSize = options.tailSize ?? 15;
    const tokenLimit = options.tokenLimit;
    const isForced = options.force === true;

    const minRequired = 2 + tailSize + 1;
    if (deduplicatedHistory.length <= minRequired) {
      return { history: deduplicatedHistory, wasCompressed: wasDeduplicated };
    }

    const totalTokens = ContextCompressor.calculateHistoryTokens(deduplicatedHistory);
    const triggerThreshold = tokenLimit * thresholdRatio;

    if (!isForced && totalTokens <= triggerThreshold) {
      return { history: deduplicatedHistory, wasCompressed: wasDeduplicated };
    }

    let latestHumanUserMsgIdx = -1;
    for (let i = deduplicatedHistory.length - 1; i >= 0; i--) {
      const msg = deduplicatedHistory[i];
      if (
        msg.role === 'user' &&
        !msg.content.startsWith('[Action ') &&
        !msg.content.startsWith('[System]') &&
        !msg.content.startsWith('[MEMÓRIA')
      ) {
        latestHumanUserMsgIdx = i;
        break;
      }
    }

    let tailStart = deduplicatedHistory.length - tailSize;
    while (
      tailStart > 2 &&
      ((deduplicatedHistory[tailStart] as any)?.role === 'tool' ||
        (deduplicatedHistory[tailStart] as any)?.tool_call_id)
    ) {
      tailStart--;
    }

    if (
      tailStart > 2 &&
      ((deduplicatedHistory[tailStart - 1] as any)?.tool_calls?.length > 0 ||
        (deduplicatedHistory[tailStart - 1] as any)?.function_call)
    ) {
      tailStart--;
    }

    let pinned: ChatMessage[];
    let middle: ChatMessage[];
    const tail = deduplicatedHistory.slice(tailStart);

    if (latestHumanUserMsgIdx > 0 && latestHumanUserMsgIdx < tailStart) {
      pinned = [deduplicatedHistory[0], deduplicatedHistory[latestHumanUserMsgIdx]];
      middle = deduplicatedHistory
        .slice(1, tailStart)
        .filter((_, idx) => idx + 1 !== latestHumanUserMsgIdx);
    } else {
      let pinnedEnd = Math.min(2, tailStart);
      while (
        pinnedEnd < tailStart &&
        ((deduplicatedHistory[pinnedEnd] as any)?.role === 'tool' ||
          (deduplicatedHistory[pinnedEnd] as any)?.tool_call_id)
      ) {
        pinnedEnd++;
      }
      if (tailStart <= pinnedEnd) {
        return { history: deduplicatedHistory, wasCompressed: wasDeduplicated };
      }
      pinned = deduplicatedHistory.slice(0, pinnedEnd);
      middle = deduplicatedHistory.slice(pinnedEnd, tailStart);
    }

    if (middle.length === 0) {
      return { history: deduplicatedHistory, wasCompressed: wasDeduplicated };
    }

    const prunedMiddle = ContextCompressor.pruneOldToolResults(middle);
    let summaryBlock = '';

    if (options.summarizer) {
      try {
        summaryBlock = await options.summarizer(prunedMiddle);
      } catch {
        summaryBlock = ContextCompressor.generateDeterministicFallback(prunedMiddle);
      }
    } else if (options.provider?.completePrompt) {
      try {
        const userPrompt = buildCompressionUserPrompt(prunedMiddle, options.previousSummary);
        summaryBlock = await options.provider.completePrompt(userPrompt, {
          systemPrompt: HERMES_COMPRESSION_SYSTEM_PROMPT,
          timeoutMs: 300_000
        });
        if (!summaryBlock || summaryBlock.trim().length === 0) {
          summaryBlock = ContextCompressor.generateDeterministicFallback(prunedMiddle);
        }
      } catch {
        summaryBlock = ContextCompressor.generateDeterministicFallback(prunedMiddle);
      }
    } else {
      summaryBlock = ContextCompressor.generateDeterministicFallback(prunedMiddle);
    }

    const middleRawLength = middle.reduce((sum, msg) => sum + (msg.content?.length || 0), 0);
    const summaryMessage: ChatMessage = {
      role: 'system',
      content: `[CONTEXT COMPACTION — REFERENCE ONLY]\n${summaryBlock.trim()}\n\n[END OF COMPACTION]`
    };

    if (summaryMessage.content.length >= middleRawLength) {
      return { history: deduplicatedHistory, wasCompressed: wasDeduplicated };
    }

    return {
      history: [...pinned, summaryMessage, ...tail],
      wasCompressed: true
    };
  }

  static pruneOldToolResults(messages: ChatMessage[]): ChatMessage[] {
    return messages.map(msg => {
      const isToolOutput = (msg as any).role === 'tool' || msg.content.startsWith('[Action ');
      if (isToolOutput && msg.content.length > 200) {
        const firstLine = msg.content.split('\n')[0];
        return {
          ...msg,
          content: `${firstLine}\n[Old tool output cleared to save context space]`
        };
      }
      return msg;
    });
  }

  static generateDeterministicFallback(middleMessages: ChatMessage[]): string {
    const modifiedFiles = new Set<string>();
    const actionsTaken: string[] = [];
    const userGoals: string[] = [];

    for (const msg of middleMessages) {
      if (
        msg.role === 'user' &&
        !msg.content.startsWith('[Action ') &&
        !msg.content.startsWith('[MEMÓRIA')
      ) {
        userGoals.push(msg.content.trim().slice(0, 200));
      } else if (msg.role === 'assistant') {
        try {
          const parsed = JSON.parse(msg.content);
          if (parsed.action?.path) {
            modifiedFiles.add(parsed.action.path);
          }
          if (parsed.summary) {
            actionsTaken.push(parsed.summary);
          }
        } catch {
          const fileMatch = msg.content.match(/(?:create_file|modify_file|path)["':\s]+([^"'\s,}]+)/);
          if (fileMatch) modifiedFiles.add(fileMatch[1]);
        }
      }
    }

    const userGoalsStr =
      userGoals.length > 0
        ? userGoals.join('; ')
        : 'Continuidade da execução da tarefa solicitada pelo usuário';
    const filesStr =
      modifiedFiles.size > 0 ? Array.from(modifiedFiles).join(', ') : 'Arquivos do workspace';
    const recentActions =
      actionsTaken.slice(-3).join('; ') || 'Progresso acumulado de execução da tarefa';

    return [
      `[Summary of earlier turns]`,
      `- Objetivo Principal: ${userGoalsStr}`,
      `- Decisões Técnicas: ${recentActions}`,
      `- Arquivos Modificados: ${filesStr}`,
      `- Próximo Passo: Prosseguir com os turnos imediatos da conversa`
    ].join('\n');
  }
}

