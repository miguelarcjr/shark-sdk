import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fork, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MessageQueue } from '../tools/process-manager.js';
import type { SharkAgent } from './shark-agent.js';

export interface SubagentState {
  id: string;
  type: string;
  role: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  summary?: string;
  parentId?: string;
  createdAt: number;
  lastActiveAt: number;
  endedAt?: number;
  promise?: Promise<any>;
  childProcess?: ChildProcess;
}

export interface SubagentDispatchSpec {
  TypeName: string;
  Role: string;
  Prompt: string;
}

export class SubagentManager {
  private parentQueues = new Map<string, MessageQueue>();
  private subagents = new Map<string, SubagentState>();
  private messageSeq = 0;
  private watchdogInterval: NodeJS.Timeout | null = null;
  private projectRoot: string;
  private timeoutMs: number;

  constructor(options?: { projectRoot?: string; timeoutMs?: number }) {
    this.projectRoot = options?.projectRoot || process.cwd();
    this.timeoutMs = options?.timeoutMs ?? 600_000;
    this.startWatchdog();
  }

  private startWatchdog(): void {
    if (this.watchdogInterval) return;
    this.watchdogInterval = setInterval(() => {
      this.checkWatchdog();
    }, 15_000);
    this.watchdogInterval.unref();
  }

  private checkWatchdog(): void {
    const now = Date.now();
    for (const [id, state] of this.subagents.entries()) {
      if (state.status === 'running' && now - state.lastActiveAt > this.timeoutMs) {
        this.terminateHungSubagent(
          id,
          `Subagent timed out after ${Math.round(this.timeoutMs / 60_000)} minutes of inactivity.`
        );
      }
    }
  }

  private terminateHungSubagent(id: string, reason: string): void {
    const state = this.subagents.get(id);
    if (!state || state.status !== 'running') return;

    state.status = 'failed';
    state.summary = reason;
    state.endedAt = Date.now();

    if (state.childProcess) {
      try {
        state.childProcess.kill('SIGKILL');
      } catch {}
    }

    this.writeLedger(id, { status: 'failed', lastSummary: reason, endedAt: state.endedAt });

    if (state.parentId) {
      this.sendMessage(
        state.parentId,
        `[Subagent Notification] Subagent ${state.role} (${id}) has been terminated by the Watchdog. Reason: ${reason}`
      );
    }
  }

  public destroy(): void {
    if (this.watchdogInterval) {
      clearInterval(this.watchdogInterval);
      this.watchdogInterval = null;
    }
    for (const state of this.subagents.values()) {
      if (state.childProcess) {
        try {
          state.childProcess.kill('SIGKILL');
        } catch {}
      }
    }
  }

  private writeLedger(id: string, updates: Record<string, any>): void {
    try {
      const ledgerDir = path.resolve(this.projectRoot, '.shark');
      fs.mkdirSync(ledgerDir, { recursive: true });
      const ledgerFile = path.join(ledgerDir, 'subagents.json');

      let data: any = { lastUpdated: Date.now(), subagents: {} };
      if (fs.existsSync(ledgerFile)) {
        try {
          data = JSON.parse(fs.readFileSync(ledgerFile, 'utf-8'));
        } catch {}
      }
      if (!data.subagents) data.subagents = {};

      const existing = data.subagents[id] || {};
      data.subagents[id] = {
        id,
        ...existing,
        ...updates,
        lastActiveAt: updates.lastActiveAt ?? Date.now()
      };
      data.lastUpdated = Date.now();
      fs.writeFileSync(ledgerFile, JSON.stringify(data, null, 2), 'utf-8');
    } catch {}
  }

  public registerParentQueue(parentSessionId: string, queue: MessageQueue): void {
    this.parentQueues.set(parentSessionId, queue);
  }

  public getOrCreateParentQueue(parentSessionId: string): MessageQueue {
    let q = this.parentQueues.get(parentSessionId);
    if (!q) {
      q = new MessageQueue();
      this.parentQueues.set(parentSessionId, q);
    }
    return q;
  }

  public sendMessage(recipientSessionId: string, message: string): void {
    try {
      const mailboxDir = path.resolve(this.projectRoot, '.shark', 'mailbox', recipientSessionId);
      fs.mkdirSync(mailboxDir, { recursive: true });
      const seq = (this.messageSeq++).toString().padStart(6, '0');
      const filePath = path.join(mailboxDir, `${Date.now()}-${seq}-${crypto.randomUUID()}.json`);
      fs.writeFileSync(filePath, JSON.stringify({ message }), 'utf-8');
    } catch {}

    const queue = this.parentQueues.get(recipientSessionId);
    if (queue) {
      const formattedContent = message.startsWith('<subagent_notification')
        ? message
        : `<subagent_notification status="completed">\n${message}\n</subagent_notification>`;
      queue.push({
        type: 'subagent_notification',
        content: formattedContent,
        timestamp: Date.now()
      });
    }
  }

