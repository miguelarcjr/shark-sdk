import * as fs from 'node:fs';
import * as path from 'node:path';
import fg from 'fast-glob';
import { z } from 'zod';
import { defineTool, type ToolDefinition } from './tool-registry.js';
import { AnchorStateManager } from './anchor-state-manager.js';
import { IgnoreFilterManager } from './ignore-filter.js';
import { ProcessManager } from './process-manager.js';
import { detectMimeType } from './mime-detector.js';
import { MemoryStore } from '../memory/memory-store.js';
import { StateDB } from '../memory/state-db.js';
import { SkillManager, createSkillTools } from './skill-manager.js';
import { BridgeToolsManager, createMcpBridgeTools } from '../mcp/index.js';
import { CronScheduler, CronToolHandler, createCronTool } from '../cron/index.js';

export interface CreateMemoryToolOptions {
  store?: MemoryStore;
  enforceDeleteGate?: boolean;
  onUpdated?: () => Promise<void> | void;
}

export function createMemoryTool(options: CreateMemoryToolOptions = {}): ToolDefinition<any> {
  const store = options.store || new MemoryStore();
  return defineTool({
    name: 'memory',
    description: "Gerencia a memória persistente ('memory' em MEMORY.md, 'user' em USER.md ou 'soul' em SOUL.md)",
    schema: z.object({
      action: z.enum(['add', 'replace', 'remove', 'read']),
      target: z.enum(['memory', 'user', 'soul']).default('memory'),
      content: z.string().optional(),
      old_str: z.string().optional()
    }),
    execute: async (args) => {
      if (options.enforceDeleteGate && args.action === 'remove') {
        return `[Action memory rejected]: Delete Gate active. Autonomous removal in background mode is prohibited.`;
      }
      if (args.action === 'read') {
        const text = await store.readFile(args.target);
        return `[Action memory read(${args.target}) Success]:\n${text}`;
      }
      const res = await store.updateFile(
        args.target,
        args.action,
        args.content || '',
        args.old_str
      );
      await options.onUpdated?.();
      return `[Action memory ${args.action}(${args.target}) Success]: ${res.usage}`;
    }
  });
}

export function createSessionSearchTool(stateDb?: StateDB): ToolDefinition<any> {
  return defineTool({
    name: 'session_search',
    description: 'Busca textual FTS5 em conversas passadas armazenadas no StateDB SQLite',
    schema: z.object({
      query: z.string(),
      limit: z.number().int().min(1).max(20).default(5).optional()
    }),
    execute: async (args, ctx) => {
      const dbPath = path.join(ctx.projectRoot, '.shark', 'state.db');
      const db = stateDb || new StateDB(dbPath);
      try {
        const results = db.search(args.query, { limit: args.limit ?? 5 });
        const formatted = results
          .map(r => `[${r.timestamp}] (${r.sessionId}) ${r.role}: ${r.content}`)
          .join('\n---\n');
        return `[Action session_search("${args.query}") Success - ${results.length} found]:\n${formatted || 'Nenhuma mensagem encontrada.'}`;
      } finally {
        if (!stateDb) db.close();
      }
    }
  });
}

export interface CodingToolsPresetOptions {
  anchorManager?: AnchorStateManager;
  memoryStore?: MemoryStore;
  stateDb?: StateDB;
  skillManager?: SkillManager;
  bridgeToolsManager?: BridgeToolsManager;
  cronScheduler?: CronScheduler | CronToolHandler;
  enableTerminal?: boolean;
  enableMemory?: boolean;
  enableSkills?: boolean;
  enableCron?: boolean;
  enforceDeleteGate?: boolean;
  /** Lista de nomes de tools nativas para desativar seletivamente (ex: ['delete_file', 'send_file']) */
  exclude?: string[];
  /** Lista branca: se definida, mantém APENAS as tools nativas especificadas (ex: ['read_file', 'search_code']) */
  only?: string[];
}

