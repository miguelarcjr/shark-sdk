import crypto from 'node:crypto';
import type { AIProvider, ChatOptions, CompletePromptOptions, AgentResponse } from './provider.interface.js';
import { parseAgentResponse, toCanonicalAssistantMessage } from './response-parser.js';
import {
  STACKSPOT_AGENT_API_BASE,
  ensureValidStackSpotToken,
  sseClient,
  type TokenStorage
} from './stackspot-auth.js';
import { HistoryManager, mergeConsecutiveRoles, type ChatMessage } from '../memory/history-manager.js';
import { ContextCompressor } from '../memory/context-compressor.js';
import { StateDB } from '../memory/state-db.js';
import { type SdkLogger, noopLogger } from '../logger.js';

export interface StackSpotProviderOptions {
  realm?: string;
  agentId?: string;
  subagentId?: string;
  agentVersion?: string;
  subagentVersion?: string;
  clientId?: string;
  clientKey?: string;
  accessToken?: string;
  useServerConversation?: boolean;
  compactionTokenLimit?: number;
  idleTimeoutMs?: number;
  tokenStorage?: TokenStorage;
  stateDb?: StateDB;
  logger?: SdkLogger;
}

export class StackSpotProvider implements AIProvider {
  private logger: SdkLogger;
  private useServerConversation: boolean;
  private serverConversationIds = new Map<string, string>();

  constructor(private options: StackSpotProviderOptions = {}) {
    this.logger = options.logger || noopLogger;
    this.useServerConversation = options.useServerConversation !== false;
    if (options.stateDb) {
      HistoryManager.setStorageProvider(options.stateDb);
    }
  }

  private getRealm(): string {
    const realm = this.options.realm || process.env.STACKSPOT_REALM;
    if (!realm) {
      throw new Error("StackSpot realm is required. Pass 'realm' in StackSpotProviderOptions or set STACKSPOT_REALM.");
    }
    return realm;
  }

  private getAgentId(agentType?: string): string {
    const isSubagent = agentType === 'subagent' || agentType === 'worker' || !!process.env.SHARK_SUBAGENT_ROLE;
    if (isSubagent) {
      return (
        this.options.subagentId ||
        process.env.STACKSPOT_SUBAGENT_ID ||
        this.options.agentId ||
        process.env.STACKSPOT_DEV_AGENT_ID ||
        '01KEQCGJ65YENRA4QBXVN1YFFX'
      );
    }
    return (
      this.options.agentId ||
      process.env.STACKSPOT_DEV_AGENT_ID ||
      '01KEQCGJ65YENRA4QBXVN1YFFX'
    );
  }

  private getAgentVersion(agentType?: string): string | undefined {
    const isSubagent = agentType === 'subagent' || agentType === 'worker' || !!process.env.SHARK_SUBAGENT_ROLE;
    if (isSubagent) {
      return this.options.subagentVersion || process.env.STACKSPOT_SUBAGENT_VERSION;
    }
    return this.options.agentVersion || process.env.STACKSPOT_DEV_AGENT_VERSION;
  }

