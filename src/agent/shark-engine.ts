import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs';
import type { AgentInboundEvent, AgentOutboundEvent } from '../events.js';
import type { AgentChannelAdapter } from '../adapters/index.js';
import { SharkAgent } from './shark-agent.js';
import { SessionLeaseManager } from './session-lease.js';
import { PendingApprovalsManager } from './pending-approvals.js';
import {
  SlashCommandRegistry,
  createBuiltinSlashCommands,
  type SlashCommandDefinition
} from './slash-commands.js';
import { type SdkLogger, noopLogger, createFileLogger } from '../logger.js';
import { CronStorage } from '../cron/cron-storage.js';
import { CronScheduler } from '../cron/cron-scheduler.js';
import { CronExecutor, type ExecutorRunResult } from '../cron/cron-executor.js';
import { CronToolHandler } from '../cron/cron-tool-handler.js';
import { CronDeliveryMirror } from '../cron/cron-delivery-mirror.js';
import type { CronJob } from '../cron/cron-types.js';
import { createProviderFromConfig, loadSharkConfig } from '../providers/config-loader.js';
import { codingToolsPreset, type CodingToolsPresetOptions } from '../tools/coding-tools-preset.js';
import { MemoryStore } from '../memory/memory-store.js';
import { StateDB } from '../memory/state-db.js';
import { HistoryManager } from '../memory/history-manager.js';
import type { ToolDefinition } from '../tools/tool-registry.js';

export interface SharkEngineOptions {
  /**
   * Optional pre-configured SharkAgent instance.
   * When omitted, SharkEngine automatically provisions per-session SharkAgent instances
   * isolated to each session's workspace directory.
   */
  agent?: SharkAgent;
  /**
   * Optional custom factory for creating a SharkAgent per session workspace.
   */
  agentFactory?: (context: {
    sessionId: string;
    workspacePath: string;
    globalDir?: string;
    cronScheduler: CronScheduler;
  }) => Promise<SharkAgent> | SharkAgent;
  /**
   * Extra custom tools to register on auto-provisioned session agents.
   */
  tools?: ToolDefinition<any>[];
  /**
   * Preset options (e.g. exclude / only) for auto-provisioned session agents.
   */
  presetOptions?: Omit<CodingToolsPresetOptions, 'cronScheduler'>;
  sessionId?: string;
  projectRoot?: string;
  keepSchedulerRunning?: boolean;
  leaseManager?: SessionLeaseManager;
  approvalsManager?: PendingApprovalsManager;
  slashCommands?: SlashCommandDefinition[];
  enableBuiltinSlashCommands?: boolean;
  autoApprove?: boolean;
  auto?: boolean;
  logger?: SdkLogger;
}

/**
 * Persistent Multi-Channel Engine (Harness Bridge) for shark-sdk.
 * Connects multiple AgentChannelAdapters (CLI, WhatsApp, WebSockets, Cron)
 * to SharkAgent instances with SQLite session turn leases, approval gates,
 * per-session workspace isolation, Cron scheduler, and extensible Slash Commands.
 */
export class SharkEngine {
  public readonly sessionId: string;
  public projectRoot: string;
  public readonly slashCommands: SlashCommandRegistry;
  private adapters = new Map<string, AgentChannelAdapter>();
  private activeControllers = new Map<string, AbortController>();
  private pendingApprovalResolvers = new Map<string, (approved: boolean) => void>();
  private pendingClarifyResolvers = new Map<string, (answer: string | null) => void>();
  private sessionWorkspaces = new Map<string, string>();
  private sessionGlobalDirs = new Map<string, string>();
  private sessionAgents = new Map<string, SharkAgent>();
  private leaseManager: SessionLeaseManager;
  private approvalsManager: PendingApprovalsManager;
  private cronStorage: CronStorage;
  private cronScheduler: CronScheduler;
  private cronExecutor: CronExecutor;
  private cronToolHandler: CronToolHandler;
  private keepSchedulerRunning: boolean;
  private autoApprove: boolean;
  private logger: SdkLogger;
  private holderId = `engine_${randomUUID()}`;