export function codingToolsPreset(options: CodingToolsPresetOptions = {}): ToolDefinition<any>[] {
  const anchorManager = options.anchorManager || new AnchorStateManager();
  const recentReadCounts = new Map<string, number>();

  const readFileTool = defineTool({
    name: 'read_file',
    description: 'Lê o conteúdo completo de um arquivo com âncoras semânticas por linha (palavra§linha)',
    schema: z.object({
      path: z.string().min(1, "O parâmetro 'path' é obrigatório.")
    }),
    execute: async ({ path: filePath }, ctx) => {
      const resolvedFilePath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(ctx.projectRoot, filePath);
      const readCount = (recentReadCounts.get(filePath) || 0) + 1;
      recentReadCounts.set(filePath, readCount);

      if (readCount >= 3) {
        return `[Action read_file(${filePath}) Blocked]: Leitura redundante bloqueada. O conteúdo completo deste arquivo já está no seu contexto acima. NÃO chame read_file novamente neste arquivo.`;
      }

      const content = anchorManager.getAnchoredContent(resolvedFilePath);
      const lines = content.split('\n');
      const totalLines = Math.max(0, lines.length - 1);
      let output = `[Action read_file(${filePath}) Success - ${totalLines} linhas, Arquivo completo]:\n[START_OF_FILE]\n${content}\n[END_OF_FILE]`;
      if (readCount === 2) {
        output += `\n\n⚠️ [LOOP NOTICE]: Você já leu '${filePath}' anteriormente. O arquivo completo já está disponível no seu contexto.`;
      }
      return output;
    }
  });

  const createFileTool = defineTool({
    name: 'create_file',
    description: 'Cria ou sobrescreve um arquivo inteiro com o conteúdo fornecido',
    sensitive: true,
    schema: z.object({
      path: z.string().min(1, "O parâmetro 'path' é obrigatório."),
      content: z.string().default('')
    }),
    execute: async ({ path: filePath, content }, ctx) => {
      const resolvedPath = path.resolve(ctx.projectRoot, filePath);
      const dir = path.dirname(resolvedPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(resolvedPath, content, 'utf-8');
      recentReadCounts.clear();
      return `[Action create_file(${filePath}) Success]`;
    }
  });

  const modifyFileTool = defineTool({
    name: 'modify_file',
    description: 'Modifica cirurgicamente um arquivo usando start_anchor e end_anchor (ou EOF)',
    sensitive: true,
    schema: z.object({
      path: z.string().min(1, "O parâmetro 'path' é obrigatório."),
      start_anchor: z.string().min(1, "O parâmetro 'start_anchor' é obrigatório."),
      end_anchor: z.string().min(1, "O parâmetro 'end_anchor' é obrigatório."),
      content: z.string().default('')
    }),
    execute: async ({ path: filePath, start_anchor, end_anchor, content }, ctx) => {
      const resolvedPath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(ctx.projectRoot, filePath);
      anchorManager.applyAnchoredEdit(resolvedPath, start_anchor, end_anchor, content);
      recentReadCounts.clear();
      return `[Action modify_file(${filePath}) Success]`;
    }
  });

  const deleteFileTool = defineTool({
    name: 'delete_file',
    description: 'Remove um arquivo do projeto',
    sensitive: true,
    schema: z.object({
      path: z.string().min(1, "O parâmetro 'path' é obrigatório.")
    }),
    execute: async ({ path: filePath }, ctx) => {
      const resolvedPath = path.resolve(ctx.projectRoot, filePath);
      if (fs.existsSync(resolvedPath)) {
        fs.rmSync(resolvedPath, { force: true });
      }
      return `[Action delete_file(${filePath}) Success]`;
    }
  });

  const listFilesTool = defineTool({
    name: 'list_files',
    description: 'Lista arquivos e pastas de um diretório',
    schema: z.object({
      path: z.string().default('.').optional()
    }),
    execute: async ({ path: dirPath = '.' }, ctx) => {
      const fullPath = path.resolve(ctx.projectRoot, dirPath);
      if (!fs.existsSync(fullPath)) {
        return `[Action list_files(${dirPath}) Failed]: Directory ${dirPath} does not exist.`;
      }
      const items = fs.readdirSync(fullPath, { withFileTypes: true });
      const listing = items
        .map(item => `${item.isDirectory() ? '[DIR]' : '[FILE]'} ${item.name}`)
        .join('\n');
      return `[Action list_files(${dirPath}) Success]:\n${listing}`;
    }
  });

  const searchFileTool = defineTool({
    name: 'search_file',
    description: 'Busca arquivos no workspace por padrão glob',
    schema: z.object({
      path: z.string().min(1)
    }),
    execute: async ({ path: pattern }, ctx) => {
      const ignoreManager = new IgnoreFilterManager(ctx.projectRoot);
      const entries = fg.sync(pattern, { cwd: ctx.projectRoot, dot: true });
      const filtered = entries.filter(e => !ignoreManager.isIgnored(e));
      if (filtered.length === 0) return `[Action search_file(${pattern}) Success]:\nNo files found matching pattern.`;
      return `[Action search_file(${pattern}) Success]:\n${filtered.slice(0, 50).join('\n')}`;
    }
  });

  const searchCodeTool = defineTool({
    name: 'search_code',
    description: 'Busca textual ou regex dentro dos arquivos do projeto',
    schema: z.object({
      path: z.string().default('**/*').optional(),
      query: z.string().min(1),
      is_regex: z.boolean().default(false).optional()
    }),
    execute: async ({ path: globPattern = '**/*', query, is_regex = false }, ctx) => {
      const ignoreManager = new IgnoreFilterManager(ctx.projectRoot);
      const pattern = globPattern.replace(/\\/g, '/').trim() || '**/*';
      const rawFiles = fg.sync(pattern, {
        cwd: ctx.projectRoot,
        dot: true,
        absolute: false,
        ignore: ['**/node_modules/**', '**/.git/**', '**/.shark/**', '**/_sharkrc/**', '**/dist/**']
      });
      const files = rawFiles.filter(f => !ignoreManager.isIgnored(f));
      if (files.length === 0) {
        return `No files found matching pattern: "${pattern}"`;
      }

      const searchRegex = is_regex
        ? new RegExp(query, 'gi')
        : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');

      const results: string[] = [];
      let totalMatches = 0;

      for (const filePath of files) {
        if (totalMatches >= 50) break;
        try {
          const fullPath = path.resolve(ctx.projectRoot, filePath);
          const stats = fs.statSync(fullPath);
          if (stats.isDirectory() || stats.size > 500 * 1024) continue;
          const lines = fs.readFileSync(fullPath, 'utf-8').split('\n');
          for (let i = 0; i < lines.length; i++) {
            if (totalMatches >= 50) break;
            searchRegex.lastIndex = 0;
            if (searchRegex.test(lines[i])) {
              results.push(`${filePath}:${i + 1}: ${lines[i].trim().slice(0, 500)}`);
              totalMatches++;
            }
          }
        } catch {}
      }

      if (results.length === 0) {
        return `No matches found for "${query}" in files matching "${pattern}"`;
      }
      return `Found ${totalMatches} match(es) for "${query}" in "${pattern}":\n${results.join('\n')}`;
    }
  });

  const sendFileTool = defineTool({
    name: 'send_file',
    description: 'Envia um arquivo ou mídia para o canal ativo do usuário',
    schema: z.object({
      path: z.string().min(1),
      caption: z.string().optional()
    }),
    execute: async ({ path: filePath, caption }, ctx) => {
      const resolvedPath = path.isAbsolute(filePath)
        ? filePath
        : path.resolve(ctx.projectRoot, filePath);
      if (!fs.existsSync(resolvedPath)) {
        throw new Error(`Arquivo não encontrado: ${filePath}`);
      }
      const mimeType = detectMimeType(resolvedPath);
      ctx.emitOutbound({
        type: 'media_attachment',
        sessionId: ctx.sessionId,
        filePath: resolvedPath,
        mimeType,
        caption
      });
      return `[Action send_file(${filePath}) Success]: Arquivo enviado (${mimeType}).`;
    }
  });

  const tools: ToolDefinition<any>[] = [
    readFileTool,
    createFileTool,
    modifyFileTool,
    deleteFileTool,
    listFilesTool,
    searchFileTool,
    searchCodeTool,
    sendFileTool
  ];

  if (options.enableTerminal !== false) {
    const runCommandTool = defineTool({
      name: 'run_command',
      description: 'Executa um comando no terminal (síncrono com auto-promoção ou em background)',
      sensitive: true,
      schema: z.object({
        command: z.string().min(1),
        background: z.boolean().optional(),
        timeout_seconds: z.number().optional(),
        notify_on_complete: z.boolean().optional(),
        watch_patterns: z.array(z.string()).optional()
      }),
      execute: async (args, ctx) => {
        const manager = ProcessManager.getInstance();
        const proc = await manager.spawn(args.command, {
          sessionId: ctx.sessionId,
          cwd: ctx.projectRoot,
          watchPatterns: args.watch_patterns,
          notifyOnComplete: args.notify_on_complete !== false
        });

        if (args.background) {
          await new Promise(r => setTimeout(r, 500));
          const logs = await manager.getLogs(proc.id, { lines: 20 });
          return `[Process '${proc.id}' started in background (PID: ${proc.pid})]\n${logs.lines.join('\n')}`;
        }

        const timeoutMs = (args.timeout_seconds || 30) * 1000;
        const start = Date.now();
        while (Date.now() - start < timeoutMs) {
          if (ctx.signal?.aborted) {
            await manager.kill(proc.id);
            throw new Error('Command interrupted via AbortSignal.');
          }
          const current = manager.get(proc.id);
          if (!current || current.status !== 'running') {
            const logs = await manager.getLogs(proc.id);
            return logs.lines.join('\n').trim() || 'Command executed successfully (no output).';
          }
          await new Promise(r => setTimeout(r, 100));
        }

        const logs = await manager.getLogs(proc.id, { lines: 20 });
        return `[Command promoted to background as '${proc.id}' (PID: ${proc.pid})]\n${logs.lines.join('\n')}`;
      }
    });

    const processTool = defineTool({
      name: 'process',
      description: 'Gerencia processos em segundo plano (list, poll, log, write, kill)',
      schema: z.object({
        action: z.enum(['list', 'poll', 'log', 'write', 'kill']),
        process_id: z.string().optional(),
        data: z.string().optional(),
        lines: z.number().optional(),
        offset: z.number().optional()
      }),
      execute: async (args, ctx) => {
        const manager = ProcessManager.getInstance();
        switch (args.action) {
          case 'list': {
            const list = manager.list(ctx.sessionId);
            if (list.length === 0) return 'No managed processes found for this session.';
            return list.map(p => `• [${p.id}] PID: ${p.pid} | Status: ${p.status.toUpperCase()} | Cmd: "${p.command}"`).join('\n');
          }
          case 'poll': {
            if (!args.process_id) throw new Error("Parameter 'process_id' is required for 'poll'.");
            const res = await manager.poll(args.process_id);
            return res.newLines.join('\n') || '(No new lines)';
          }
          case 'log': {
            if (!args.process_id) throw new Error("Parameter 'process_id' is required for 'log'.");
            const res = await manager.getLogs(args.process_id, { lines: args.lines, offset: args.offset });
            return res.lines.join('\n') || '(Empty log)';
          }
          case 'write': {
            if (!args.process_id || args.data === undefined) {
              throw new Error("Parameters 'process_id' and 'data' are required for 'write'.");
            }
            await manager.write(args.process_id, args.data);
            return `Sent ${args.data.length} chars to '${args.process_id}'.`;
          }
          case 'kill': {
            if (!args.process_id) throw new Error("Parameter 'process_id' is required for 'kill'.");
            await manager.kill(args.process_id);
            return `Process '${args.process_id}' terminated.`;
          }
        }
      }
    });

    tools.push(runCommandTool, processTool);
  }

  if (options.enableMemory !== false) {
    tools.push(
      createMemoryTool({
        store: options.memoryStore,
        enforceDeleteGate: options.enforceDeleteGate
      }),
      createSessionSearchTool(options.stateDb)
    );
  }

  if (options.enableSkills !== false) {
    tools.push(...createSkillTools(options.skillManager));
  }

  if (options.bridgeToolsManager) {
    tools.push(...createMcpBridgeTools(options.bridgeToolsManager));
  }

  if (options.enableCron || options.cronScheduler) {
    tools.push(createCronTool(options.cronScheduler));
  }

  let filteredTools = tools;
  if (Array.isArray(options.only) && options.only.length > 0) {
    const allowSet = new Set(options.only);
    filteredTools = filteredTools.filter(t => allowSet.has(t.name));
  }
  if (Array.isArray(options.exclude) && options.exclude.length > 0) {
    const denySet = new Set(options.exclude);
    filteredTools = filteredTools.filter(t => !denySet.has(t.name));
  }

  return filteredTools;
}