  public hasActiveSubagents(parentSessionId?: string): boolean {
    for (const s of this.subagents.values()) {
      if (s.status === 'running' && (!parentSessionId || s.parentId === parentSessionId)) {
        return true;
      }
    }
    return false;
  }

  public listSubagents(parentSessionId?: string): SubagentState[] {
    return Array.from(this.subagents.values()).filter(
      s => !parentSessionId || s.parentId === parentSessionId
    );
  }

  /**
   * Dispatches one or more subagents in parallel (`in-process` by default, or `process` via SDK worker)
   * and pushes completion notifications into the parent session's MessageQueue.
   */
  public dispatchParallel(options: {
    parentSessionId: string;
    specs: SubagentDispatchSpec[];
    resolveAgent: (spec: SubagentDispatchSpec) => SharkAgent;
    signal?: AbortSignal;
    autoApprove?: boolean;
  }): SubagentState[] {
    const launched: SubagentState[] = [];
    this.getOrCreateParentQueue(options.parentSessionId);

    for (const spec of options.specs) {
      const id = `subagent-${crypto.randomUUID().slice(0, 8)}`;
      const now = Date.now();
      const targetAgent = options.resolveAgent(spec);

      const state: SubagentState = {
        id,
        type: spec.TypeName,
        role: spec.Role,
        status: 'running',
        parentId: options.parentSessionId,
        createdAt: now,
        lastActiveAt: now
      };
      this.subagents.set(id, state);
      this.writeLedger(id, {
        type: spec.TypeName,
        role: spec.Role,
        parentId: options.parentSessionId,
        status: 'running',
        createdAt: now
      });

      if (targetAgent.isolation === 'process') {
        const currentDir = path.dirname(fileURLToPath(import.meta.url));
        const workerCandidates = [
          path.resolve(currentDir, 'worker', 'subagent-worker.js'),
          path.resolve(currentDir, '..', 'worker', 'subagent-worker.js'),
          path.resolve(currentDir, '..', 'worker', 'subagent-worker.ts')
        ];
        const workerPath = workerCandidates.find(p => fs.existsSync(p)) || workerCandidates[0];

        const child = fork(workerPath, [], {
          cwd: targetAgent.projectRoot,
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          env: {
            ...process.env,
            SHARK_SUBAGENT_ID: id,
            SHARK_SUBAGENT_ROLE: spec.Role,
            SHARK_SUBAGENT_PROMPT: spec.Prompt,
            SHARK_PARENT_SESSION_ID: options.parentSessionId,
            SHARK_PROJECT_ROOT: targetAgent.projectRoot
          }
        });

        state.childProcess = child;
        child.on('message', (msg: any) => {
          state.lastActiveAt = Date.now();
          if (msg?.type === 'subagent_completed') {
            state.status = 'completed';
            state.summary = msg.summary || '';
            state.endedAt = Date.now();
            this.writeLedger(id, {
              status: 'completed',
              lastSummary: state.summary,
              endedAt: state.endedAt
            });
            this.sendMessage(
              options.parentSessionId,
              `Subagent '${spec.Role}' (${id}) completed:\n${state.summary}`
            );
          } else if (msg?.type === 'subagent_failed') {
            state.status = 'failed';
            state.summary = msg.error || 'Subagent worker failed';
            state.endedAt = Date.now();
            this.writeLedger(id, {
              status: 'failed',
              lastSummary: state.summary,
              endedAt: state.endedAt
            });
            this.sendMessage(
              options.parentSessionId,
              `Subagent '${spec.Role}' (${id}) failed:\n${state.summary}`
            );
          }
        });

        child.on('exit', code => {
          if (state.status === 'running') {
            state.status = code === 0 ? 'completed' : 'failed';
            state.endedAt = Date.now();
            this.writeLedger(id, { status: state.status, endedAt: state.endedAt });
          }
        });
      } else {
        state.promise = targetAgent
          .run(spec.Prompt, {
            sessionId: id,
            signal: options.signal,
            autoApprove: options.autoApprove
          })
          .then(res => {
            state.status = res.success ? 'completed' : 'failed';
            state.summary = res.summary || res.error || '';
            state.endedAt = Date.now();
            this.writeLedger(id, {
              status: state.status,
              lastSummary: state.summary,
              endedAt: state.endedAt
            });
            this.sendMessage(
              options.parentSessionId,
              `Subagent '${spec.Role}' (${id}) ${res.success ? 'completed' : 'failed'}:\n${state.summary}`
            );
            return res;
          })
          .catch(err => {
            state.status = 'failed';
            state.summary = err?.message || String(err);
            state.endedAt = Date.now();
            this.writeLedger(id, {
              status: 'failed',
              lastSummary: state.summary,
              endedAt: state.endedAt
            });
            this.sendMessage(
              options.parentSessionId,
              `Subagent '${spec.Role}' (${id}) failed:\n${state.summary}`
            );
          });
      }

      launched.push(state);
    }

    return launched;
  }
}

