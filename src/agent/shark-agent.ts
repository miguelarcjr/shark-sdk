import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { encode } from 'gpt-tokenizer';
import { jsonrepair } from 'jsonrepair';
import type { AgentOutboundEvent, OutboundBackgroundReviewCompleted } from '../events.js';
import { noopLogger, createFileLogger, type SdkLogger } from '../logger.js';
import { ToolRegistry, type ToolDefinition } from '../tools/tool-registry.js';
import type { AIProvider } from '../providers/provider.interface.js';
import { MemoryStore } from '../memory/memory-store.js';
import { StateDB } from '../memory/state-db.js';
import { HistoryManager } from '../memory/history-manager.js';
import {
  WorkspaceCheckpointer,
  type RewindFilesResult
} from '../memory/workspace-checkpointer.js';
import { SkillManager } from '../tools/skill-manager.js';
import { ProcessManager, MessageQueue } from '../tools/process-manager.js';
import { ForkReviewAgent } from './fork-review-agent.js';
import { PendingApprovalsManager } from './pending-approvals.js';
import { SubagentManager, type SubagentDispatchSpec } from './subagent-manager.js';
import {
  HooksManager,
  type HooksJsonConfig,
  type NamedHookConfig,
  type ExecutorTerminationReason
} from './hooks-manager.js';
import {
  SharkTracer,
  JsonlTraceExporter,
  type TurnUsageMetrics
} from '../telemetry/tracer.js';

export interface LearningLoopConfig {
  enabled?: boolean;
  memoryInterval?: number;
  skillInterval?: number;
  tokenBudget?: number;
}

export interface SharkAgentOptions {
  name?: string;
  role?: string;
  systemPrompt?: string;
  projectRoot?: string;
  sessionId?: string;
  provider?: AIProvider;
  tools?: ToolDefinition<any>[];
  subagents?: SharkAgent[];
  /**
   * Specialist peer agents available for direct conversation handoff (`handoff_to_agent`).
   */
  handoffs?: SharkAgent[];
  subagentManager?: SubagentManager;
  isolation?: 'in-process' | 'process';
  autoApprove?: boolean;
  maxIterations?: number;
  maxTokensBudget?: number;
  skipMemorySnapshot?: boolean;
  learningLoop?: boolean | LearningLoopConfig;
  memoryStore?: MemoryStore;
  stateDb?: StateDB;
  skillManager?: SkillManager;
  approvalsManager?: PendingApprovalsManager;
  /**
   * Lifecycle hooks configuration (`hooks.json` or programmatic `defineHook` specs).
   */
  hooks?: HooksJsonConfig | Array<Record<string, NamedHookConfig>>;
  hooksManager?: HooksManager;
  loadDiskHooks?: boolean;
  /**
   * Workspace file checkpointer for time-travel `/rewind`.
   */
  checkpointer?: WorkspaceCheckpointer;
  /**
   * OpenTelemetry-compatible span tracer.
   */
  tracer?: SharkTracer;
  enableTraceFile?: boolean;
  logger?: SdkLogger;
  enableDebugLog?: boolean;
}

export interface SharkRunOptions {
  sessionId?: string;
  signal?: AbortSignal;
  autoApprove?: boolean;
  onApprovalRequest?: (request: {
    approvalId: string;
    toolName: string;
    toolArgs: any;
  }) => Promise<boolean>;
  /**
   * Callback invoked when a peer-to-peer handoff transfers active session control to another SharkAgent.
   */
  onAgentHandoff?: (targetAgent: SharkAgent) => void;
}

export interface SharkRunResult {
  success: boolean;
  sessionId: string;
  summary: string;
  iterations: number;
  handoffAgent?: string;
  usage?: TurnUsageMetrics;
  error?: string;
}

export interface SharkRewindResult {
  messagesRemoved: number;
  remainingMessages: number;
  files: RewindFilesResult;
}

export class SharkAgent {
  public readonly name: string;
  public readonly role: string;
  public readonly projectRoot: string;
  public readonly toolRegistry: ToolRegistry;
  public readonly subagents = new Map<string, SharkAgent>();
  public readonly handoffs = new Map<string, SharkAgent>();
  public readonly subagentManager: SubagentManager;
  public readonly hooksManager: HooksManager;
  public readonly checkpointer: WorkspaceCheckpointer;
  public readonly tracer: SharkTracer;
  public readonly isolation: 'in-process' | 'process';
  public readonly memoryStore?: MemoryStore;
  public readonly stateDb?: StateDB;
  public readonly skillManager?: SkillManager;
  public readonly forkReviewAgent?: ForkReviewAgent;

  private readonly provider?: AIProvider;
  private readonly approvalsManager?: PendingApprovalsManager;
  private readonly logger: SdkLogger;
  private readonly maxIterations: number;
  private readonly maxTokensBudget?: number;
  private readonly pendingReviewEvents: OutboundBackgroundReviewCompleted[] = [];

