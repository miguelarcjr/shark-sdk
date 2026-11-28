import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { encode } from 'gpt-tokenizer';
import { MemoryStore } from '../memory/memory-store.js';
import { SkillManager } from '../tools/skill-manager.js';
import type { AIProvider } from '../providers/provider.interface.js';
import { buildReviewSystemPrompt } from './review-prompts.js';
import type { OutboundBackgroundReviewCompleted } from '../events.js';
import { type SdkLogger, noopLogger } from '../logger.js';

export interface ForkReviewAgentOptions {
  memoryStore: MemoryStore;
  skillManager: SkillManager;
  provider: AIProvider;
  projectRoot?: string;
  tokenBudget?: number;
  logger?: SdkLogger;
  onCompleted?: (event: OutboundBackgroundReviewCompleted) => void;
}

export class ForkReviewAgent {
  public turnsSinceMemory: number = 0;
  public itersSinceSkill: number = 0;
  public isReviewing: boolean = false;
  public currentReviewPromise?: Promise<void>;

  private memoryStore: MemoryStore;
  private skillManager: SkillManager;
  private provider: AIProvider;
  private projectRoot: string;
  private tokenBudget: number;
  private logger: SdkLogger;
  private onCompleted?: (event: OutboundBackgroundReviewCompleted) => void;

  public static readonly MEMORY_INTERVAL = 10;
  public static readonly SKILL_INTERVAL = 10;
  public static readonly DEFAULT_TOKEN_BUDGET = 40000;

  constructor(options: ForkReviewAgentOptions) {
    this.memoryStore = options.memoryStore;
    this.skillManager = options.skillManager;
    this.provider = options.provider;
    this.projectRoot = options.projectRoot || process.cwd();
    this.tokenBudget = options.tokenBudget ?? ForkReviewAgent.DEFAULT_TOKEN_BUDGET;
    this.logger = options.logger || noopLogger;
    this.onCompleted = options.onCompleted;
  }

  onUserTurn(): void {
    this.turnsSinceMemory++;
  }

  onToolIteration(): void {
    this.itersSinceSkill++;
  }

  shouldTrigger(): { trigger: boolean; reviewMemory: boolean; reviewSkills: boolean } {
    const reviewMemory = this.turnsSinceMemory >= ForkReviewAgent.MEMORY_INTERVAL;
    const reviewSkills = this.itersSinceSkill >= ForkReviewAgent.SKILL_INTERVAL;
    return {
      trigger: reviewMemory || reviewSkills,
      reviewMemory,
      reviewSkills
    };
  }

  async maybeTriggerReview(
    sessionId: string,
    history: Array<{ role: string; content: string }>
  ): Promise<void> {
    const { trigger, reviewMemory, reviewSkills } = this.shouldTrigger();
    if (!trigger || this.isReviewing) {
      return;
    }
    const p = this.executeReview({
      sessionId,
      history,
      reviewMemory,
      reviewSkills
    }).catch(err => {
      this.logger.warn('Background review failed', { error: err.message });
    });
    this.currentReviewPromise = p;
  }

  async triggerManualReview(
    sessionId: string,
    history: Array<{ role: string; content: string }>,
    focus?: string
  ): Promise<boolean> {
    if (this.isReviewing) {
      return false;
    }
    await this.executeReview({
      sessionId,
      history,
      reviewMemory: true,
      reviewSkills: true,
      refineFocus: focus
    });
    return true;
  }