  constructor(private readonly options: SharkEngineOptions = {}) {
    this.sessionId = options.sessionId || `session_${Date.now()}`;
    this.projectRoot = options.projectRoot || process.cwd();
    this.leaseManager = options.leaseManager || new SessionLeaseManager();
    this.approvalsManager = options.approvalsManager || new PendingApprovalsManager();
    this.autoApprove = options.autoApprove ?? options.auto ?? true;
    this.keepSchedulerRunning = options.keepSchedulerRunning ?? false;
    this.logger =
      options.logger ||
      (!process.env.VITEST
        ? createFileLogger(path.resolve(this.projectRoot, '.shark', 'shark-debug.log'))
        : noopLogger);
    this.slashCommands = new SlashCommandRegistry();

    if (options.enableBuiltinSlashCommands !== false) {
      for (const cmd of createBuiltinSlashCommands(this.slashCommands)) {
        this.slashCommands.register(cmd);
      }
    }

    if (options.slashCommands) {
      for (const customCmd of options.slashCommands) {
        this.slashCommands.register(customCmd);
      }
    }

    const cronDir = path.resolve(this.projectRoot, '.shark', 'cron');
    this.cronStorage = new CronStorage(cronDir);
    this.cronScheduler = new CronScheduler({
      storage: this.cronStorage,
      storageProvider: () => this.getAllCronStorages()
    });
    this.cronExecutor = new CronExecutor({
      storage: this.cronStorage,
      projectRoot: this.projectRoot
    });
    this.cronToolHandler = new CronToolHandler({
      storage: this.cronStorage,
      scheduler: this.cronScheduler,
      originChannel: 'cli',
      originRecipientId: 'local',
      projectRoot: this.projectRoot
    });

    this.cronScheduler.setJobDispatcher(async job => {
      const result = await this.cronExecutor.execute(job);
      await this.deliverCronResult(job, result);
    });

    if (this.keepSchedulerRunning) {
      this.cronScheduler.start();
    }
  }

  public getAllCronStorages(): CronStorage[] {
    const storagesMap = new Map<string, CronStorage>();
    storagesMap.set(this.cronStorage.getDbPath(), this.cronStorage);

    for (const wsPath of this.sessionWorkspaces.values()) {
      try {
        const storage = new CronStorage(path.resolve(wsPath, '.shark', 'cron'));
        storagesMap.set(storage.getDbPath(), storage);
      } catch {}
    }

    const workspacesRoot =
      process.env.SHARK_WORKSPACES_ROOT || path.resolve(this.projectRoot, 'workspaces');
    if (fs.existsSync(workspacesRoot)) {
      try {
        const entries = fs.readdirSync(workspacesRoot, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory()) {
            const wsCronDir = path.resolve(workspacesRoot, entry.name, '.shark', 'cron');
            if (fs.existsSync(path.join(wsCronDir, 'jobs.json'))) {
              const storage = new CronStorage(wsCronDir);
              storagesMap.set(storage.getDbPath(), storage);
            }
          }
        }
      } catch {}
    }

