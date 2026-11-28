import { z } from 'zod';
import type { AgentOutboundEvent } from '../events.js';
import { noopLogger, type SdkLogger } from '../logger.js';

export interface ToolExecutionContext {
  projectRoot: string;
  sessionId: string;
  signal?: AbortSignal;
  logger?: SdkLogger;
  emitOutbound: (event: AgentOutboundEvent) => void;
}

export interface ToolDefinition<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  schema: TSchema;
  sensitive?: boolean;
  execute: (args: z.infer<TSchema>, context: ToolExecutionContext) => Promise<string> | string;
}

export function defineTool<TSchema extends z.ZodTypeAny>(
  definition: ToolDefinition<TSchema>
): ToolDefinition<TSchema> {
  return definition;
}

/**
 * Converts a Zod schema into an OpenAI Strict Mode compatible JSON Schema object
 * (`additionalProperties: false`, all properties in `required`, optional fields typed as `[type, "null"]`).
 */
function getZodDef(s: unknown): Record<string, any> | undefined {
  if (!s || typeof s !== 'object') return undefined;
  return (s as any)._zod?.def ?? (s as any)._def;
}

export function zodToStrictJsonSchema(schema: z.ZodTypeAny): Record<string, any> {
  const unwrap = (
    s: z.ZodTypeAny
  ): { inner: z.ZodTypeAny; optional: boolean; description?: string } => {
    let curr: any = s;
    let optional = false;
    let description: string | undefined = curr?.description ?? getZodDef(curr)?.description;

    while (curr) {
      const def = getZodDef(curr);
      if (!def) break;
      const ownDesc = curr?.description ?? def.description;
      if (ownDesc && !description) {
        description = ownDesc;
      }
      const kind = def.typeName ?? def.type;
      if (
        kind === 'ZodOptional' ||
        kind === 'ZodNullable' ||
        kind === 'ZodDefault' ||
        kind === 'optional' ||
        kind === 'nullable' ||
        kind === 'default' ||
        kind === 'prefault'
      ) {
        optional = true;
        curr = def.innerType;
      } else if (kind === 'ZodEffects' || kind === 'pipe' || kind === 'transform') {
        curr = def.in ?? def.schema ?? def.innerType;
      } else {
        break;
      }
    }
    return { inner: curr, optional, description };
  };

  const convertNode = (s: z.ZodTypeAny, forceNullable = false): Record<string, any> => {
    const { inner, optional, description } = unwrap(s);
    const isNullAllowed = forceNullable || optional;
    const def = getZodDef(inner);
    const kind = def?.typeName ?? def?.type;
    let base: Record<string, any> = { type: 'string' };

    if (kind === 'ZodString' || kind === 'string') {
      base = { type: isNullAllowed ? ['string', 'null'] : 'string' };
    } else if (kind === 'ZodNumber' || kind === 'number' || kind === 'int') {
      base = { type: isNullAllowed ? ['number', 'null'] : 'number' };
    } else if (kind === 'ZodBoolean' || kind === 'boolean') {
      base = { type: isNullAllowed ? ['boolean', 'null'] : 'boolean' };
    } else if (kind === 'ZodEnum' || kind === 'enum') {
      const rawValues = def?.values
        ? Array.from(def.values)
        : def?.entries
          ? Object.values(def.entries)
          : [];
      const values = [...rawValues];
      if (isNullAllowed && !values.includes(null)) values.push(null);
      base = {
        type: isNullAllowed ? ['string', 'null'] : 'string',
        enum: values
      };
    } else if (kind === 'ZodArray' || kind === 'array') {
      const elem = def?.element ?? def?.type;
      const itemSchema = elem ? convertNode(elem, false) : { type: 'string' };
      base = {
        type: isNullAllowed ? ['array', 'null'] : 'array',
        items: itemSchema
      };
    } else if (kind === 'ZodObject' || kind === 'object') {
      const shape = typeof def?.shape === 'function' ? def.shape() : def?.shape || {};
      const properties: Record<string, any> = {};
      const required: string[] = [];

      for (const [key, propZod] of Object.entries(shape)) {
        required.push(key);
        properties[key] = convertNode(propZod as z.ZodTypeAny, false);
      }

      base = {
        type: isNullAllowed ? ['object', 'null'] : 'object',
        additionalProperties: false,
        properties,
        required
      };
    } else if (kind === 'ZodUnion' || kind === 'union') {
      const options: any[] = def?.options || [];
      const firstObj = options.find((opt) => {
        const k = getZodDef(opt)?.typeName ?? getZodDef(opt)?.type;
        return k === 'ZodObject' || k === 'object';
      });
      if (firstObj) {
        base = convertNode(firstObj, isNullAllowed);
      } else {
        base = { type: isNullAllowed ? ['string', 'null'] : 'string' };
      }
    } else {
      base = { type: isNullAllowed ? ['string', 'null'] : 'string' };
    }

    if (description) {
      base.description = description;
    }
    return base;
  };

  const root = convertNode(schema, false);
  if (root.type !== 'object' && !Array.isArray(root.type)) {
    return {
      type: 'object',
      additionalProperties: false,
      properties: {},
      required: []
    };
  }
  root.type = 'object';
  return root;
}