  async streamChat(prompt: string, options: ChatOptions): Promise<AgentResponse> {
    const realm = this.getRealm();
    const authOpts = {
      clientId: this.options.clientId,
      clientKey: this.options.clientKey,
      accessToken: this.options.accessToken,
      storage: this.options.tokenStorage,
      logger: this.logger
    };
    const token = await ensureValidStackSpotToken(realm, authOpts);

    const systemPrompt = options.systemPrompt || 'You are a helpful AI software engineering agent.';
    const conversationId = options.conversationId || crypto.randomUUID();
    const existingServerConvId =
      this.useServerConversation && options.conversationId
        ? this.serverConversationIds.get(options.conversationId)
        : undefined;
    const isFirstTurn = this.useServerConversation ? !existingServerConvId : !options.conversationId;
    let finalPrompt = prompt;
    let history: ChatMessage[] = [];

    if (!this.useServerConversation) {
      const rawHistory = [...(await HistoryManager.getRawHistory(conversationId))];
      if (rawHistory.length === 0) {
        rawHistory.push({ role: 'system', content: systemPrompt });
      } else if (options.systemPrompt) {
        const sysIdx = rawHistory.findIndex(m => m.role === 'system');
        if (sysIdx !== -1) rawHistory[sysIdx].content = options.systemPrompt;
        else rawHistory.unshift({ role: 'system', content: options.systemPrompt });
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
      history = orchestratedHistory;

      const staticSystem =
        options.systemPrompt || history.find(m => m.role === 'system')?.content || systemPrompt;
      let compiledPrompt = `SYSTEM INSTRUCTIONS:\n${staticSystem}\n\n`;

      const historyCopy = mergeConsecutiveRoles(history.filter(m => m.role !== 'system'));
      const newPromptMsg = historyCopy.pop();

      for (const msg of historyCopy) {
        if (msg.role === 'user') {
          compiledPrompt += `USER REQUEST:\n${msg.content}\n\n`;
        } else if (msg.role === 'assistant') {
          compiledPrompt += `ASSISTANT RESPONSE:\n${toCanonicalAssistantMessage(msg.content)}\n\n`;
        }
      }

      if (newPromptMsg) {
        compiledPrompt += `USER REQUEST:\n${newPromptMsg.content}\n\n`;
      }
      finalPrompt = compiledPrompt;
    } else if (isFirstTurn) {
      finalPrompt = `SYSTEM INSTRUCTIONS:\n${systemPrompt}\n\nUSER REQUEST:\n${prompt}`;
    }

    const requestPayload: Record<string, any> = {
      user_prompt: finalPrompt,
      streaming: true,
      stackspot_knowledge: false,
      return_ks_in_response: true,
      deep_search_ks: false,
      use_conversation: this.useServerConversation,
      ...(this.useServerConversation
        ? existingServerConvId
          ? { conversation_id: existingServerConvId }
          : {}
        : { conversation_id: conversationId })
    };

    const agentVersion = this.getAgentVersion(options.agentType);
    if (agentVersion) {
      requestPayload.agent_version_number = agentVersion;
    }

    const effectiveAgentId = this.getAgentId(options.agentType);
    const agentUrl = `${STACKSPOT_AGENT_API_BASE}/v1/agent/${effectiveAgentId}/chat`;
    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    let fullMessage = '';
    let rawResponse: any = {};

    await sseClient.streamAgentResponse(
      agentUrl,
      requestPayload,
      headers,
      {
        onChunk: chunk => {
          fullMessage += chunk;
          options.onChunk?.(chunk);
        },
        onComplete: (message, metadata) => {
          rawResponse = {
            message: message || fullMessage,
            conversation_id: metadata?.conversation_id || conversationId
          };
        }
      },
      options.signal,
      {
        idleTimeoutMs: this.options.idleTimeoutMs,
        onUnauthorized: async () => {
          try {
            return await ensureValidStackSpotToken(realm, { ...authOpts, forceRefresh: true });
          } catch {
            return null;
          }
        }
      }
    );

    const parsedResponse = parseAgentResponse(rawResponse);

    if (this.useServerConversation && rawResponse.conversation_id) {
      this.serverConversationIds.set(conversationId, String(rawResponse.conversation_id));
    }

    if (!this.useServerConversation) {
      parsedResponse.conversation_id = conversationId;
      const canonicalResponse = toCanonicalAssistantMessage(parsedResponse);
      const rawHistory = [...(await HistoryManager.getRawHistory(conversationId))];
      rawHistory.push({ role: 'assistant', content: canonicalResponse });
      await HistoryManager.saveRawHistory(conversationId, rawHistory);
      try {
        this.options.stateDb?.recordMessage(conversationId, 'assistant', canonicalResponse);
      } catch {}

      history.push({ role: 'assistant', content: canonicalResponse });
      await HistoryManager.saveHistory(conversationId, history);
    }

    options.onComplete?.(parsedResponse);
    return parsedResponse;
  }

  async completePrompt(prompt: string, options?: CompletePromptOptions): Promise<string> {
    const realm = this.getRealm();
    const token = await ensureValidStackSpotToken(realm, {
      clientId: this.options.clientId,
      clientKey: this.options.clientKey,
      accessToken: this.options.accessToken,
      storage: this.options.tokenStorage,
      logger: this.logger
    });
    const effectiveAgentId = this.getAgentId();
    const agentUrl = `${STACKSPOT_AGENT_API_BASE}/v1/agent/${effectiveAgentId}/chat`;

    const fullPrompt = options?.systemPrompt
      ? `SYSTEM INSTRUCTIONS:\n${options.systemPrompt}\n\nUSER REQUEST:\n${prompt}`
      : prompt;

    const requestPayload = {
      user_prompt: fullPrompt,
      return_ks_in_response: false,
      deep_search_ks: false,
      use_conversation: false
    };

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    let resultText = '';
    await sseClient.streamAgentResponse(
      agentUrl,
      requestPayload,
      headers,
      {
        onChunk: chunk => {
          resultText += chunk;
        }
      },
      options?.signal
    );

    return resultText;
  }
}

