import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { z } from 'zod';
import type { AIProvider } from './provider.interface.js';
import { OpenAICompatibleProvider } from './openai-compatible-provider.js';
import { StackSpotProvider } from './stackspot-provider.js';
import type { StateDB } from '../memory/state-db.js';
import type { SdkLogger } from '../logger.js';

export const SharkConfigSchema = z
  .object({
    provider: z.enum(['stackspot', 'openai-compatible']).optional(),
    activeRealm: z.string().optional(),
    project: z.string().optional(),
    environment: z.string().optional(),
    logLevel: z.string().optional(),
    language: z.string().optional(),
    preferredStack: z.array(z.string()).optional(),
    stackspot: z
      .object({
        realm: z.string().optional(),
        agentId: z.string().optional(),
        subagentId: z.string().optional(),
        agentVersion: z.string().optional(),
        subagentVersion: z.string().optional(),
        clientId: z.string().optional(),
        clientKey: z.string().optional(),
        useServerConversation: z.boolean().optional()
      })
      .optional(),
    'openai-compatible': z
      .object({
        baseURL: z.string().optional(),
        apiKey: z.string().optional(),
        model: z.string().optional(),
        useStructuredOutputs: z.boolean().optional(),
        stream: z.boolean().optional(),
        timeoutMinutes: z.number().optional(),
        timeoutMs: z.number().optional(),
        idleTimeoutMs: z.number().optional(),
        extraBody: z.record(z.string(), z.any()).optional()
      })
      .optional(),
    memory: z
      .object({
        compactionTokenLimit: z.number().optional()
      })
      .optional(),
    mcpServers: z.record(z.string(), z.any()).optional(),
    cron: z
      .object({
        deliver_format: z.enum(['natural', 'report']).optional()
      })
      .optional()
  })
  .passthrough();

export type SharkConfig = z.infer<typeof SharkConfigSchema>;

function readJsonConfig(filePath: string): SharkConfig {
  try {
    if (!fs.existsSync(filePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
    const res = SharkConfigSchema.safeParse(parsed);
    return res.success ? res.data : {};
  } catch {
    return {};
  }
}

export function loadSharkConfig(projectRoot: string = process.cwd()): SharkConfig {
  const homeDir = os.homedir();
  const globalSharkAiConfig = readJsonConfig(path.join(homeDir, '.shark-ai', 'config.json'));
  const globalSharkRc = readJsonConfig(path.join(homeDir, '.sharkrc'));
  const localSharkRc = readJsonConfig(path.join(projectRoot, '.sharkrc'));

  return {
    ...globalSharkAiConfig,
    ...globalSharkRc,
    ...localSharkRc
  };
}

export function saveGlobalSharkConfig(updates: Partial<SharkConfig>): void {
  const globalPath = path.join(os.homedir(), '.sharkrc');
  const current = readJsonConfig(globalPath);
  fs.writeFileSync(globalPath, JSON.stringify({ ...current, ...updates }, null, 2), 'utf-8');
}

export function createProviderFromConfig(options?: {
  projectRoot?: string;
  config?: SharkConfig;
  stateDb?: StateDB;
  logger?: SdkLogger;
}): AIProvider {
  const config = options?.config || loadSharkConfig(options?.projectRoot);
  const compactionTokenLimit = config.memory?.compactionTokenLimit;

  const useOpenAI =
    config.provider === 'openai-compatible' ||
    (config.provider !== 'stackspot' && Boolean(config['openai-compatible']?.baseURL));

  if (useOpenAI) {
    const opt = config['openai-compatible'] || {};
    const timeoutMs =
      opt.timeoutMs ?? (opt.timeoutMinutes ? opt.timeoutMinutes * 60 * 1000 : undefined);
    return new OpenAICompatibleProvider({
      baseURL: opt.baseURL || 'http://localhost:11434/v1',
      apiKey: opt.apiKey || 'ollama',
      model: opt.model || 'llama3',
      useStructuredOutputs: opt.useStructuredOutputs ?? true,
      stream: opt.stream ?? true,
      timeoutMs,
      idleTimeoutMs: opt.idleTimeoutMs,
      compactionTokenLimit,
      extraBody: opt.extraBody,
      stateDb: options?.stateDb,
      logger: options?.logger
    });
  }

  return new StackSpotProvider({
    realm: config.stackspot?.realm || config.activeRealm,
    agentId: config.stackspot?.agentId || (config as any).agents?.dev,
    subagentId: config.stackspot?.subagentId || (config as any).agents?.subagent,
    agentVersion: config.stackspot?.agentVersion || (config as any).agentVersions?.dev,
    subagentVersion: config.stackspot?.subagentVersion || (config as any).agentVersions?.subagent,
    clientId: config.stackspot?.clientId,
    clientKey: config.stackspot?.clientKey,
    useServerConversation: config.stackspot?.useServerConversation,
    compactionTokenLimit,
    stateDb: options?.stateDb,
    logger: options?.logger
  });
}

