import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { noopLogger, type SdkLogger } from '../logger.js';

export type HookEventName =
  | 'SessionStart'
  | 'PreToolUse'
  | 'PostToolUse'
  | 'PreInvocation'
  | 'PostInvocation'
  | 'Stop';

export type ExecutorTerminationReason =
  | 'NO_TOOL_CALL'
  | 'MAX_INVOCATIONS'
  | 'MAX_FORCED_INVOCATIONS'
  | 'MAX_TOKEN_BUDGET_EXCEEDED'
  | 'ERROR'
  | 'USER_CANCELED'
  | 'TERMINAL_STEP_TYPE'
  | 'TERMINAL_CUSTOM_HOOK'
  | 'INJECTED_RESPONSE';

export interface InjectedStep {
  systemMessage?: {
    systemMessage: string;
    metadata?: {
      user_markdown?: string;
      [key: string]: unknown;
    };
  };
  userMessage?: string;
  ephemeralMessage?: string;
  errorMessage?: {
    userMessage: string;
  };
}

export interface HookCommonInput {
  conversationId: string;
  workspacePaths: string[];
  transcriptPath: string;
  artifactDirectoryPath: string;
  modelName: string;
  lastUserInput: string;
  hookEventName: HookEventName;
  cwd: string;
}

export interface PreToolUseInput extends HookCommonInput {
  hookEventName: 'PreToolUse';
  toolCall: {
    id: string;
    name: string;
    args: Record<string, any>;
  };
  stepIdx: number;
}

export interface PreToolUseOutput {
  decision: 'allow' | 'deny' | 'ask' | 'force_ask';
  reason?: string;
  permissionOverrides?: string[];
  overwrite?: Record<string, any>;
}

export interface PostToolUseInput extends HookCommonInput {
  hookEventName: 'PostToolUse';
  toolCall: {
    id: string;
    name: string;
    args: Record<string, any>;
  };
  stepIdx: number;
  output?: string;
  error?: string;
}

export interface PostToolUseOutput {
  injectSteps?: InjectedStep[];
}

export interface SessionStartInput extends HookCommonInput {
  hookEventName: 'SessionStart';
}

export interface SessionStartOutput {
  injectSteps?: InjectedStep[];
}

export interface PreInvocationInput extends HookCommonInput {
  hookEventName: 'PreInvocation';
  invocationNum: number;
  initialNumSteps: number;
}

export interface PreInvocationOutput {
  injectSteps?: InjectedStep[];
  terminationBehavior?: 'terminate' | '';
}

export interface PostInvocationInput extends HookCommonInput {
  hookEventName: 'PostInvocation';
  invocationNum: number;
  initialNumSteps: number;
}

export interface PostInvocationOutput {
  injectSteps?: InjectedStep[];
  terminationBehavior?: 'force_continue' | 'terminate' | '';
}

export interface StopHookInput extends HookCommonInput {
  hookEventName: 'Stop';
  executionNum: number;
  terminationReason: ExecutorTerminationReason;
  error?: string;
  fullyIdle: boolean;
  continuationActive: boolean;
}

export interface StopHookOutput {
  decision: 'continue' | 'stop' | string;
  reason?: string;
}

export type HookInputMap = {
  SessionStart: SessionStartInput;
  PreToolUse: PreToolUseInput;
  PostToolUse: PostToolUseInput;
  PreInvocation: PreInvocationInput;
  PostInvocation: PostInvocationInput;
  Stop: StopHookInput;
};

export type HookOutputMap = {
  SessionStart: SessionStartOutput;
  PreToolUse: PreToolUseOutput;
  PostToolUse: PostToolUseOutput;
  PreInvocation: PreInvocationOutput;
  PostInvocation: PostInvocationOutput;
  Stop: StopHookOutput;
};

export interface CommandHookHandlerSpec {
  type?: 'command';
  command: string;
  timeout?: number;
  cwd?: string;
}

export interface FunctionHookHandlerSpec<E extends HookEventName = HookEventName> {
  type: 'function';
  handler: (input: HookInputMap[E]) => Promise<Partial<HookOutputMap[E]>> | Partial<HookOutputMap[E]>;
  timeout?: number;
}

export type HookHandlerSpec<E extends HookEventName = HookEventName> =
  | CommandHookHandlerSpec
  | FunctionHookHandlerSpec<E>;

export interface GroupedToolHookSpec<E extends 'PreToolUse' | 'PostToolUse'> {
  matcher: string;
  hooks: HookHandlerSpec<E>[];
}