  constructor(private readonly options: SharkAgentOptions = {}) {
    this.name = options.name || 'shark-agent';
    this.role = options.role || 'AI Collaborative Developer';
    this.projectRoot = options.projectRoot || process.cwd();
    this.isolation = options.isolation || 'in-process';
    this.provider = options.provider;
    this.memoryStore = options.memoryStore;
    this.stateDb = options.stateDb;
    this.skillManager = options.skillManager;
    this.approvalsManager = options.approvalsManager;

    const defaultDebugLog = options.enableDebugLog ?? !process.env.VITEST;
    this.logger =
      options.logger ||
      (defaultDebugLog
        ? createFileLogger(path.resolve(this.projectRoot, '.shark', 'shark-debug.log'))
        : noopLogger);

    this.maxIterations = options.maxIterations ?? 25;
    this.maxTokensBudget = options.maxTokensBudget;
    this.toolRegistry = new ToolRegistry(options.tools || []);
    this.subagentManager =
      options.subagentManager || new SubagentManager({ projectRoot: this.projectRoot });

    this.hooksManager =
      options.hooksManager ||
      new HooksManager({
        projectRoot: this.projectRoot,
        hooks: options.hooks,
        loadFromDisk: options.loadDiskHooks ?? true,
        logger: this.logger
      });

    this.checkpointer = options.checkpointer || new WorkspaceCheckpointer(this.projectRoot);

    const defaultTraceFile = options.enableTraceFile ?? !process.env.VITEST;
    this.tracer =
      options.tracer ||
      new SharkTracer({
        exporters: defaultTraceFile
          ? [new JsonlTraceExporter(path.resolve(this.projectRoot, '.shark', 'traces.jsonl'))]
          : []
      });

    if (this.stateDb) {
      HistoryManager.setStorageProvider(this.stateDb);
    }

    if (options.subagents) {
      for (const sub of options.subagents) {
        this.subagents.set(sub.name, sub);
      }
    }

    if (options.handoffs) {
      for (const target of options.handoffs) {
        this.handoffs.set(target.name, target);
      }
    }

    const learningEnabled =
      typeof options.learningLoop === 'boolean'
        ? options.learningLoop
        : options.learningLoop?.enabled !== false;

    if (learningEnabled && this.provider && this.memoryStore && this.skillManager) {
      this.forkReviewAgent = new ForkReviewAgent({
        memoryStore: this.memoryStore,
        skillManager: this.skillManager,
        provider: this.provider,
        projectRoot: this.projectRoot,
        tokenBudget:
          typeof options.learningLoop === 'object' ? options.learningLoop.tokenBudget : undefined,
        logger: this.logger,
        onCompleted: evt => {
          this.pendingReviewEvents.push(evt);
        }
      });
    }
  }

  public registerHandoff(agent: SharkAgent): this {
    this.handoffs.set(agent.name, agent);
    return this;
  }

  public getProvider(): AIProvider | undefined {
    return this.provider;
  }

  /**
   * Rewinds both the conversation history AND workspace files on disk for the last `turnsCount` turns.
   */
  public async rewind(
    sessionId: string,
    turnsCount: number = 1,
    options: { restoreFiles?: boolean } = {}
  ): Promise<SharkRewindResult> {
    const historyRes = await HistoryManager.rewindLogicalTurns(
      sessionId,
      turnsCount,
      this.projectRoot
    );
    const filesRes =
      options.restoreFiles !== false
        ? this.checkpointer.rewindTurns(sessionId, turnsCount)
        : { turnsRewound: 0, restoredFiles: [], deletedFiles: [] };

    return {
      messagesRemoved: historyRes.removedCount,
      remainingMessages: historyRes.remainingCount,
      files: filesRes
    };
  }

  private loadRepositoryRules(): string {
    const candidates = [
      path.join(this.projectRoot, '_sharkrc', 'project-context.md'),
      path.join(this.projectRoot, '.sharkrules')
    ];
    const parts: string[] = [];
    for (const file of candidates) {
      try {
        if (fs.existsSync(file)) {
          const content = fs.readFileSync(file, 'utf-8').trim();
          if (content) parts.push(`<repository_context>\n${content}\n</repository_context>`);
        }
      } catch {}
    }
    return parts.join('\n\n');
  }