  private async executeReview(options: {
    sessionId: string;
    history: Array<{ role: string; content: string }>;
    reviewMemory: boolean;
    reviewSkills: boolean;
    refineFocus?: string;
  }): Promise<void> {
    this.isReviewing = true;
    const reviewSessionId = `review_${crypto.randomUUID()}`;
    let accumulatedTokens = 0;
    let memoryUpdated = false;
    let skillUpdated: string | undefined;

    try {
      const systemPrompt = buildReviewSystemPrompt({
        reviewMemory: options.reviewMemory,
        reviewSkills: options.reviewSkills,
        refineFocus: options.refineFocus
      });

      const recentSlice = options.history.slice(-15);
      let promptText = `CONVERSATION SNAPSHOT TO REVIEW:\n\n`;
      for (const msg of recentSlice) {
        promptText += `[${msg.role.toUpperCase()}]:\n${msg.content}\n\n`;
      }
      promptText += `Inspect the above interactions and execute any necessary memory updates or skill management actions. If no updates are needed, call complete_task explaining why.`;

      accumulatedTokens += encode(systemPrompt).length + encode(promptText).length;

      let currentPrompt = promptText;
      let loopActive = true;

      while (loopActive) {
        if (accumulatedTokens >= this.tokenBudget) {
          this.logger.debug('Token budget exceeded for review loop', {
            accumulatedTokens,
            budget: this.tokenBudget
          });
          break;
        }

        const response = await this.provider.streamChat(currentPrompt, {
          conversationId: reviewSessionId,
          agentType: 'fork_review_agent',
          systemPrompt
        });

        const actions = response.actions || [];
        if (actions.length === 0) {
          loopActive = false;
          break;
        }

        const actionObservations: string[] = [];

        for (const act of actions) {
          const actionType = act.type;

          if (actionType === 'memory') {
            const memAction = act.action || 'read';
            const target = (act.target || 'memory') as 'memory' | 'user';

            if (memAction === 'remove') {
              actionObservations.push(
                `[Action memory rejected]: Delete Gate active. Autonomous removal in background mode is prohibited.`
              );
              continue;
            }

            try {
              if (memAction === 'read') {
                const text = await this.memoryStore.readFile(target);
                actionObservations.push(`[Action memory read(${target}) Success]:\n${text}`);
              } else if (memAction === 'add' || memAction === 'replace') {
                const res = await this.memoryStore.updateFile(
                  target,
                  memAction,
                  act.content || '',
                  act.old_str || undefined
                );
                memoryUpdated = true;
                actionObservations.push(`[Action memory ${memAction}(${target}) Success]: ${res.usage}`);
              }
            } catch (err: any) {
              actionObservations.push(`[Action memory Failed]: ${err.message}`);
            }
          } else if (actionType === 'skill_view' && act.name) {
            try {
              const skillContent = await this.skillManager.viewSkill(
                act.name,
                act.file_path || undefined,
                reviewSessionId
              );
              actionObservations.push(`[Action skill_view(${act.name}) Success]:\n${skillContent}`);
            } catch (err: any) {
              actionObservations.push(`[Action skill_view Failed]: ${err.message}`);
            }
          } else if (actionType === 'skills_list') {
            try {
              const list = await this.skillManager.listSkills(act.query || undefined);
              actionObservations.push(`[Action skills_list Success]:\n${list}`);
            } catch (err: any) {
              actionObservations.push(`[Action skills_list Failed]: ${err.message}`);
            }
          } else if (actionType === 'skill_manage' && act.name && act.action) {
            try {
              const res = await this.skillManager.manageSkill({
                action: act.action as 'create' | 'edit' | 'patch' | 'write_file' | 'remove_file' | 'delete',
                name: act.name,
                content: act.content || undefined,
                file_path: act.file_path || undefined,
                old_string: act.old_string || undefined,
                new_string: act.new_string || undefined,
                scope: act.scope === 'global' ? 'global' : 'local'
              });
              if (res.status === 'success') {
                skillUpdated = act.name;
                actionObservations.push(`[Action skill_manage(${act.action}, ${act.name}) Success]: ${res.message}`);
              } else {
                actionObservations.push(`[Action skill_manage(${act.action}, ${act.name}) ${res.status}]: ${res.message}`);
              }
            } catch (err: any) {
              actionObservations.push(`[Action skill_manage Failed]: ${err.message}`);
            }
          } else if (actionType === 'read_file') {
            try {
              const filePath = path.resolve(this.projectRoot, act.path || act.file_path || '');
              const content = await fs.readFile(filePath, 'utf-8');
              actionObservations.push(`[Action read_file(${filePath}) Success]:\n${content.slice(0, 3000)}`);
            } catch (err: any) {
              actionObservations.push(`[Action read_file Failed]: ${err.message}`);
            }
          } else if (actionType === 'complete_task' || actionType === 'talk_with_user') {
            loopActive = false;
            break;
          } else {
            actionObservations.push(
              `[Action ${actionType} Rejected]: Tool '${actionType}' is not allowed in background review mode.`
            );
          }
        }

        if (!loopActive) break;

        currentPrompt = `TOOL EXECUTION RESULTS:\n${actionObservations.join('\n\n')}\n\nContinue with next actions or call complete_task to finish.`;
        accumulatedTokens += encode(currentPrompt).length;
      }

      if (options.reviewMemory) this.turnsSinceMemory = 0;
      if (options.reviewSkills) this.itersSinceSkill = 0;

      if (memoryUpdated || skillUpdated) {
        this.onCompleted?.({
          type: 'background_review_completed',
          sessionId: options.sessionId,
          memoryUpdated,
          skillUpdated
        });
      }
    } finally {
      this.isReviewing = false;
    }
  }
}