export interface NamedHookConfig {
  enabled?: boolean;
  SessionStart?: HookHandlerSpec<'SessionStart'>[];
  PreToolUse?: GroupedToolHookSpec<'PreToolUse'>[];
  PostToolUse?: GroupedToolHookSpec<'PostToolUse'>[];
  PreInvocation?: HookHandlerSpec<'PreInvocation'>[];
  PostInvocation?: HookHandlerSpec<'PostInvocation'>[];
  Stop?: HookHandlerSpec<'Stop'>[];
}

export type HooksJsonConfig = Record<string, NamedHookConfig>;

export interface DefineHookOptions extends NamedHookConfig {
  name: string;
}

export function defineHook(options: DefineHookOptions): Record<string, NamedHookConfig> {
  const { name, ...rest } = options;
  return { [name]: rest };
}

export interface HooksManagerOptions {
  projectRoot?: string;
  globalDir?: string;
  hooks?: HooksJsonConfig | Array<Record<string, NamedHookConfig>>;
  loadFromDisk?: boolean;
  modelName?: string;
  logger?: SdkLogger;
}

interface InternalHookEntry<E extends HookEventName> {
  hookName: string;
  matcher?: string;
  baseCwd: string;
  spec: HookHandlerSpec<E>;
}

/**
 * Manages Lifecycle Hooks (`hooks.json` and programmatic hooks) across all 6 execution events:
 * SessionStart, PreInvocation, PreToolUse, PostToolUse, PostInvocation, and Stop.
 */
export class HooksManager {
  private projectRoot: string;
  private globalDir: string;
  private modelName: string;
  private logger: SdkLogger;
  private startedSessions = new Set<string>();
  private permissionOverrideCache = new Set<string>();

  private entries: {
    [E in HookEventName]: InternalHookEntry<E>[];
  } = {
    SessionStart: [],
    PreToolUse: [],
    PostToolUse: [],
    PreInvocation: [],
    PostInvocation: [],
    Stop: []
  };

  constructor(options: HooksManagerOptions = {}) {
    this.projectRoot = options.projectRoot || process.cwd();
    this.globalDir = options.globalDir || path.join(os.homedir(), '.shark');
    this.modelName = options.modelName || 'auto';
    this.logger = options.logger || noopLogger;

    if (options.loadFromDisk !== false) {
      this.loadDiskHooks();
    }

    if (options.hooks) {
      if (Array.isArray(options.hooks)) {
        for (const h of options.hooks) {
          this.registerConfig(h, this.projectRoot);
        }
      } else {
        this.registerConfig(options.hooks, this.projectRoot);
      }
    }
  }

  public hasAnyHooks(event?: HookEventName): boolean {
    if (event) {
      return this.entries[event].length > 0;
    }
    return Object.values(this.entries).some(list => list.length > 0);
  }

  public hasSessionStarted(sessionId: string): boolean {
    return this.startedSessions.has(sessionId);
  }

  public markSessionStarted(sessionId: string): void {
    this.startedSessions.add(sessionId);
  }

  public isPermissionOverridden(toolName: string, args: Record<string, any>): boolean {
    if (this.permissionOverrideCache.has(`${toolName}(*)`) || this.permissionOverrideCache.has(toolName)) {
      return true;
    }
    const cmd = args.command || args.CommandLine || '';
    if (cmd && this.permissionOverrideCache.has(`command(${cmd})`)) {
      return true;
    }
    return false;
  }

  private loadDiskHooks(): void {
    const candidateFiles = [
      path.join(this.globalDir, 'hooks.json'),
      path.join(this.projectRoot, '.agents', 'hooks.json'),
      path.join(this.projectRoot, '.shark', 'hooks.json')
    ];

    for (const filePath of candidateFiles) {
      if (fs.existsSync(filePath)) {
        try {
          const raw = fs.readFileSync(filePath, 'utf-8');
          const parsed = JSON.parse(raw) as HooksJsonConfig;
          this.registerConfig(parsed, path.dirname(filePath));
        } catch (err: any) {
          this.logger.warn(`Failed to parse hooks.json at ${filePath}: ${err?.message || err}`);
        }
      }
    }
  }

