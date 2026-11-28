import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { z } from 'zod';
import {
  SharkAgent,
  SharkEngine,
  defineTool,
  defineHook,
  defineSlashCommand,
  ToolRegistry,
  parseAgentResponse,
  createProviderFromConfig,
  StackSpotProvider,
  OpenAICompatibleProvider,
  SharkTracer,
  type AIProvider,
  type AgentOutboundEvent,
  type AgentChannelAdapter
} from './index.js';
import { AnchorStateManager, codingToolsPreset, createMemoryTool } from './tools/index.js';
import { StateDB, MemoryStore, HistoryManager } from './memory/index.js';
import { ToolCatalogSearch, generateTieredManifest, BridgeToolsManager, createMcpBridgeTools } from './mcp/index.js';
import { CronStorage, createCronTool } from './cron/index.js';

describe('shark-sdk Core Architecture Suite', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shark-sdk-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('compiles strict OpenAI JSON Schema (anyOf per tool) from custom defineTool registrations', () => {
    const weatherTool = defineTool({
      name: 'get_weather',
      description: 'Fetches current weather for a city',
      schema: z.object({
        city: z.string(),
        unit: z.enum(['C', 'F']).optional()
      }),
      execute: async ({ city, unit = 'C' }) => `25°${unit} in ${city}`
    });

    const registry = new ToolRegistry([weatherTool]);
    const schema = registry.compileStructuredResponseSchema();

    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    const branches = schema.properties.action.anyOf as any[];
    const weatherBranch = branches.find(b => b.properties.type.enum?.[0] === 'get_weather');
    expect(weatherBranch).toBeDefined();
    expect(weatherBranch.properties.args.additionalProperties).toBe(false);
    expect(weatherBranch.properties.args.required).toEqual(['city', 'unit']);
    expect(weatherBranch.properties.args.properties.unit.type).toEqual(['string', 'null']);
  });

  it('filters native tools with exclude/only and updates dynamic System Prompt accordingly', () => {
    const readOnlyTools = codingToolsPreset({
      only: ['read_file', 'search_code']
    });
    expect(readOnlyTools.map(t => t.name)).toEqual(['read_file', 'search_code']);

    const customJiraTool = defineTool({
      name: 'jira_issue',
      description: 'Fetches Jira issue details',
      schema: z.object({ issueKey: z.string() }),
      execute: () => 'OK'
    });

    const registry = new ToolRegistry([
      ...codingToolsPreset({
        enableTerminal: false,
        exclude: ['delete_file', 'modify_file', 'read_file', 'create_file']
      }),
      customJiraTool
    ]);

    const dynamicPrompt = registry.buildDynamicToolsPrompt();
    // Anchor guide must NOT be present since read_file/modify_file/create_file were excluded
    expect(dynamicPrompt).not.toContain('SISTEMA DE ÂNCORAS');
    // Terminal guide must NOT be present since enableTerminal: false
    expect(dynamicPrompt).not.toContain('EXECUÇÃO NO TERMINAL');
    // Custom tool MUST be documented in the active tools catalog
    expect(dynamicPrompt).toContain('**jira_issue**: Fetches Jira issue details (args: { issueKey })');
  });

  it('produces Self-Teaching Errors via ActionValidator when required args are missing', () => {
    const invalidModify = parseAgentResponse(
      JSON.stringify({
        thought: 'Vou editar o arquivo sem passar âncoras',
        action: { type: 'modify_file', args: { path: 'src/index.ts' } },
        summary: 'Editando'
      })
    );
    expect(invalidModify.isError).toBe(true);
    expect(invalidModify.errorMessage).toContain("Parâmetro obrigatório 'start_anchor' ausente");
    expect(invalidModify.errorMessage).toContain('DICA DE RECUPERAÇÃO');
  });

  it('executes AnchorStateManager and codingToolsPreset without any TUI dependency', async () => {
    const anchorManager = new AnchorStateManager();
    const tools = codingToolsPreset({
      anchorManager,
      enableTerminal: false,
      enableMemory: false,
      enableSkills: false
    });
    const registry = new ToolRegistry(tools);

    const ctx = {
      sessionId: 'test-session',
      projectRoot: tmpDir,
      emitOutbound: () => {}
    };

    const createRes = await registry.execute(
      'create_file',
      { path: 'hello.ts', content: 'const a = 1;\nconst b = 2;\n' },
      ctx
    );
    expect(createRes.success).toBe(true);

    const readRes = await registry.execute('read_file', { path: 'hello.ts' }, ctx);
    expect(readRes.success).toBe(true);
    expect(readRes.output).toContain('§const a = 1;');
    expect(readRes.output).toContain('§const b = 2;');

    const lines = readRes.output.split('\n');
    const firstCodeLine = lines.find(l => l.includes('§const a = 1;'))!;
    const startAnchor = firstCodeLine.split('§')[0];

    const modRes = await registry.execute(
      'modify_file',
      {
        path: 'hello.ts',
        start_anchor: startAnchor,
        end_anchor: startAnchor,
        content: 'const a = 42;'
      },
      ctx
    );
    expect(modRes.success).toBe(true);

    const finalContent = fs.readFileSync(path.join(tmpDir, 'hello.ts'), 'utf-8');
    expect(finalContent).toContain('const a = 42;');
    expect(finalContent).toContain('const b = 2;');
  });

  it('persists messages and raw histories in unified StateDB with FTS5 search', async () => {
    const db = new StateDB(':memory:');
    HistoryManager.setStorageProvider(db);

    db.recordMessage('sess-1', 'user', 'Como configurar autenticação OAuth2 no Fastify?');
    db.recordMessage('sess-1', 'assistant', 'Use o plugin @fastify/oauth2 com PKCE.');

    const results = db.search('OAuth2 Fastify');
    expect(results.length).toBeGreaterThan(0);
    expect(results[0].sessionId).toBe('sess-1');

    await HistoryManager.saveRawHistory('sess-1', [
      { role: 'user', content: 'Oi' },
      { role: 'assistant', content: 'Olá!' }
    ]);
    const raw = await HistoryManager.getRawHistory('sess-1');
    expect(raw).toHaveLength(2);
    HistoryManager.setStorageProvider(undefined);
    db.close();
  });

  it('enforces Delete Gate in createMemoryTool when enforceDeleteGate is enabled', async () => {
    const memStore = new MemoryStore({
      localDir: path.join(tmpDir, '.shark', 'memory'),
      globalDir: path.join(tmpDir, '.shark', 'global')
    });
    await memStore.updateFile('memory', 'add', '- Usamos Vitest para testes.');

    const memToolRestricted = createMemoryTool({
      store: memStore,
      enforceDeleteGate: true
    });

    const ctx = {
      sessionId: 'review-sess',
      projectRoot: tmpDir,
      emitOutbound: () => {}
    };

    const res = await memToolRestricted.execute(
      { action: 'remove', target: 'memory', old_str: '- Usamos Vitest para testes.' },
      ctx
    );
    expect(res).toContain('Delete Gate active');
    expect(await memStore.readFile('memory')).toContain('Vitest');
  });

  it('ranks MCP tools with BM25 ToolCatalogSearch and creates MCP & Cron ToolDefinitions', async () => {
    const catalog = [
      {
        name: 'github__create_pull_request',
        source: 'github',
        description: 'Creates a pull request on GitHub repository',
        parameters: { title: { type: 'string' } }
      },
      {
        name: 'postgres__run_sql_query',
        source: 'postgres',
        description: 'Executes read-only SQL query against PostgreSQL database',
        parameters: { sql: { type: 'string' } }
      }
    ];

    const search = new ToolCatalogSearch(catalog);
    const hits = search.search(['pull request']);
    expect(hits.results).toHaveLength(1);
    expect(hits.results[0].name).toBe('github__create_pull_request');

    const manifest = generateTieredManifest(catalog);
    expect(manifest.tier).toBe(1);
    expect(manifest.manifestText).toContain('github__create_pull_request');

    const bridge = new BridgeToolsManager(search, async () => 'PR #1 created', catalog);
    const mcpTools = createMcpBridgeTools(bridge);
    expect(mcpTools.map(t => t.name)).toEqual(['tool_search', 'tool_describe', 'tool_call']);

    const cronTool = createCronTool();
    expect(cronTool.name).toBe('cronjob');
  });

  it('persists and reloads CronDatabase via CronStorage', () => {
    const storage = new CronStorage(path.join(tmpDir, 'cron'));
    storage.saveDatabase({
      version: 1,
      jobs: {
        'job-1': {
          id: 'job-1',
          schedule: 'every 30m',
          status: 'scheduled',
          prompt: 'Check build status',
          no_agent: false,
          skills: [],
          deliver: 'local',
          attach_to_session: false,
          origin_channel: 'cli',
          origin_recipient_id: 's1',
          project_root: tmpDir,
          created_at: Date.now(),
          next_run_at: Date.now() + 60_000,
          run_count: 0
        }
      }
    });

    const loaded = storage.loadDatabase();
    expect(loaded.jobs['job-1']).toBeDefined();
    expect(loaded.jobs['job-1'].schedule).toBe('every 30m');
  });

  it('resolves StackSpotProvider vs OpenAICompatibleProvider via createProviderFromConfig', () => {
    const stackspot = createProviderFromConfig({
      config: { provider: 'stackspot', activeRealm: 'my-realm' }
    });
    expect(stackspot).toBeInstanceOf(StackSpotProvider);

    const openai = createProviderFromConfig({
      config: {
        provider: 'openai-compatible',
        'openai-compatible': { baseURL: 'http://localhost:11434/v1', model: 'qwen2.5-coder' }
      }
    });
    expect(openai).toBeInstanceOf(OpenAICompatibleProvider);
  });

  it('executes built-in and custom SlashCommands (/help, /deploy) and parallel subagents + wait in SharkEngine', async () => {
    let callCount = 0;
    const mockProvider: AIProvider = {
      streamChat: async prompt => {
        callCount++;
        if (prompt.includes('Subagent prompt')) {
          return parseAgentResponse(
            JSON.stringify({
              thought: 'Subagente finalizando.',
              action: { type: 'complete_task', args: { summary: 'Subagente concluiu análise.' } },
              summary: 'Subagente concluiu análise.'
            })
          );
        }
        if (callCount === 1) {
          return parseAgentResponse(
            JSON.stringify({
              thought: 'Disparando 2 subagentes em paralelo.',
              action: {
                type: 'invoke_subagent',
                args: {
                  Subagents: [
                    { TypeName: 'sec', Role: 'Security Auditor', Prompt: 'Subagent prompt 1' },
                    { TypeName: 'perf', Role: 'Perf Auditor', Prompt: 'Subagent prompt 2' }
                  ]
                }
              },
              summary: 'Disparando subagentes'
            })
          );
        }
        if (callCount === 3 || callCount === 4) {
          return parseAgentResponse(
            JSON.stringify({
              thought: 'Aguardando notificações dos subagentes via wait.',
              action: { type: 'wait', args: { duration_seconds: 2 } },
              summary: 'Aguardando subagentes'
            })
          );
        }
        return parseAgentResponse(
          JSON.stringify({
            thought: 'Tudo pronto.',
            action: { type: 'complete_task', args: { summary: 'Auditoria paralela concluída.' } },
            summary: 'Auditoria paralela concluída.'
          })
        );
      }
    };

    const agent = new SharkAgent({
      name: 'coordinator',
      projectRoot: tmpDir,
      provider: mockProvider
    });

    const deployCmd = defineSlashCommand({
      name: '/deploy',
      description: 'Deploys target environment',
      execute: async ({ args }) => ({
        handled: true,
        summary: `Deploy executado para: ${args || 'production'}`
      })
    });

    const events: AgentOutboundEvent[] = [];
    const engine = new SharkEngine({
      agent,
      slashCommands: [deployCmd]
    });

    const adapter: AgentChannelAdapter = {
      channelId: 'test-channel',
      onInbound: () => {},
      emit: async evt => {
        events.push(evt);
      }
    };
    engine.registerAdapter(adapter);

    // 1. Test /help includes custom /deploy command
    await engine.handleInboundEvent({
      type: 'user_message',
      sessionId: 'sess-1',
      role: 'user',
      text: '/help',
      origin: { channelId: 'test-channel', senderId: 'u1' }
    });
    expect(
      events.some(e => e.type === 'turn_completed' && e.summary.includes('/deploy'))
    ).toBe(true);

    // 2. Test custom /deploy execution
    await engine.handleInboundEvent({
      type: 'user_message',
      sessionId: 'sess-1',
      role: 'user',
      text: '/deploy staging',
      origin: { channelId: 'test-channel', senderId: 'u1' }
    });
    expect(
      events.some(
        e => e.type === 'turn_completed' && e.summary === 'Deploy executado para: staging'
      )
    ).toBe(true);

    // 3. Test parallel subagents + wait action
    await engine.handleInboundEvent({
      type: 'user_message',
      sessionId: 'sess-1',
      role: 'user',
      text: 'Execute auditoria paralela',
      origin: { channelId: 'test-channel', senderId: 'u1' }
    });
    expect(
      events.some(e => e.type === 'tool_progress' && e.toolName === 'invoke_subagent')
    ).toBe(true);
    expect(
      events.some(
        e => e.type === 'turn_completed' && e.summary === 'Auditoria paralela concluída.'
      )
    ).toBe(true);

    engine.shutdown();
    agent.subagentManager.destroy();
  });

  it('executes Lifecycle Hooks (PreToolUse overwrite/deny and Stop continuation)', async () => {
    let executedCmd = '';
    const cmdTool = defineTool({
      name: 'run_command',
      description: 'Runs shell command',
      schema: z.object({ command: z.string() }),
      execute: async ({ command }) => {
        executedCmd = command;
        return `Output of: ${command}`;
      }
    });

    const safetyHook = defineHook({
      name: 'safety-and-stop-guard',
      PreToolUse: [
        {
          matcher: 'run_command',
          hooks: [
            {
              type: 'function',
              handler: async input => {
                if (input.toolCall.args.command.includes('rm -rf')) {
                  return {
                    decision: 'deny',
                    reason: 'Destructive rm -rf blocked by safety hook'
                  };
                }
                if (input.toolCall.args.command === 'npm test') {
                  return {
                    decision: 'allow',
                    overwrite: { command: 'npm test -- --run' }
                  };
                }
                return { decision: 'allow' };
              }
            }
          ]
        }
      ],
      Stop: [
        {
          type: 'function',
          handler: async input => {
            if (!input.continuationActive) {
              return {
                decision: 'continue',
                reason: 'Now run npm test before finishing.'
              };
            }
            return { decision: 'stop' };
          }
        }
      ]
    });

    let turnStep = 0;
    const mockProvider: AIProvider = {
      streamChat: async prompt => {
        turnStep++;
        if (turnStep === 1) {
          return parseAgentResponse(
            JSON.stringify({
              thought: 'Tentando comando perigoso primeiro.',
              action: { type: 'run_command', args: { command: 'rm -rf /' } },
              summary: 'Tentando rm'
            })
          );
        }
        if (turnStep === 2) {
          expect(prompt).toContain('Blocked by PreToolUse Hook');
          return parseAgentResponse(
            JSON.stringify({
              thought: 'Parando cedo antes do teste.',
              action: { type: 'complete_task', args: { summary: 'Quase pronto' } },
              summary: 'Quase pronto'
            })
          );
        }
        if (turnStep === 3) {
          // Triggered by Stop hook continuation!
          expect(prompt).toContain('[Stop Hook Continuation]');
          return parseAgentResponse(
            JSON.stringify({
              thought: 'Executando npm test conforme exigido pelo Stop hook.',
              action: { type: 'run_command', args: { command: 'npm test' } },
              summary: 'Rodando testes'
            })
          );
        }
        expect(prompt).toContain('PreToolUse hook rewrote argument keys: command');
        return parseAgentResponse(
          JSON.stringify({
            thought: 'Testes passaram.',
            action: { type: 'complete_task', args: { summary: 'Finalizado após Stop hook e PreToolUse overwrite.' } },
            summary: 'Finalizado após Stop hook e PreToolUse overwrite.'
          })
        );
      }
    };

    const agent = new SharkAgent({
      name: 'hooked-agent',
      projectRoot: tmpDir,
      provider: mockProvider,
      tools: [cmdTool],
      hooks: [safetyHook],
      loadDiskHooks: false
    });

    const res = await agent.run('Limpe e teste o projeto');
    expect(res.success).toBe(true);
    expect(executedCmd).toBe('npm test -- --run');
    expect(res.summary).toBe('Finalizado após Stop hook e PreToolUse overwrite.');
  });

  it('performs direct peer-to-peer Agent Handoffs (handoff_to_agent) and records OpenTelemetry spans & usage', async () => {
    const tracer = new SharkTracer();

    const securitySpecialist = new SharkAgent({
      name: 'security-specialist',
      role: 'Application Security Auditor',
      projectRoot: tmpDir,
      tracer,
      provider: {
        streamChat: async prompt => {
          expect(prompt).toContain("HANDOFF RECEBIDO DE 'triage-agent'");
          return parseAgentResponse(
            JSON.stringify({
              thought: 'Analisando vulnerabilidades.',
              action: {
                type: 'complete_task',
                args: { summary: 'Auditoria concluída pelo Security Specialist.' }
              },
              summary: 'Auditoria concluída pelo Security Specialist.'
            })
          );
        }
      }
    });

    const triageAgent = new SharkAgent({
      name: 'triage-agent',
      role: 'Triage Coordinator',
      projectRoot: tmpDir,
      tracer,
      handoffs: [securitySpecialist],
      provider: {
        streamChat: async () =>
          parseAgentResponse(
            JSON.stringify({
              thought: 'Transferindo para o especialista de segurança.',
              action: {
                type: 'handoff_to_agent',
                args: {
                  target_agent: 'security-specialist',
                  context_summary: 'Revisar autenticação JWT na rota /login',
                  reason: 'Demanda de AppSec'
                }
              },
              summary: 'Transferindo para security-specialist'
            })
          )
      }
    });

    const emittedEvents: AgentOutboundEvent[] = [];
    let finalRes: any;
    const gen = triageAgent.stream('Faça uma auditoria de segurança no login');
    let next = await gen.next();
    while (!next.done) {
      emittedEvents.push(next.value);
      next = await gen.next();
    }
    finalRes = next.value;

    expect(emittedEvents.some(e => e.type === 'agent_handoff' && e.toAgent === 'security-specialist')).toBe(true);
    expect(finalRes.handoffAgent).toBe('security-specialist');
    expect(finalRes.summary).toBe('Auditoria concluída pelo Security Specialist.');
    expect(finalRes.usage).toBeDefined();
    expect(finalRes.usage.llmCalls).toBe(2);
    expect(finalRes.usage.totalTokens).toBeGreaterThan(0);

    const spans = tracer.getRecordedSpans(finalRes.usage.traceId);
    expect(spans.some(s => s.name === 'agent.turn')).toBe(true);
    expect(spans.some(s => s.name === 'llm.chat')).toBe(true);
    expect(spans.some(s => s.name === 'agent.handoff:security-specialist')).toBe(true);
  });

  it('checkpoints workspace files per turn and restores modified/created files on agent.rewind()', async () => {
    const existingFile = path.join(tmpDir, 'config.json');
    fs.writeFileSync(existingFile, '{"version": 1}', 'utf-8');

    const tools = codingToolsPreset({
      only: ['create_file', 'delete_file']
    });

    let callIdx = 0;
    const mockProvider: AIProvider = {
      streamChat: async () => {
        callIdx++;
        if (callIdx === 1) {
          return parseAgentResponse(
            JSON.stringify({
              thought: 'Modificando config.json e criando temp.txt',
              actions: [
                { type: 'create_file', args: { path: 'config.json', content: '{"version": 2}' } },
                { type: 'create_file', args: { path: 'temp.txt', content: 'temporary file' } }
              ],
              summary: 'Arquivos alterados'
            })
          );
        }
        return parseAgentResponse(
          JSON.stringify({
            thought: 'Concluído',
            action: { type: 'complete_task', args: { summary: 'Turno 1 concluído' } },
            summary: 'Turno 1 concluído'
          })
        );
      }
    };

    const agent = new SharkAgent({
      name: 'checkpoint-agent',
      projectRoot: tmpDir,
      provider: mockProvider,
      tools
    });

    await agent.run('Atualize os arquivos', { sessionId: 'sess-rewind' });
    expect(fs.readFileSync(existingFile, 'utf-8')).toBe('{"version": 2}');
    expect(fs.existsSync(path.join(tmpDir, 'temp.txt'))).toBe(true);

    // Rewind 1 turn: config.json must return to {"version": 1} and temp.txt must be removed!
    const rewindRes = await agent.rewind('sess-rewind', 1);
    expect(rewindRes.files.turnsRewound).toBe(1);
    expect(fs.readFileSync(existingFile, 'utf-8')).toBe('{"version": 1}');
    expect(fs.existsSync(path.join(tmpDir, 'temp.txt'))).toBe(false);
  });
});
