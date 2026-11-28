import crypto from 'node:crypto';
import type { AIProvider, ChatOptions, CompletePromptOptions, AgentResponse } from './provider.interface.js';
import { parseAgentResponse, toCanonicalAssistantMessage } from './response-parser.js';
import { HistoryManager, mergeConsecutiveRoles, type ChatMessage } from '../memory/history-manager.js';
import { ContextCompressor } from '../memory/context-compressor.js';
import { StateDB } from '../memory/state-db.js';
import { type SdkLogger, noopLogger } from '../logger.js';

export function compactToolOutputRetroactively(content: string): string {
  if (content.startsWith('[Action run_command(')) {
    const lines = content.split('\n');
    if (lines.length > 80) {
      const head = lines.slice(0, 40).join('\n');
      const tail = lines.slice(-40).join('\n');
      return `${head}\n\n... [TRUNCADO PARA ECONOMIZAR CONTEXTO - ${lines.length - 80} LINHAS OCULTAS] ...\n\n${tail}`;
    }
  }

  if (content.startsWith('[Action read_file(')) {
    const match = content.match(/^(\[Action read_file\([^)]+\)\s+Success[^\]]*\]:\n)([\s\S]*)$/);
    if (match) {
      const prefix = match[1].replace(/Success[^\]]*/, 'Success (Signatures Only)');
      const fileCode = match[2];
      const lines = fileCode.split('\n');
      let signatureText = '';
      let braceCount = 0;
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.startsWith('import ') || trimmed.startsWith('export {') || trimmed.startsWith('export default')) {
          signatureText += line + '\n';
          continue;
        }
        if (
          trimmed.includes('class ') ||
          trimmed.includes('interface ') ||
          trimmed.includes('function ') ||
          trimmed.includes('constructor') ||
          (trimmed.includes('public ') && (trimmed.includes('(') || trimmed.includes('=>'))) ||
          (trimmed.includes('private ') && (trimmed.includes('(') || trimmed.includes('=>'))) ||
          (trimmed.includes('export ') && (trimmed.includes('class ') || trimmed.includes('interface ') || trimmed.includes('function ')))
        ) {
          if (braceCount === 0) {
            signatureText += line + '\n';
          }
        }
        for (const char of line) {
          if (char === '{') braceCount++;
          if (char === '}') braceCount--;
        }
      }
      if (signatureText.trim()) {
        return prefix + signatureText;
      }
    }
  }

  if (content.startsWith('[Action create_file(') || content.startsWith('[Action modify_file(')) {
    return content.split('\n')[0];
  }

  if (
    content.startsWith('[Action list_files(') ||
    content.startsWith('[Action search_file(') ||
    content.startsWith('[Action search_code(')
  ) {
    const lines = content.split('\n');
    if (lines.length > 5) {
      return `${lines[0]} - Compacted (found ${lines.length - 2} matches/items)`;
    }
  }

  return content;
}

export interface OpenAICompatibleProviderOptions {
  baseURL: string;
  apiKey?: string;
  model: string;
  useStructuredOutputs?: boolean;
  stream?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  compactionTokenLimit?: number;
  extraBody?: Record<string, any>;
  stateDb?: StateDB;
  logger?: SdkLogger;
}

export class OpenAICompatibleProvider implements AIProvider {
  private logger: SdkLogger;

  constructor(private options: OpenAICompatibleProviderOptions) {
    this.logger = options.logger || noopLogger;
    if (options.stateDb) {
      HistoryManager.setStorageProvider(options.stateDb);
    }
  }

  private getTimeoutMs(): number {
    return this.options.timeoutMs ?? 600_000;
  }

  private getIdleTimeoutMs(): number {
    return this.options.idleTimeoutMs ?? 60_000;
  }