    return Array.from(storagesMap.values());
  }

  public getCronScheduler(): CronScheduler {
    return this.cronScheduler;
  }

  public getCronToolHandler(): CronToolHandler {
    return this.cronToolHandler;
  }

  public startScheduler(): void {
    this.keepSchedulerRunning = true;
    this.cronScheduler.start();
  }

  public stopScheduler(): void {
    this.keepSchedulerRunning = false;
    this.cronScheduler.stop();
  }

  public isSchedulerRunning(): boolean {
    return this.cronScheduler.isRunning();
  }

  public async deliverCronResult(job: CronJob, result: ExecutorRunResult): Promise<void> {
    const cleanText = (result.cleanOutput || result.output || '').trim();
    if (result.silent || cleanText === '[SILENT]' || /^\s*\[SILENT\]\s*$/i.test(cleanText)) {
      return;
    }

    let targetChannel: string;
    if (job.deliver === 'local') {
      return;
    } else if (job.deliver === 'origin') {
      targetChannel = job.origin_channel || 'cli';
    } else {
      targetChannel = job.deliver;
    }

    const recipientId = job.origin_recipient_id || 'local';
    const jobTitle = job.name || job.id;

    const rcConfig = loadSharkConfig(job.project_root || this.projectRoot);
    const effectiveFormat =
      (job as any).deliver_format || rcConfig.cron?.deliver_format || 'report';

    let messageText: string;
    if (!result.success) {
      messageText = `⚠️ Cron '${jobTitle}' falhou: ${cleanText || 'Erro na execução'}`;
    } else if (targetChannel === 'cli') {
      const reportFile = result.outputFilePath || job.last_output_file || '';
      messageText = `ℹ️ [Cron: ${jobTitle}] Concluído. Relatório em ${reportFile}`;
    } else {
      let content = cleanText;
      if (content.length > 3500) {
        const reportFile = result.outputFilePath || job.last_output_file || '';
        content = content.slice(0, 3500) + `\n\n📄 [Relatório completo salvo em ${reportFile}]`;
      }
      messageText = effectiveFormat === 'natural' ? content : `[Cron: ${jobTitle}]\n${content}`;
    }

    const targetAdapter = this.adapters.get(targetChannel);
    let deliverySuccess = false;
    if (targetAdapter) {
      try {
        if (targetChannel === 'cli') {
          await Promise.resolve(
            targetAdapter.emit({
              type: 'reasoning_delta',
              sessionId: this.sessionId,
              delta: result.success ? `[info] ${messageText}` : `[warning] ${messageText}`
            })
          );
        } else {
          await Promise.resolve(
            targetAdapter.emit({
              type: 'turn_completed',
              sessionId: `${targetChannel}:dm:${recipientId}`,
              summary: messageText
            })
          );
        }
        deliverySuccess = true;
      } catch {
        deliverySuccess = false;
      }
    }

    if (deliverySuccess) {
      try {
        await CronDeliveryMirror.mirrorToSession({
          job,
          deliveredText: messageText,
          deliverySuccess: true,
          projectRoot: job.project_root || this.projectRoot
        });
      } catch {}
    }
  }

  public registerSlashCommand(command: SlashCommandDefinition): this {
    this.slashCommands.register(command);
    return this;
  }

  public registerAdapter(adapter: AgentChannelAdapter): void {
    this.adapters.set(adapter.channelId, adapter);
    adapter.onInbound(async (event: AgentInboundEvent) => {
      await this.handleInboundEvent(event);
    });
  }

  /**
   * Alias for registerAdapter() for backwards compatibility with AgentEngine.
   */
  public attachAdapter(adapter: AgentChannelAdapter): void {
    this.registerAdapter(adapter);
  }

  public setSessionWorkspace(sessionId: string, workspacePath: string): void {
    const prev = this.sessionWorkspaces.get(sessionId);
    if (prev && prev !== workspacePath) {
      this.sessionAgents.delete(sessionId);
    }
    this.sessionWorkspaces.set(sessionId, workspacePath);
  }

  public getSessionWorkspace(sessionId?: string): string {
    if (sessionId && this.sessionWorkspaces.has(sessionId)) {
      return this.sessionWorkspaces.get(sessionId)!;
    }
    return this.projectRoot || process.cwd();
  }

  public setSessionGlobalDir(sessionId: string, globalDir: string): void {
    this.sessionGlobalDirs.set(sessionId, globalDir);
  }

  public getSessionGlobalDir(sessionId?: string): string | undefined {
    if (sessionId && this.sessionGlobalDirs.has(sessionId)) {
      return this.sessionGlobalDirs.get(sessionId);
    }
    return undefined;
  }

  public abortCurrentTurn(reason: string = 'Interrupted by user', sessionId?: string): void {
    if (sessionId) {
      const controller = this.activeControllers.get(sessionId);
      if (controller) {
        controller.abort(new Error(reason));
        this.activeControllers.delete(sessionId);
      }
      void this.emitToSession({
        type: 'turn_interrupted',
        sessionId,
        reason
      });
      return;
    }

    for (const [sid, controller] of this.activeControllers.entries()) {
      controller.abort(new Error(reason));
      this.activeControllers.delete(sid);
      void this.emitToSession({
        type: 'turn_interrupted',
        sessionId: sid,
        reason
      });
    }
  }

  public async resetSessionConversation(sessionId: string): Promise<boolean> {
    this.abortCurrentTurn('Conversation cleared by user', sessionId);
    const wsPath = this.getSessionWorkspace(sessionId);
    try {
      const dbPath = path.resolve(wsPath, '.shark', 'state.db');
      const stateDb = new StateDB(dbPath);
      HistoryManager.setStorageProvider(stateDb);
      await HistoryManager.clearHistory(sessionId);
      await HistoryManager.clearHistory(`session_${sessionId}`);
      stateDb.close();
      this.sessionAgents.delete(sessionId);
      return true;
    } catch {
      return false;
    }
  }

  public getApprovalsManager(): PendingApprovalsManager {
    return this.approvalsManager;
  }

  public getLeaseManager(): SessionLeaseManager {
    return this.leaseManager;
  }

  private async resolveSessionAgent(sessionId: string): Promise<SharkAgent> {
    const existing = this.sessionAgents.get(sessionId);
    if (existing) {
      return existing;
    }
    if (this.options.agent) {
      return this.options.agent;
    }

    const workspacePath = this.getSessionWorkspace(sessionId);
    const globalDir = this.getSessionGlobalDir(sessionId);

    if (this.options.agentFactory) {
      const created = await this.options.agentFactory({
        sessionId,
        workspacePath,
        globalDir,
        cronScheduler: this.cronScheduler
      });
      this.sessionAgents.set(sessionId, created);
      return created;
    }

    const sessionLogger =
      this.options.logger ||
      (!process.env.VITEST
        ? createFileLogger(path.resolve(workspacePath, '.shark', 'shark-debug.log'))
        : noopLogger);

    const stateDb = new StateDB(path.resolve(workspacePath, '.shark', 'state.db'));
    const provider = createProviderFromConfig({
      projectRoot: workspacePath,
      stateDb,
      logger: sessionLogger
    });
    const memoryStore = new MemoryStore({
      localDir: path.join(workspacePath, '.shark'),
      globalDir
    });
    const presetTools = codingToolsPreset({
      ...this.options.presetOptions,
      memoryStore,
      stateDb,
      cronScheduler: this.cronScheduler
    });
    const extraTools = this.options.tools || [];

    // Load optional SOUL.md / persona from globalDir or workspace
    let soulInstructions = '';
    const candidateSoulPaths = [
      ...(globalDir ? [path.join(globalDir, 'SOUL.md')] : []),
      path.join(workspacePath, '.shark', 'SOUL.md'),
      path.join(workspacePath, 'SOUL.md')
    ];
    for (const sp of candidateSoulPaths) {
      if (fs.existsSync(sp)) {
        try {
          soulInstructions = fs.readFileSync(sp, 'utf-8').trim();
          break;
        } catch {}
      }
    }

    const agent = new SharkAgent({
      provider,
      projectRoot: workspacePath,
      systemPrompt: soulInstructions || undefined,
      tools: [...presetTools, ...extraTools],
      memoryStore,
      stateDb,
      logger: sessionLogger
    });

    this.sessionAgents.set(sessionId, agent);
    return agent;
  }

  public async emitToSession(event: AgentOutboundEvent): Promise<void> {
    for (const adapter of this.adapters.values()) {
      await adapter.emit(event);
    }
  }

  public async handleInboundEvent(event: AgentInboundEvent): Promise<void> {
    const { sessionId } = event;

    if (event.type === 'abort_command') {
      this.abortCurrentTurn(event.reason || 'Interrupted by user', sessionId);
      return;
    }

    if (event.type === 'action_approval_response') {
      const approved = event.decision === 'approved' || event.decision === 'always';
      this.approvalsManager.resolveApproval(
        event.approvalId,
        approved ? 'approved' : 'rejected'
      );
      const resolver = this.pendingApprovalResolvers.get(event.approvalId);
      if (resolver) {
        this.pendingApprovalResolvers.delete(event.approvalId);
        resolver(approved);
      }
      return;
    }

    if (event.type === 'clarify_response') {
      const resolver = this.pendingClarifyResolvers.get(event.questionId);
      if (resolver) {
        this.pendingClarifyResolvers.delete(event.questionId);
        const ans = Array.isArray(event.answer) ? event.answer[0] || null : event.answer;
        resolver(ans);
      }
      return;
    }

    if (event.type === 'user_message') {
      const agent = await this.resolveSessionAgent(sessionId);
      const activeWorkspace = this.getSessionWorkspace(sessionId);
      let promptToRun = event.text;

      // Update Cron origin context for this turn
      if (event.origin) {
        this.cronToolHandler.setOrigin(
          event.origin.channelId,
          event.origin.senderId,
          activeWorkspace
        );
      }

      // Check SlashCommandRegistry
      const matchedSlash = this.slashCommands.resolve(event.text);
      if (matchedSlash) {
        const res = await matchedSlash.definition.execute({
          sessionId,
          projectRoot: activeWorkspace,
          args: matchedSlash.args,
          rawInput: event.text,
          agent,
          autoApprove: this.autoApprove,
          emit: evt => this.emitToSession(evt)
        });

        if (res.autoApprove !== undefined) {
          this.autoApprove = res.autoApprove;
        }

        if (res.delegateToAgentPrompt) {
          promptToRun = res.delegateToAgentPrompt;
        } else if (res.handled) {
          await this.emitToSession({
            type: 'turn_completed',
            sessionId: res.activeSessionId || sessionId,
            summary: res.summary || ''
          });
          return;
        }
      }

      const acquired = this.leaseManager.acquireLease(sessionId, this.holderId);
      if (!acquired) {
        this.logger.warn(`Session ${sessionId} already has an active turn lease`, { sessionId });
        await this.emitToSession({
          type: 'turn_interrupted',
          sessionId,
          reason: 'Session is busy with another active turn'
        });
        return;
      }

      const controller = new AbortController();
      this.activeControllers.set(sessionId, controller);

      try {
        await this.emitToSession({
          type: 'presence_status',
          sessionId,
          status: 'typing',
          emojiReaction: '👀'
        });

        for await (const outbound of agent.stream(promptToRun, {
          sessionId,
          signal: controller.signal,
          autoApprove: this.autoApprove,
          onAgentHandoff: targetAgent => {
            this.sessionAgents.set(sessionId, targetAgent);
          },
          onApprovalRequest: ({ approvalId }) =>
            new Promise<boolean>(resolve => {
              this.pendingApprovalResolvers.set(approvalId, resolve);
            })
        })) {
          this.leaseManager.renewHeartbeat(sessionId, this.holderId);
          await this.emitToSession(outbound);
        }
      } finally {
        this.activeControllers.delete(sessionId);
        this.leaseManager.releaseLease(sessionId, this.holderId);
      }
    }
  }

  public shutdown(): void {
    this.stopScheduler();
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
    this.leaseManager.close();
    this.approvalsManager.close();
  }
}

export { SharkEngine as AgentEngine };