  public async buildEffectiveSystemPrompt(): Promise<string> {
    const sections: string[] = [];
    if (this.options.systemPrompt) {
      sections.push(this.options.systemPrompt);
    } else {
      sections.push(
        `Você é ${this.name} (${this.role}), um agente de inteligência artificial de engenharia de software.`
      );
    }

    sections.push(this.toolRegistry.buildDynamicToolsPrompt());

    if (this.handoffs.size > 0) {
      const handoffLines = Array.from(this.handoffs.values()).map(
        a => `- '${a.name}': ${a.role}`
      );
      sections.push(
        `🤝 HANDOFF DIRETO ENTRE AGENTES ('handoff_to_agent'):\nVocê pode transferir o controle desta conversa diretamente para um dos seguintes agentes especialistas quando a tarefa pertencer ao domínio deles:\n${handoffLines.join('\n')}\nUse action: { "type": "handoff_to_agent", "args": { "target_agent": "<nome>", "context_summary": "<resumo completo do contexto>", "reason": "<motivo>" } }.`
      );
    }

    const repoRules = this.loadRepositoryRules();
    if (repoRules) {
      sections.push(repoRules);
    }

    if (!this.options.skipMemorySnapshot && this.memoryStore) {
      try {
        const snap = await this.memoryStore.loadSnapshot();
        if (snap.soul) sections.push(`<soul>\n${snap.soul}\n</soul>`);
        if (snap.user) sections.push(`<user_profile>\n${snap.user}\n</user_profile>`);
        if (snap.memory) sections.push(`<project_memory>\n${snap.memory}\n</project_memory>`);
      } catch {}
    }

    if (this.skillManager) {
      try {
        const skillsIdx = await this.skillManager.getSkillsIndexPrompt();
        if (skillsIdx) sections.push(skillsIdx);
      } catch {}
    }

    return sections.join('\n\n');
  }

  private getSessionMessageQueue(sessionId: string): MessageQueue {
    const queue = this.subagentManager.getOrCreateParentQueue(sessionId);
    ProcessManager.getInstance().registerSessionQueue(sessionId, queue);
    return queue;
  }