  public registerConfig(config: HooksJsonConfig, baseCwd: string = this.projectRoot): void {
    for (const [hookName, namedSpec] of Object.entries(config)) {
      if (!namedSpec || namedSpec.enabled === false) continue;

      if (Array.isArray(namedSpec.SessionStart)) {
        for (const spec of namedSpec.SessionStart) {
          this.entries.SessionStart.push({ hookName, baseCwd, spec });
        }
      }

      if (Array.isArray(namedSpec.PreInvocation)) {
        for (const spec of namedSpec.PreInvocation) {
          this.entries.PreInvocation.push({ hookName, baseCwd, spec });
        }
      }

      if (Array.isArray(namedSpec.PostInvocation)) {
        for (const spec of namedSpec.PostInvocation) {
          this.entries.PostInvocation.push({ hookName, baseCwd, spec });
        }
      }

      if (Array.isArray(namedSpec.Stop)) {
        for (const spec of namedSpec.Stop) {
          this.entries.Stop.push({ hookName, baseCwd, spec });
        }
      }

      if (Array.isArray(namedSpec.PreToolUse)) {
        for (const group of namedSpec.PreToolUse) {
          if (!group || !Array.isArray(group.hooks)) continue;
          for (const spec of group.hooks) {
            this.entries.PreToolUse.push({
              hookName,
              matcher: group.matcher ?? '*',
              baseCwd,
              spec
            });
          }
        }
      }

      if (Array.isArray(namedSpec.PostToolUse)) {
        for (const group of namedSpec.PostToolUse) {
          if (!group || !Array.isArray(group.hooks)) continue;
          for (const spec of group.hooks) {
            this.entries.PostToolUse.push({
              hookName,
              matcher: group.matcher ?? '*',
              baseCwd,
              spec
            });
          }
        }
      }
    }
  }

  private matchesTool(matcher: string | undefined, toolName: string): boolean {
    const normalizedTool = toolName.toLowerCase().replace(/^cortex_step_type_/i, '');
    if (!matcher || matcher === '*' || matcher.trim() === '') {
      return true;
    }
    try {
      const regex = new RegExp(`^(?:${matcher})$`, 'i');
      return regex.test(normalizedTool);
    } catch {
      return matcher.toLowerCase() === normalizedTool;
    }
  }

  private buildCommonMetadata(
    hookEventName: HookEventName,
    conversationId: string,
    lastUserInput: string
  ): HookCommonInput {
    return {
      conversationId,
      workspacePaths: [this.projectRoot],
      transcriptPath: path.join(this.projectRoot, '.shark', 'transcript.jsonl'),
      artifactDirectoryPath: path.join(this.projectRoot, '.shark', 'artifacts'),
      modelName: this.modelName,
      lastUserInput,
      hookEventName,
      cwd: this.projectRoot
    };
  }