function stripNullProperties(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map((item) => stripNullProperties(item));
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (v !== null && v !== undefined) {
        out[k] = stripNullProperties(v);
      }
    }
    return out;
  }
  return val;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition<any>>();

  constructor(initialTools: ToolDefinition<any>[] = []) {
    for (const tool of initialTools) {
      this.register(tool);
    }
  }

  public register<TSchema extends z.ZodTypeAny>(tool: ToolDefinition<TSchema>): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  public unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  public get(name: string): ToolDefinition<any> | undefined {
    return this.tools.get(name);
  }

  public has(name: string): boolean {
    return this.tools.has(name);
  }

  public list(): ToolDefinition<any>[] {
    return Array.from(this.tools.values());
  }

  public listNames(): string[] {
    return Array.from(this.tools.keys());
  }

  /**
   * Dynamically compiles a strict OpenAI JSON Schema (`useStructuredOutputs: true`)
   * with `anyOf` branches for every registered tool + built-in lifecycle actions.
   */
  public compileStructuredResponseSchema(options?: {
    includeSubagentAction?: boolean;
    includeWaitAndNotify?: boolean;
    handoffTargets?: string[];
  }): Record<string, any> {
    const anyOfBranches: Array<Record<string, any>> = [];

    for (const tool of this.tools.values()) {
      const strictArgs = zodToStrictJsonSchema(tool.schema);
      anyOfBranches.push({
        type: 'object',
        additionalProperties: false,
        required: ['type', 'args'],
        properties: {
          type: { type: 'string', enum: [tool.name] },
          args: strictArgs
        }
      });
    }

    // Built-in conversational & lifecycle actions
    anyOfBranches.push(
      {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'args'],
        properties: {
          type: { type: 'string', enum: ['talk_with_user'] },
          args: {
            type: 'object',
            additionalProperties: false,
            required: ['content'],
            properties: {
              content: { type: 'string' }
            }
          }
        }
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['type', 'args'],
        properties: {
          type: { type: 'string', enum: ['complete_task'] },
          args: {
            type: 'object',
            additionalProperties: false,
            required: ['summary'],
            properties: {
              summary: { type: 'string' }
            }
          }
        }
      }
    );

    if (options?.includeSubagentAction !== false) {
      anyOfBranches.push({
        type: 'object',
        additionalProperties: false,
        required: ['type', 'args'],
        properties: {
          type: { type: 'string', enum: ['invoke_subagent'] },
          args: {
            type: 'object',
            additionalProperties: false,
            required: ['task_file', 'Subagents'],
            properties: {
              task_file: { type: ['string', 'null'] },
              Subagents: {
                type: ['array', 'null'],
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['TypeName', 'Role', 'Prompt'],
                  properties: {
                    TypeName: { type: 'string' },
                    Role: { type: 'string' },
                    Prompt: { type: 'string' }
                  }
                }
              }
            }
          }
        }
      });
    }

    if (options?.includeWaitAndNotify !== false) {
      anyOfBranches.push(
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'args'],
          properties: {
            type: { type: 'string', enum: ['wait'] },
            args: {
              type: 'object',
              additionalProperties: false,
              required: ['duration_seconds'],
              properties: {
                duration_seconds: { type: ['number', 'null'] }
              }
            }
          }
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'args'],
          properties: {
            type: { type: 'string', enum: ['notify_user'] },
            args: {
              type: 'object',
              additionalProperties: false,
              required: ['content'],
              properties: {
                content: { type: 'string' }
              }
            }
          }
        }
      );
    }

    if (options?.handoffTargets && options.handoffTargets.length > 0) {
      anyOfBranches.push({
        type: 'object',
        additionalProperties: false,
        required: ['type', 'args'],
        properties: {
          type: { type: 'string', enum: ['handoff_to_agent'] },
          args: {
            type: 'object',
            additionalProperties: false,
            required: ['target_agent', 'context_summary', 'reason'],
            properties: {
              target_agent: { type: 'string', enum: options.handoffTargets },
              context_summary: { type: 'string' },
              reason: { type: ['string', 'null'] }
            }
          }
        }
      });
    }

    const allActionNames = [
      ...this.listNames(),
      'talk_with_user',
      'complete_task',
      ...(options?.includeSubagentAction !== false ? ['invoke_subagent'] : []),
      ...(options?.includeWaitAndNotify !== false ? ['wait', 'notify_user'] : []),
      ...(options?.handoffTargets && options.handoffTargets.length > 0 ? ['handoff_to_agent'] : [])
    ];

    return {
      type: 'object',
      additionalProperties: false,
      required: ['thought', 'action', 'summary'],
      properties: {
        thought: {
          type: 'string',
          description: 'Explicação detalhada do raciocínio lógico antes de executar a ação.'
        },
        action: {
          anyOf: anyOfBranches
        },
        actions: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'args'],
            properties: {
              type: { type: 'string', enum: allActionNames },
              args: { type: 'object', additionalProperties: true }
            }
          }
        },
        summary: {
          type: 'string',
          description: 'Resumo de 1 frase do que foi realizado nesta rodada.'
        }
      }
    };
  }

  /**
   * Builds the dynamic System Prompt instructions reflecting ONLY the currently active tools
   * in this ToolRegistry + any custom tools registered via `defineTool()`.
   */
  public buildDynamicToolsPrompt(): string {
    const blocks: string[] = [];

    if (this.has('read_file') || this.has('modify_file') || this.has('create_file')) {
      blocks.push(`ℹ️ SISTEMA DE ÂNCORAS PARA LEITURA/EDIÇÃO DE ARQUIVOS (Anchor System):
- Ao ler arquivos com 'read_file', cada linha é retornada no formato: \`palavra_âncora§número_linha§conteúdo_da_linha\`.
- Para reescrever um arquivo inteiro com código novo: use 'create_file' com args: { "path": "...", "content": "..." }.
- Para alterações cirúrgicas entre linhas existentes: use 'modify_file' informando \`start_anchor\` e \`end_anchor\` das linhas que deseja substituir.
- Para ADICIONAR (append) código ao final do arquivo: use \`start_anchor: 'EOF'\` e \`end_anchor: 'EOF'\` passando APENAS o trecho novo em \`content\`.
- ⚠️ REGRA CRÍTICA DO CAMPO 'content': O campo 'content' deve conter APENAS o código-fonte limpo, sem prefixos de âncora.`);
    }

    if (this.has('run_command') || this.has('process')) {
      blocks.push(`🖥️ EXECUÇÃO NO TERMINAL E GESTÃO DE PROCESSOS ('run_command' & 'process'):
- COMANDOS CURTOS/SÍNCRONOS: use 'run_command' com args: { "command": "..." }.
- SERVIDORES E PROCESSOS CONTÍNUOS: SEMPRE execute 'run_command' com args: { "command": "...", "background": true, "watch_patterns": ["..."] }. NUNCA use '&' ou 'nohup'.
- GESTÃO DE PROCESSOS EM BACKGROUND ('process'): action: 'list' | 'poll' | 'log' | 'write' | 'kill'.`);
    }

    if (this.has('memory')) {
      blocks.push(`🧠 SISTEMA DE MEMÓRIA PERSISTENTE ('memory'):
- target: 'memory' (Fatos duráveis do repositório em MEMORY.md) | 'user' (Preferências do desenvolvedor em USER.md).
- action: 'add' | 'replace' | 'remove' | 'read'. Sempre registre fatos de forma DECLARATIVA.`);
    }

    if (this.has('session_search')) {
      blocks.push(`🔍 BUSCA EM CONVERSAS PASSADAS ('session_search'):
- Use 'session_search' com args: { "query": "termo", "limit": 5 } para pesquisar decisões ou contextos de sessões anteriores via FTS5.`);
    }

    if (this.has('skills_list') || this.has('skill_view') || this.has('skill_manage')) {
      blocks.push(`⚡ CATÁLOGO DE SKILLS E MEMÓRIA PROCEDURAL:
- Consulte <skills_index> ou chame 'skills_list', carregue instruções com 'skill_view' ({ "name": "..." }) e crie/atualize skills com 'skill_manage'.`);
    }

    if (this.has('tool_search') || this.has('tool_describe') || this.has('tool_call')) {
      blocks.push(`ℹ️ FERRAMENTAS ESTENDIDAS E MCP (Progressive Disclosure):
- Use 'tool_search' ({ "queries": ["..."] }) para buscar ferramentas no catálogo MCP.
- Use 'tool_describe' ({ "names": ["..."] }) para inspecionar o schema JSON sob demanda.
- Use 'tool_call' ({ "name": "...", "arguments": { ... } }) para executar a ferramenta MCP.`);
    }

    if (this.has('cronjob')) {
      blocks.push(`🕒 AGENDAMENTO DE TAREFAS AUTÔNOMAS ('cronjob'):
- action: 'create' | 'list' | 'update' | 'pause' | 'resume' | 'run' | 'remove'.
- Suporta 'schedule' ('30m', 'every 2h', '0 9 * * *', ISO), 'prompt', 'script', 'monitor_script' (watchdog SHA-256) e supressão '[SILENT]'.`);
    }

    const toolSummaries = this.list().map(tool => {
      const jsonSchema = zodToStrictJsonSchema(tool.schema);
      const props = jsonSchema.properties ? Object.keys(jsonSchema.properties).join(', ') : '';
      return `- **${tool.name}**: ${tool.description} (args: { ${props} })`;
    });

    if (toolSummaries.length > 0) {
      blocks.push(`🛠️ FERRAMENTAS ATIVAS NESTE AGENTE:\n${toolSummaries.join('\n')}`);
    }

    blocks.push(`🚨 FORMATO OBRIGATÓRIO DE RESPOSTA JSON:
Responda APENAS com um objeto JSON válido seguindo o envelope:
{
  "thought": "Explicação do raciocínio lógico antes de agir.",
  "action": {
    "type": "${[...this.listNames(), 'talk_with_user', 'complete_task', 'invoke_subagent', 'wait', 'notify_user'].join('" | "')}",
    "args": { /* parâmetros da ferramenta */ }
  },
  "summary": "Resumo de 1 frase do que você realizou nesta rodada."
}`);

    return blocks.join('\n\n');
  }

  /**
   * Validates and executes a registered tool.
   */
  public async execute(
    name: string,
    rawArgs: unknown,
    context: ToolExecutionContext
  ): Promise<{ success: boolean; output: string }> {
    const tool = this.tools.get(name);
    if (!tool) {
      return {
        success: false,
        output: `[SYSTEM ERROR]: Unknown tool '${name}'. Registered tools: [${this.listNames().join(', ')}]`
      };
    }

    let parsed = tool.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) {
      const stripped = stripNullProperties(rawArgs ?? {});
      const retried = tool.schema.safeParse(stripped);
      if (retried.success) {
        parsed = retried;
      }
    }
    if (!parsed.success) {
      return {
        success: false,
        output: `[Action ${name} Validation Failed]: ${parsed.error.issues.map((i: { path: PropertyKey[]; message: string }) => `${i.path.map(String).join('.')}: ${i.message}`).join('; ')}`
      };
    }

    try {
      const output = await tool.execute(parsed.data, {
        ...context,
        logger: context.logger || noopLogger
      });
      return { success: true, output };
    } catch (err: any) {
      return {
        success: false,
        output: `[Action ${name} Failed]: ${err?.message || String(err)}`
      };
    }
  }
}