  /**
   * Streams typed outbound events (`text_delta`, `reasoning_delta`, `tool_progress`, `agent_handoff`, `turn_completed`)
   * as an AsyncGenerator (Claude Agent SDK / Google ADK style).
   */
  public async *stream(
    prompt: string,
    runOptions: SharkRunOptions = {}
  ): AsyncGenerator<AgentOutboundEvent, SharkRunResult, void> {
    const sessionId = runOptions.sessionId || this.options.sessionId || `session_${randomUUID()}`;
    const autoApprove = runOptions.autoApprove ?? this.options.autoApprove ?? true;
    const turnStartMs = Date.now();
    const turnSpan = this.tracer.startSpan({
      name: 'agent.turn',
      attributes: {
        'agent.name': this.name,
        'agent.role': this.role,
        'session.id': sessionId
      }
    });
    const traceId = turnSpan.traceId;
    const turnCheckpointId = this.checkpointer.beginTurn(sessionId);

    let inputTokens = 0;
    let outputTokens = 0;
    let llmCalls = 0;
    let toolCalls = 0;

    if (runOptions.signal?.aborted) {
      turnSpan.end('ERROR', 'Aborted before start');
      const interrupted: AgentOutboundEvent = {
        type: 'turn_interrupted',
        sessionId,
        reason: 'Aborted before start'
      };
      yield interrupted;
      return { success: false, sessionId, summary: '', iterations: 0, error: interrupted.reason };
    }

    this.logger.debug(`Starting stream for agent '${this.name}'`, {
      sessionId,
      traceId,
      promptLength: prompt.length
    });

    if (!this.provider) {
      const usage: TurnUsageMetrics = {
        traceId,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        llmCalls: 0,
        toolCalls: 0,
        durationMs: Math.max(0, Date.now() - turnStartMs)
      };
      turnSpan.end('OK');
      const completedEvent: AgentOutboundEvent = {
        type: 'turn_completed',
        sessionId,
        summary: '',
        usage
      };
      yield completedEvent;
      return {
        success: true,
        sessionId,
        summary: '',
        iterations: 0,
        usage
      };
    }

    const sessionQueue = this.getSessionMessageQueue(sessionId);
    this.forkReviewAgent?.onUserTurn();
    const systemPrompt = await this.buildEffectiveSystemPrompt();
    const handoffTargets = Array.from(this.handoffs.keys());
    const responseJsonSchema = this.toolRegistry.compileStructuredResponseSchema({
      handoffTargets: handoffTargets.length > 0 ? handoffTargets : undefined
    });

    let currentPrompt = prompt;
    let finalSummary = '';
    let iterations = 0;
    let accumulatedTokens = 0;
    let lastActionSignature = '';
    let identicalActionCount = 0;
    let stepIdxCounter = 0;
    let executionNum = 0;
    let continuationActive = false;
    let terminationReason: ExecutorTerminationReason = 'NO_TOOL_CALL';

    // 1. Run SessionStart lifecycle hooks (once per session)
    if (this.hooksManager.hasAnyHooks('SessionStart')) {
      const startOut = await this.hooksManager.runSessionStart({
        conversationId: sessionId,
        lastUserInput: prompt
      });
      const formatted = HooksManager.formatInjectedSteps(startOut.injectSteps);
      for (const md of formatted.userMarkdowns) {
        yield { type: 'text_delta', sessionId, delta: `${md}\n` };
      }
      if (formatted.promptAdditions.length > 0) {
        currentPrompt = `${formatted.promptAdditions.join('\n\n')}\n\n${currentPrompt}`;
      }
    }

    // Outer loop supports Stop hook continuations
    outerLoop: while (true) {
      for (let iter = 0; iter < this.maxIterations; iter++) {
        iterations++;

        if (runOptions.signal?.aborted) {
          terminationReason = 'USER_CANCELED';
          turnSpan.end('ERROR', 'Aborted during turn loop');
          const interrupted: AgentOutboundEvent = {
            type: 'turn_interrupted',
            sessionId,
            reason: 'Aborted during turn loop'
          };
          yield interrupted;
          return {
            success: false,
            sessionId,
            summary: finalSummary,
            iterations,
            error: interrupted.reason
          };
        }

        const queuedNotifications = sessionQueue.drain();
        if (queuedNotifications.length > 0) {
          const notifText = queuedNotifications.map(n => n.content).join('\n\n');
          currentPrompt = `${currentPrompt}\n\n--- BACKGROUND NOTIFICATIONS ---\n${notifText}`;
        }

        // 2. Run PreInvocation lifecycle hooks
        if (this.hooksManager.hasAnyHooks('PreInvocation')) {
          const preInvOut = await this.hooksManager.runPreInvocation({
            conversationId: sessionId,
            lastUserInput: prompt,
            invocationNum: iterations,
            initialNumSteps: stepIdxCounter
          });
          const formatted = HooksManager.formatInjectedSteps(preInvOut.injectSteps);
          for (const md of formatted.userMarkdowns) {
            yield { type: 'text_delta', sessionId, delta: `${md}\n` };
          }
          for (const errMsg of formatted.errorMessages) {
            yield { type: 'log_event', sessionId, level: 'error', message: errMsg };
          }
          if (formatted.promptAdditions.length > 0) {
            currentPrompt = `${currentPrompt}\n\n${formatted.promptAdditions.join('\n\n')}`;
          }
          if (preInvOut.terminationBehavior === 'terminate') {
            terminationReason = 'TERMINAL_CUSTOM_HOOK';
            finalSummary =
              formatted.errorMessages.join('\n') || 'Execution terminated by PreInvocation hook.';
            break;
          }
        }

        const promptTokens = encode(currentPrompt).length + encode(systemPrompt).length;
        inputTokens += promptTokens;
        if (this.maxTokensBudget) {
          accumulatedTokens += encode(currentPrompt).length;
          if (accumulatedTokens > this.maxTokensBudget) {
            terminationReason = 'MAX_TOKEN_BUDGET_EXCEEDED';
            finalSummary = `[Token Budget Exceeded (${accumulatedTokens}/${this.maxTokensBudget})]: Finalizando turno com o progresso atual.`;
            yield { type: 'text_delta', sessionId, delta: finalSummary };
            break;
          }
        }

        const bufferedEvents: AgentOutboundEvent[] = [];
        const llmSpan = this.tracer.startSpan({
          traceId,
          parentSpanId: turnSpan.spanId,
          name: 'llm.chat',
          kind: 'CLIENT',
          attributes: {
            'gen_ai.system': this.name,
            'gen_ai.request.iteration': iterations,
            'gen_ai.usage.input_tokens': promptTokens
          }
        });

        llmCalls++;
        const response = await this.provider.streamChat(currentPrompt, {
          conversationId: sessionId,
          agentType: this.name,
          systemPrompt,
          responseJsonSchema,
          signal: runOptions.signal,
          onReasoningChunk: chunk => {
            bufferedEvents.push({
              type: 'reasoning_delta',
              sessionId,
              delta: chunk
            });
          }
        });

        const completionTokens = encode(
          JSON.stringify({
            thought: response.thought,
            action: response.action,
            actions: response.actions,
            summary: response.summary
          })
        ).length;
        outputTokens += completionTokens;
        llmSpan.setAttribute('gen_ai.usage.output_tokens', completionTokens);
        llmSpan.end('OK');

        this.logger.debug(`[LLM_RESPONSE] Iteration ${iterations}`, {
          sessionId,
          traceId,
          thought: response.thought,
          action: response.action,
          actionsCount: response.actions?.length ?? (response.action ? 1 : 0),
          summary: response.summary
        });

        for (const evt of bufferedEvents) {
          yield evt;
        }

        if (response.thought) {
          yield {
            type: 'reasoning_delta',
            sessionId,
            delta: response.thought
          };
        }

        const actions = response.actions?.length
          ? response.actions
          : response.action
            ? [response.action]
            : [];

        if (actions.length === 0) {
          terminationReason = 'NO_TOOL_CALL';
          finalSummary = response.summary || response.message || '';
          if (finalSummary) {
            yield {
              type: 'text_delta',
              sessionId,
              delta: finalSummary
            };
          }
          break;
        }

        const observations: string[] = [];
        let shouldExitLoop = false;

        for (const act of actions) {
          stepIdxCounter++;
          let actionType = act.type;
          let rawActionArgs = act.args && typeof act.args === 'object' ? act.args : act;

          // Bridge fallback: unwrap tool_call { name, arguments } into a registered tool when not registered literally
          if (
            actionType === 'tool_call' &&
            !this.toolRegistry.has('tool_call') &&
            typeof rawActionArgs?.name === 'string' &&
            this.toolRegistry.has(rawActionArgs.name)
          ) {
            actionType = rawActionArgs.name;
            const nestedArgs = rawActionArgs.arguments;
            if (typeof nestedArgs === 'string') {
              try {
                rawActionArgs = JSON.parse(nestedArgs);
              } catch {
                try {
                  rawActionArgs = JSON.parse(jsonrepair(nestedArgs));
                } catch {
                  rawActionArgs = {};
                }
              }
            } else if (nestedArgs && typeof nestedArgs === 'object') {
              rawActionArgs = nestedArgs;
            } else {
              rawActionArgs = {};
            }
          }

          if (actionType === 'talk_with_user' || actionType === 'complete_task') {
            terminationReason = 'TERMINAL_STEP_TYPE';
            finalSummary =
              rawActionArgs.content ||
              rawActionArgs.summary ||
              act.content ||
              act.summary ||
              response.summary ||
              response.message ||
              '';
            if (finalSummary) {
              yield {
                type: 'text_delta',
                sessionId,
                delta: finalSummary
              };
            }
            shouldExitLoop = true;
            break;
          }

          // Peer-to-peer Agent Handoff
          if (actionType === 'handoff_to_agent') {
            const targetName = rawActionArgs.target_agent || act.target_agent;
            const contextSummary = rawActionArgs.context_summary || act.context_summary || prompt;
            const handoffReason = rawActionArgs.reason || act.reason || '';
            const targetAgent = this.handoffs.get(targetName);

            if (!targetAgent) {
              observations.push(
                `[Action handoff_to_agent Failed]: Agente '${targetName}' não encontrado. Agentes disponíveis para handoff: [${Array.from(this.handoffs.keys()).join(', ')}].`
              );
              continue;
            }

            const handoffSpan = this.tracer.startSpan({
              traceId,
              parentSpanId: turnSpan.spanId,
              name: `agent.handoff:${targetAgent.name}`,
              attributes: {
                'handoff.from': this.name,
                'handoff.to': targetAgent.name,
                'handoff.reason': handoffReason
              }
            });

            runOptions.onAgentHandoff?.(targetAgent);

            yield {
              type: 'agent_handoff',
              sessionId,
              fromAgent: this.name,
              toAgent: targetAgent.name,
              reason: handoffReason,
              contextSummary
            };

            const handoffPrompt = `[HANDOFF RECEBIDO DE '${this.name}' (${this.role})]\nMotivo: ${handoffReason || 'Transferência para especialista'}\nContexto transferido:\n${contextSummary}`;
            const targetGen = targetAgent.stream(handoffPrompt, runOptions);
            let targetNext = await targetGen.next();
            while (!targetNext.done) {
              // Forward all events except duplicate turn_completed (we emit the unified turn_completed below)
              if (targetNext.value.type !== 'turn_completed') {
                yield targetNext.value;
              }
              targetNext = await targetGen.next();
            }

            const targetResult = targetNext.value;
            if (targetResult.usage) {
              inputTokens += targetResult.usage.inputTokens;
              outputTokens += targetResult.usage.outputTokens;
              llmCalls += targetResult.usage.llmCalls;
              toolCalls += targetResult.usage.toolCalls;
            }
            handoffSpan.end(targetResult.success ? 'OK' : 'ERROR');
            turnSpan.end(targetResult.success ? 'OK' : 'ERROR');

            const totalUsage: TurnUsageMetrics = {
              traceId,
              inputTokens,
              outputTokens,
              totalTokens: inputTokens + outputTokens,
              llmCalls,
              toolCalls,
              durationMs: Math.max(0, Date.now() - turnStartMs)
            };

            yield {
              type: 'turn_completed',
              sessionId,
              summary: targetResult.summary,
              usage: totalUsage
            };

            return {
              success: targetResult.success,
              sessionId,
              summary: targetResult.summary,
              iterations: iterations + targetResult.iterations,
              handoffAgent: targetAgent.name,
              usage: totalUsage,
              error: targetResult.error
            };
          }

          if (actionType === 'notify_user') {
            const msg = rawActionArgs.content || act.content || response.summary || '';
            if (msg) {
              yield { type: 'text_delta', sessionId, delta: `${msg}\n` };
              yield { type: 'log_event', sessionId, level: 'info', message: msg };
            }
            observations.push(`[Action notify_user Success]: Notificação enviada ao usuário.`);
            continue;
          }

          if (actionType === 'wait') {
            const waitSeconds = Number(
              rawActionArgs.duration_seconds ?? act.duration_seconds ?? 15
            );
            yield {
              type: 'tool_progress',
              sessionId,
              toolName: 'wait',
              status: 'running',
              details: `Waiting up to ${waitSeconds}s for background processes or subagents`
            };

            const hasItems = await sessionQueue.waitForEvent(waitSeconds * 1000);
            const drained = hasItems ? sessionQueue.drain() : [];
            const waitOutput =
              drained.length > 0
                ? `[Action wait Success - ${drained.length} event(s) received]:\n${drained.map(d => d.content).join('\n\n')}`
                : `[Action wait Completed]: Nenhum novo evento recebido após ${waitSeconds}s.`;

            yield {
              type: 'tool_progress',
              sessionId,
              toolName: 'wait',
              status: 'completed',
              details: waitOutput.slice(0, 200)
            };
            observations.push(waitOutput);
            continue;
          }

          if (actionType === 'invoke_subagent') {
            const specs: SubagentDispatchSpec[] = [];
            if (Array.isArray(rawActionArgs.Subagents) && rawActionArgs.Subagents.length > 0) {
              for (const s of rawActionArgs.Subagents) {
                specs.push({
                  TypeName: s.TypeName || 'subagent',
                  Role: s.Role || 'Specialist Subagent',
                  Prompt: s.Prompt || ''
                });
              }
            } else {
              let promptContent = rawActionArgs.prompt || rawActionArgs.Prompt || '';
              const taskFile = rawActionArgs.task_file || act.task_file;
              if (!promptContent && taskFile) {
                try {
                  const resolvedTask = path.resolve(this.projectRoot, taskFile);
                  if (fs.existsSync(resolvedTask)) {
                    promptContent = fs.readFileSync(resolvedTask, 'utf-8');
                  }
                } catch {}
              }
              specs.push({
                TypeName: rawActionArgs.type_name || rawActionArgs.TypeName || 'subagent',
                Role: rawActionArgs.role || rawActionArgs.Role || 'Specialist Subagent',
                Prompt: promptContent
              });
            }

            yield {
              type: 'tool_progress',
              sessionId,
              toolName: 'invoke_subagent',
              status: 'running',
              details: `Dispatching ${specs.length} subagent(s)`
            };

            const subSpan = this.tracer.startSpan({
              traceId,
              parentSpanId: turnSpan.spanId,
              name: 'subagent.dispatch',
              attributes: {
                'subagent.count': specs.length
              }
            });

            const states = this.subagentManager.dispatchParallel({
              parentSessionId: sessionId,
              specs,
              signal: runOptions.signal,
              autoApprove,
              resolveAgent: spec =>
                this.subagents.get(spec.TypeName) ||
                new SharkAgent({
                  name: spec.TypeName,
                  role: spec.Role,
                  projectRoot: this.projectRoot,
                  provider: this.provider,
                  tools: this.toolRegistry.list(),
                  isolation: this.isolation,
                  autoApprove,
                  skipMemorySnapshot: true,
                  learningLoop: false,
                  tracer: this.tracer,
                  logger: this.logger
                })
            });

            if (states.length === 1 && states[0].promise && !rawActionArgs.async) {
              const subRes = await states[0].promise;
              subSpan.end(subRes?.success !== false ? 'OK' : 'ERROR');
              sessionQueue.drain();
              yield {
                type: 'tool_progress',
                sessionId,
                toolName: 'invoke_subagent',
                status: subRes?.success !== false ? 'completed' : 'failed',
                details: states[0].summary
              };
              observations.push(
                `[Action invoke_subagent(${specs[0].TypeName}) Completed]:\n${states[0].summary}`
              );
            } else {
              subSpan.end('OK');
              const ids = states.map(s => `${s.role} (${s.id})`).join(', ');
              yield {
                type: 'tool_progress',
                sessionId,
                toolName: 'invoke_subagent',
                status: 'completed',
                details: `Started in parallel: ${ids}`
              };
              observations.push(
                `[Action invoke_subagent Dispatched]: ${states.length} subagente(s) iniciados em paralelo: ${ids}. Use 'wait' para aguardar a conclusão.`
              );
            }
            continue;
          }

          // Loop breaker detection
          const currentSignature = `${actionType}:${JSON.stringify(rawActionArgs)}`;
          if (currentSignature === lastActionSignature) {
            identicalActionCount++;
            if (identicalActionCount >= 3) {
              observations.push(
                `⚠️ [LOOP BREAKER]: Você executou '${actionType}' com os mesmos argumentos 3 vezes seguidas. Mude sua abordagem ou conclua com 'complete_task'.`
              );
              continue;
            }
          } else {
            lastActionSignature = currentSignature;
            identicalActionCount = 1;
          }

          const toolDef = this.toolRegistry.get(actionType);
          if (!toolDef) {
            observations.push(
              `[Action ${actionType} Failed]: Ferramenta '${actionType}' não encontrada ou desativada neste agente. Ferramentas ativas: [${this.toolRegistry.listNames().join(', ')}].`
            );
            continue;
          }

          // 3. Run PreToolUse lifecycle hooks
          const toolCallId = `toolu_${randomUUID().slice(0, 8)}`;
          let effectiveArgs = { ...rawActionArgs };
          let rewrittenKeys: string[] = [];
          let hookDecision: 'allow' | 'deny' | 'ask' | 'force_ask' = 'allow';
          let hookReason: string | undefined;

          if (this.hooksManager.hasAnyHooks('PreToolUse')) {
            const preToolRes = await this.hooksManager.runPreToolUse({
              conversationId: sessionId,
              lastUserInput: prompt,
              toolCallId,
              toolName: actionType,
              toolArgs: effectiveArgs,
              stepIdx: stepIdxCounter
            });
            effectiveArgs = preToolRes.effectiveArgs;
            rewrittenKeys = preToolRes.rewrittenKeys;
            hookDecision = preToolRes.decision;
            hookReason = preToolRes.reason;
          }

          if (hookDecision === 'deny') {
            const denyMsg = `[Action ${actionType} Blocked by PreToolUse Hook]: ${hookReason || 'Execution denied.'}`;
            yield {
              type: 'tool_progress',
              sessionId,
              toolName: actionType,
              status: 'failed',
              error: denyMsg
            };
            observations.push(denyMsg);
            continue;
          }

          const requiresUserConfirm =
            hookDecision === 'force_ask' ||
            hookDecision === 'ask' ||
            (toolDef.sensitive && !autoApprove && !this.hooksManager.isPermissionOverridden(actionType, effectiveArgs));

          if (requiresUserConfirm) {
            const approvalId = this.approvalsManager
              ? this.approvalsManager.createApproval({
                  sessionId,
                  checkpointMessageId: `chk_${randomUUID()}`,
                  toolName: actionType,
                  toolArgs: effectiveArgs
                }).id
              : randomUUID();

            yield {
              type: 'action_approval_request',
              sessionId,
              approvalId,
              toolName: actionType,
              toolArgs: effectiveArgs,
              riskLevel: 'high',
              ttlMs: 600_000,
              fallbackText: hookReason || `Tool '${actionType}' requires user approval.`
            };

            if (runOptions.onApprovalRequest) {
              const approved = await runOptions.onApprovalRequest({
                approvalId,
                toolName: actionType,
                toolArgs: effectiveArgs
              });
              if (!approved) {
                observations.push(`[Action ${actionType} Rejected]: User denied approval.`);
                continue;
              }
            }
          }

          // Capture pre-mutation file snapshot for WorkspaceCheckpointer
          if (
            (actionType === 'modify_file' ||
              actionType === 'create_file' ||
              actionType === 'delete_file') &&
            typeof effectiveArgs.path === 'string'
          ) {
            this.checkpointer.captureBeforeMutation(sessionId, effectiveArgs.path, turnCheckpointId);
          }

          yield {
            type: 'tool_progress',
            sessionId,
            toolName: actionType,
            status: 'running',
            details: JSON.stringify(effectiveArgs)
          };

          this.forkReviewAgent?.onToolIteration();
          const outboundFromTool: AgentOutboundEvent[] = [];
          const toolStartMs = Date.now();
          toolCalls++;

          const toolSpan = this.tracer.startSpan({
            traceId,
            parentSpanId: turnSpan.spanId,
            name: `tool.execute:${actionType}`,
            attributes: {
              'tool.name': actionType,
              'tool.call_id': toolCallId
            }
          });

          this.logger.info(`[TOOL_CALL] ${actionType}`, {
            sessionId,
            traceId,
            toolName: actionType,
            args: effectiveArgs
          });

          const execResult = await this.toolRegistry.execute(actionType, effectiveArgs, {
            sessionId,
            projectRoot: this.projectRoot,
            signal: runOptions.signal,
            logger: this.logger,
            emitOutbound: evt => outboundFromTool.push(evt)
          });

          toolSpan.end(execResult.success ? 'OK' : 'ERROR', execResult.success ? undefined : execResult.output.slice(0, 200));

          this.logger.info(`[TOOL_RESULT] ${actionType}`, {
            sessionId,
            traceId,
            toolName: actionType,
            success: execResult.success,
            durationMs: Date.now() - toolStartMs,
            outputPreview: execResult.output.slice(0, 500)
          });

          for (const toolEvt of outboundFromTool) {
            yield toolEvt;
          }

          // Prefix notice if PreToolUse hook rewrote arguments
          let finalToolOutput = execResult.output;
          if (rewrittenKeys.length > 0) {
            finalToolOutput = `[Hook Notice: PreToolUse hook rewrote argument keys: ${rewrittenKeys.join(', ')}]\n${finalToolOutput}`;
          }

          // 4. Run PostToolUse lifecycle hooks
          if (this.hooksManager.hasAnyHooks('PostToolUse')) {
            const postToolOut = await this.hooksManager.runPostToolUse({
              conversationId: sessionId,
              lastUserInput: prompt,
              toolCallId,
              toolName: actionType,
              toolArgs: effectiveArgs,
              stepIdx: stepIdxCounter,
              output: finalToolOutput,
              error: execResult.success ? undefined : finalToolOutput
            });
            const formatted = HooksManager.formatInjectedSteps(postToolOut.injectSteps);
            if (formatted.promptAdditions.length > 0) {
              finalToolOutput = `${finalToolOutput}\n\n${formatted.promptAdditions.join('\n\n')}`;
            }
          }

          yield {
            type: 'tool_progress',
            sessionId,
            toolName: actionType,
            status: execResult.success ? 'completed' : 'failed',
            details: finalToolOutput.slice(0, 200),
            error: execResult.success ? undefined : finalToolOutput
          };

          observations.push(finalToolOutput);
        }

        // 5. Run PostInvocation lifecycle hooks
        if (this.hooksManager.hasAnyHooks('PostInvocation')) {
          const postInvOut = await this.hooksManager.runPostInvocation({
            conversationId: sessionId,
            lastUserInput: prompt,
            invocationNum: iterations,
            initialNumSteps: stepIdxCounter
          });
          const formatted = HooksManager.formatInjectedSteps(postInvOut.injectSteps);
          for (const md of formatted.userMarkdowns) {
            yield { type: 'text_delta', sessionId, delta: `${md}\n` };
          }
          for (const errMsg of formatted.errorMessages) {
            yield { type: 'log_event', sessionId, level: 'error', message: errMsg };
          }
          if (formatted.promptAdditions.length > 0) {
            observations.push(...formatted.promptAdditions);
          }
          if (postInvOut.terminationBehavior === 'terminate') {
            terminationReason = 'TERMINAL_CUSTOM_HOOK';
            finalSummary =
              formatted.errorMessages.join('\n') || finalSummary || 'Terminated by PostInvocation hook.';
            shouldExitLoop = true;
          } else if (postInvOut.terminationBehavior === 'force_continue') {
            shouldExitLoop = false;
            if (observations.length === 0) {
              observations.push('[PostInvocation Hook]: Continue execution.');
            }
          }
        }

        while (this.pendingReviewEvents.length > 0) {
          const revEvt = this.pendingReviewEvents.shift()!;
          yield revEvt;
        }

        if (shouldExitLoop) {
          break;
        }

        currentPrompt = observations.join('\n\n');
        if (iter === this.maxIterations - 1) {
          terminationReason = 'MAX_INVOCATIONS';
        }
      }

      // 6. Run Stop lifecycle hooks before exiting the turn
      if (this.hooksManager.hasAnyHooks('Stop')) {
        executionNum++;
        const stopOut = await this.hooksManager.runStop({
          conversationId: sessionId,
          lastUserInput: prompt,
          executionNum,
          terminationReason,
          fullyIdle: true,
          continuationActive
        });
        if (stopOut.decision === 'continue' && executionNum <= 3) {
          continuationActive = true;
          currentPrompt = `[Stop Hook Continuation]: ${stopOut.reason || 'Please continue until all goals are met.'}`;
          continue outerLoop;
        }
      }

      break outerLoop;
    }

    if (this.forkReviewAgent) {
      const history = await HistoryManager.getRawHistory(sessionId, this.projectRoot);
      await this.forkReviewAgent.maybeTriggerReview(sessionId, history);
      while (this.pendingReviewEvents.length > 0) {
        const revEvt = this.pendingReviewEvents.shift()!;
        yield revEvt;
      }
    }

    const usage: TurnUsageMetrics = {
      traceId,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      llmCalls,
      toolCalls,
      durationMs: Math.max(0, Date.now() - turnStartMs)
    };

    turnSpan.setAttributes({
      'gen_ai.usage.input_tokens': inputTokens,
      'gen_ai.usage.output_tokens': outputTokens,
      'gen_ai.usage.total_tokens': usage.totalTokens,
      'agent.iterations': iterations,
      'agent.tool_calls': toolCalls
    });
    turnSpan.end('OK');

    const completedEvent: AgentOutboundEvent = {
      type: 'turn_completed',
      sessionId,
      summary: finalSummary,
      usage
    };
    yield completedEvent;

    return {
      success: true,
      sessionId,
      summary: finalSummary,
      iterations,
      usage
    };
  }

  /**
   * Runs a full agent turn loop and resolves with the final result.
   */
  public async run(prompt: string, runOptions: SharkRunOptions = {}): Promise<SharkRunResult> {
    const iterator = this.stream(prompt, runOptions);
    let next = await iterator.next();
    while (!next.done) {
      next = await iterator.next();
    }
    return next.value;
  }
}