  private async executeSingleHandler<E extends HookEventName>(
    entry: InternalHookEntry<E>,
    input: HookInputMap[E]
  ): Promise<Partial<HookOutputMap[E]>> {
    const { spec, baseCwd, hookName } = entry;

    if (spec.type === 'function') {
      try {
        return (await spec.handler(input)) || {};
      } catch (err: any) {
        this.logger.error(`[Hook:${hookName}] Function hook error on ${input.hookEventName}`, {
          error: err?.message || String(err)
        });
        return {};
      }
    }

    const timeoutMs = (spec.timeout ?? 30) * 1000;
    const rawCmd = spec.command.replace(/^~(?=$|\/|\\)/, os.homedir());
    const workingDir = spec.cwd ? path.resolve(baseCwd, spec.cwd) : baseCwd;

    return new Promise<Partial<HookOutputMap[E]>>(resolve => {
      const isWin = process.platform === 'win32';
      const child = spawn(isWin ? 'cmd.exe' : 'sh', isWin ? ['/d', '/s', '/c', rawCmd] : ['-c', rawCmd], {
        cwd: workingDir,
        env: {
          ...process.env,
          PLUGIN_ROOT: baseCwd,
          PLUGIN_DATA: path.join(this.projectRoot, '.shark', 'plugin_data', hookName)
        },
        stdio: ['pipe', 'pipe', 'pipe']
      });

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            child.kill('SIGKILL');
          } catch {}
          this.logger.warn(`[Hook:${hookName}] Command timed out after ${timeoutMs}ms: ${rawCmd}`);
          resolve({});
        }
      }, timeoutMs);

      child.stdout.on('data', chunk => {
        stdout += chunk.toString();
      });

      child.stderr.on('data', chunk => {
        stderr += chunk.toString();
      });

      child.on('error', err => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.logger.warn(`[Hook:${hookName}] Failed to spawn command '${rawCmd}': ${err.message}`);
        resolve({});
      });

      child.on('close', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const trimmed = stdout.trim();
        if (!trimmed) {
          resolve({});
          return;
        }
        try {
          const parsed = JSON.parse(trimmed);
          resolve(parsed);
        } catch {
          this.logger.warn(`[Hook:${hookName}] Invalid JSON stdout from '${rawCmd}': ${trimmed.slice(0, 200)}`);
          resolve({});
        }
      });

      try {
        child.stdin.write(JSON.stringify(input));
        child.stdin.end();
      } catch {}
    });
  }

  public async runSessionStart(params: {
    conversationId: string;
    lastUserInput: string;
  }): Promise<SessionStartOutput> {
    if (this.startedSessions.has(params.conversationId)) {
      return { injectSteps: [] };
    }
    this.startedSessions.add(params.conversationId);

    const injectSteps: InjectedStep[] = [];
    const input: SessionStartInput = {
      ...this.buildCommonMetadata('SessionStart', params.conversationId, params.lastUserInput),
      hookEventName: 'SessionStart'
    };

    for (const entry of this.entries.SessionStart) {
      const out = await this.executeSingleHandler(entry, input);
      if (Array.isArray(out.injectSteps)) {
        injectSteps.push(...out.injectSteps);
      }
    }

    return { injectSteps };
  }

  public async runPreInvocation(params: {
    conversationId: string;
    lastUserInput: string;
    invocationNum: number;
    initialNumSteps: number;
  }): Promise<PreInvocationOutput> {
    const injectSteps: InjectedStep[] = [];
    let terminationBehavior: 'terminate' | '' = '';

    const input: PreInvocationInput = {
      ...this.buildCommonMetadata('PreInvocation', params.conversationId, params.lastUserInput),
      hookEventName: 'PreInvocation',
      invocationNum: params.invocationNum,
      initialNumSteps: params.initialNumSteps
    };

    for (const entry of this.entries.PreInvocation) {
      const out = await this.executeSingleHandler(entry, input);
      if (Array.isArray(out.injectSteps)) {
        injectSteps.push(...out.injectSteps);
      }
      if (out.terminationBehavior === 'terminate') {
        terminationBehavior = 'terminate';
        break;
      }
    }

    return { injectSteps, terminationBehavior };
  }

  public async runPostInvocation(params: {
    conversationId: string;
    lastUserInput: string;
    invocationNum: number;
    initialNumSteps: number;
  }): Promise<PostInvocationOutput> {
    const injectSteps: InjectedStep[] = [];
    let terminationBehavior: 'force_continue' | 'terminate' | '' = '';

    const input: PostInvocationInput = {
      ...this.buildCommonMetadata('PostInvocation', params.conversationId, params.lastUserInput),
      hookEventName: 'PostInvocation',
      invocationNum: params.invocationNum,
      initialNumSteps: params.initialNumSteps
    };

    for (const entry of this.entries.PostInvocation) {
      const out = await this.executeSingleHandler(entry, input);
      if (Array.isArray(out.injectSteps)) {
        injectSteps.push(...out.injectSteps);
      }
      if (out.terminationBehavior === 'terminate') {
        terminationBehavior = 'terminate';
        break;
      } else if (out.terminationBehavior === 'force_continue') {
        terminationBehavior = 'force_continue';
      }
    }

    return { injectSteps, terminationBehavior };
  }

  public async runPreToolUse(params: {
    conversationId: string;
    lastUserInput: string;
    toolCallId: string;
    toolName: string;
    toolArgs: Record<string, any>;
    stepIdx: number;
  }): Promise<{
    decision: 'allow' | 'deny' | 'ask' | 'force_ask';
    reason?: string;
    effectiveArgs: Record<string, any>;
    rewrittenKeys: string[];
  }> {
    let decision: 'allow' | 'deny' | 'ask' | 'force_ask' = 'allow';
    let reason: string | undefined;
    let effectiveArgs = { ...params.toolArgs };
    const rewrittenKeysSet = new Set<string>();

    for (const entry of this.entries.PreToolUse) {
      if (!this.matchesTool(entry.matcher, params.toolName)) continue;

      const input: PreToolUseInput = {
        ...this.buildCommonMetadata('PreToolUse', params.conversationId, params.lastUserInput),
        hookEventName: 'PreToolUse',
        toolCall: {
          id: params.toolCallId,
          name: params.toolName,
          args: effectiveArgs
        },
        stepIdx: params.stepIdx
      };

      const out = await this.executeSingleHandler(entry, input);

      if (Array.isArray(out.permissionOverrides)) {
        for (const p of out.permissionOverrides) {
          this.permissionOverrideCache.add(p);
        }
      }

      if (out.overwrite && typeof out.overwrite === 'object') {
        for (const [k, v] of Object.entries(out.overwrite)) {
          if (JSON.stringify(effectiveArgs[k]) !== JSON.stringify(v)) {
            rewrittenKeysSet.add(k);
          }
          effectiveArgs[k] = v;
        }
      }

      if (out.decision === 'deny') {
        decision = 'deny';
        reason = out.reason || `Tool '${params.toolName}' denied by PreToolUse hook '${entry.hookName}'.`;
        break;
      } else if (out.decision === 'force_ask') {
        decision = 'force_ask';
        reason = out.reason || reason;
      } else if (out.decision === 'ask' && decision !== 'force_ask') {
        if (!this.isPermissionOverridden(params.toolName, effectiveArgs)) {
          decision = 'ask';
          reason = out.reason || reason;
        }
      }
    }

    return {
      decision,
      reason,
      effectiveArgs,
      rewrittenKeys: Array.from(rewrittenKeysSet)
    };
  }

  public async runPostToolUse(params: {
    conversationId: string;
    lastUserInput: string;
    toolCallId: string;
    toolName: string;
    toolArgs: Record<string, any>;
    stepIdx: number;
    output?: string;
    error?: string;
  }): Promise<PostToolUseOutput> {
    const injectSteps: InjectedStep[] = [];

    for (const entry of this.entries.PostToolUse) {
      if (!this.matchesTool(entry.matcher, params.toolName)) continue;

      const input: PostToolUseInput = {
        ...this.buildCommonMetadata('PostToolUse', params.conversationId, params.lastUserInput),
        hookEventName: 'PostToolUse',
        toolCall: {
          id: params.toolCallId,
          name: params.toolName,
          args: params.toolArgs
        },
        stepIdx: params.stepIdx,
        output: params.output,
        error: params.error
      };

      const out = await this.executeSingleHandler(entry, input);
      if (Array.isArray(out.injectSteps)) {
        injectSteps.push(...out.injectSteps);
      }
    }

    return { injectSteps };
  }

  public async runStop(params: {
    conversationId: string;
    lastUserInput: string;
    executionNum: number;
    terminationReason: ExecutorTerminationReason;
    error?: string;
    fullyIdle: boolean;
    continuationActive: boolean;
  }): Promise<StopHookOutput> {
    const input: StopHookInput = {
      ...this.buildCommonMetadata('Stop', params.conversationId, params.lastUserInput),
      hookEventName: 'Stop',
      executionNum: params.executionNum,
      terminationReason: params.terminationReason,
      error: params.error,
      fullyIdle: params.fullyIdle,
      continuationActive: params.continuationActive
    };

    for (const entry of this.entries.Stop) {
      const out = await this.executeSingleHandler(entry, input);
      if (out.decision === 'continue') {
        return {
          decision: 'continue',
          reason: out.reason || 'Stop hook requested continuation.'
        };
      }
    }

    return { decision: 'stop' };
  }

  public static formatInjectedSteps(steps: InjectedStep[] | undefined): {
    promptAdditions: string[];
    userMarkdowns: string[];
    errorMessages: string[];
  } {
    const promptAdditions: string[] = [];
    const userMarkdowns: string[] = [];
    const errorMessages: string[] = [];

    if (!Array.isArray(steps)) {
      return { promptAdditions, userMarkdowns, errorMessages };
    }

    for (const step of steps) {
      if (step.systemMessage) {
        if (step.systemMessage.metadata?.user_markdown) {
          userMarkdowns.push(step.systemMessage.metadata.user_markdown);
        }
        if (step.systemMessage.systemMessage) {
          promptAdditions.push(`[Hook System Message]: ${step.systemMessage.systemMessage}`);
        }
      }
      if (step.userMessage) {
        promptAdditions.push(step.userMessage);
      }
      if (step.ephemeralMessage) {
        promptAdditions.push(`[Hook Ephemeral Notice]: ${step.ephemeralMessage}`);
      }
      if (step.errorMessage?.userMessage) {
        errorMessages.push(step.errorMessage.userMessage);
      }
    }

    return { promptAdditions, userMarkdowns, errorMessages };
  }
}