  async streamChat(prompt: string, options: ChatOptions): Promise<AgentResponse> {
    const conversationId = options.conversationId || crypto.randomUUID();
    const rawHistory = [...(await HistoryManager.getRawHistory(conversationId))];

    if (rawHistory.length === 0) {
      rawHistory.push({
        role: 'system',
        content: options.systemPrompt || 'You are a helpful AI software engineering agent.'
      });
    } else if (options.systemPrompt) {
      const sysIdx = rawHistory.findIndex(m => m.role === 'system');
      if (sysIdx !== -1) {
        rawHistory[sysIdx].content = options.systemPrompt;
      } else {
        rawHistory.unshift({ role: 'system', content: options.systemPrompt });
      }
    }

    rawHistory.push({ role: 'user', content: prompt });
    await HistoryManager.saveRawHistory(conversationId, rawHistory);
    try {
      this.options.stateDb?.recordMessage(conversationId, 'user', prompt);
    } catch {}

    const compactionTokenLimit = this.options.compactionTokenLimit ?? 120_000;
    const { history: orchestratedHistory } = await ContextCompressor.compress(rawHistory, {
      tokenLimit: compactionTokenLimit,
      provider: this
    });

    const historyCopy = orchestratedHistory.map(m => ({ ...m }));
    let systemPrompt = options.systemPrompt || 'You are a helpful AI software engineering agent.';
    const sysIdx = historyCopy.findIndex(m => m.role === 'system');
    if (sysIdx !== -1) {
      if (!options.systemPrompt) systemPrompt = historyCopy[sysIdx].content;
      historyCopy.splice(sysIdx, 1);
    }

    const requestMessages: ChatMessage[] = [{ role: 'system', content: systemPrompt }];
    const newPromptMsg = historyCopy.pop();

    const sanitizedHistory = historyCopy.map(msg => {
      if (msg.role === 'assistant') {
        return { ...msg, content: toCanonicalAssistantMessage(msg.content) };
      }
      return msg;
    });
    requestMessages.push(...sanitizedHistory);
    if (newPromptMsg) {
      requestMessages.push(newPromptMsg);
    }

    const normalizedMessages = mergeConsecutiveRoles(requestMessages);
    const useStream = this.options.stream !== false;

    const requestPayload: Record<string, any> = {
      model: this.options.model,
      messages: normalizedMessages,
      stream: useStream,
      temperature: 0.2,
      ...(this.options.extraBody || {})
    };

    if (this.options.useStructuredOutputs && options.responseJsonSchema) {
      requestPayload.response_format = {
        type: 'json_schema',
        json_schema: {
          name: 'agent_response',
          strict: true,
          schema: options.responseJsonSchema
        }
      };
    } else {
      requestPayload.response_format = { type: 'json_object' };
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.options.apiKey) {
      headers['Authorization'] = `Bearer ${this.options.apiKey}`;
    }

    const timeoutMs = this.getTimeoutMs();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    const onSignalAbort = () => controller.abort();
    if (options.signal) {
      if (options.signal.aborted) controller.abort();
      else options.signal.addEventListener('abort', onSignalAbort);
    }

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      this.logger.debug('[LLM_REQUEST] OpenAICompatibleProvider', {
        conversationId,
        model: this.options.model,
        messagesCount: normalizedMessages.length,
        stream: useStream,
        strictJsonSchema: Boolean(this.options.useStructuredOutputs && options.responseJsonSchema)
      });
      const res = await fetch(`${this.options.baseURL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(requestPayload),
        signal: controller.signal
      });

      if (!res.ok) {
        clearTimeout(timeoutId);
        const errBody = await res.text();
        throw new Error(`OpenAI API request failed: ${res.status} ${res.statusText} - ${errBody}`);
      }

      let fullContent = '';
      if (useStream) {
        reader = res.body?.getReader();
        if (!reader) {
          clearTimeout(timeoutId);
          throw new Error('Response body reader is undefined');
        }

        const idleTimeoutMs = this.getIdleTimeoutMs();
        let chunkTimer: NodeJS.Timeout | null = null;
        const resetChunkTimer = () => {
          if (chunkTimer) clearTimeout(chunkTimer);
          chunkTimer = setTimeout(() => {
            controller.abort(new Error(`Stream stalled: no chunks received for ${Math.round(idleTimeoutMs / 1000)}s`));
          }, idleTimeoutMs);
        };

        const decoder = new TextDecoder();
        let done = false;
        let buffer = '';

        try {
          resetChunkTimer();
          while (!done) {
            const { value, done: doneReading } = await reader.read();
            done = doneReading;
            if (value) {
              buffer += decoder.decode(value, { stream: !done });
              const lines = buffer.split('\n');
              buffer = lines.pop() || '';

              for (const line of lines) {
                const clean = line.trim();
                if (!clean || clean === 'data: [DONE]') continue;
                if (clean.startsWith('data: ')) {
                  // Only reset idle timeout on real SSE payloads; ignore provider keepalive comments like ": OPENROUTER PROCESSING"
                  resetChunkTimer();
                  let parsed: any;
                  try {
                    parsed = JSON.parse(clean.substring(6));
                  } catch {
                    continue;
                  }
                  if (parsed?.error) {
                    throw new Error(`OpenAI Stream Error: ${JSON.stringify(parsed.error)}`);
                  }
                  const delta = parsed?.choices?.[0]?.delta?.content || '';
                  const reasoningDelta =
                    parsed?.choices?.[0]?.delta?.reasoning ||
                    parsed?.choices?.[0]?.delta?.reasoning_content ||
                    '';
                  if (delta) {
                    fullContent += delta;
                    options.onChunk?.(delta);
                  }
                  if (reasoningDelta) {
                    options.onReasoningChunk?.(reasoningDelta);
                    if (!delta) options.onChunk?.(reasoningDelta);
                  }
                }
              }
            }
          }
        } finally {
          if (chunkTimer) clearTimeout(chunkTimer);
        }
      } else {
        const text = await res.text();
        const parsed = JSON.parse(text.trim());
        if (parsed?.error) {
          throw new Error(`OpenAI API Error: ${JSON.stringify(parsed.error)}`);
        }
        fullContent = parsed.choices?.[0]?.message?.content || '';
        if (fullContent) options.onChunk?.(fullContent);
      }

      clearTimeout(timeoutId);
      const parsedResponse = parseAgentResponse(fullContent);
      parsedResponse.conversation_id = conversationId;

      const canonicalResponse = toCanonicalAssistantMessage(parsedResponse);
      const updatedRaw = [...(await HistoryManager.getRawHistory(conversationId))];
      updatedRaw.push({ role: 'assistant', content: canonicalResponse });
      await HistoryManager.saveRawHistory(conversationId, updatedRaw);
      try {
        this.options.stateDb?.recordMessage(conversationId, 'assistant', canonicalResponse);
      } catch {}

      orchestratedHistory.push({ role: 'assistant', content: canonicalResponse });
      await HistoryManager.saveHistory(conversationId, orchestratedHistory);

      options.onComplete?.(parsedResponse);
      return parsedResponse;
    } finally {
      clearTimeout(timeoutId);
      if (options.signal) {
        options.signal.removeEventListener('abort', onSignalAbort);
      }
      if (reader && typeof reader.releaseLock === 'function') {
        reader.releaseLock();
      }
    }
  }

  async completePrompt(prompt: string, options?: CompletePromptOptions): Promise<string> {
    const timeoutMs = options?.timeoutMs ?? this.getTimeoutMs();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);

    const messages: ChatMessage[] = [];
    if (options?.systemPrompt) {
      messages.push({ role: 'system', content: options.systemPrompt });
    }
    messages.push({ role: 'user', content: prompt });

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.options.apiKey) {
      headers['Authorization'] = `Bearer ${this.options.apiKey}`;
    }

    try {
      const res = await fetch(`${this.options.baseURL.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.options.model,
          messages,
          stream: false,
          temperature: options?.temperature ?? 0.2,
          ...(this.options.extraBody || {})
        }),
        signal: controller.signal
      });

      if (!res.ok) {
        const errBody = await res.text();
        throw new Error(`OpenAI completePrompt failed: ${res.status} ${res.statusText} - ${errBody}`);
      }
      const parsed = JSON.parse((await res.text()).trim());
      return parsed.choices?.[0]?.message?.content || '';
    } finally {
      clearTimeout(timeoutId);
    }
  }
}

