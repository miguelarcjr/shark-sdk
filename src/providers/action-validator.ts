export interface ActionValidationResult {
  isValid: boolean;
  errorMessage?: string;
  candidateTool?: string;
}

export interface NativeToolValidationRule {
  description: string;
  required: string[];
  optional?: string[];
  exampleArgs: Record<string, any>;
  recoveryHint?: string;
}

export const NATIVE_TOOLS_VALIDATION_RULES: Record<string, NativeToolValidationRule> = {
  read_file: {
    description: 'Lê o conteúdo de um arquivo em disco com marcadores de linha e âncoras.',
    required: ['path'],
    exampleArgs: { path: 'src/index.ts' }
  },
  modify_file: {
    description: 'Substitui um trecho do arquivo identificado por âncoras exatas de início e fim.',
    required: ['path', 'start_anchor', 'end_anchor', 'content'],
    exampleArgs: {
      path: 'src/index.ts',
      start_anchor: 'anchor_start_word§1',
      end_anchor: 'anchor_end_word§5',
      content: 'export const updated = true;'
    },
    recoveryHint:
      'Se você ainda não inspecionou o arquivo, execute read_file primeiro para obter as palavras-âncora.'
  },
  create_file: {
    description: 'Cria ou sobrescreve completamente um arquivo no caminho especificado.',
    required: ['path', 'content'],
    exampleArgs: { path: 'src/utils.ts', content: 'export const sum = (a: number, b: number) => a + b;' }
  },
  delete_file: {
    description: 'Remove um arquivo do sistema de arquivos.',
    required: ['path'],
    exampleArgs: { path: 'temp/cache.json' }
  },
  search_code: {
    description: 'Busca por texto exato ou regex no código-fonte.',
    required: ['query'],
    optional: ['path', 'is_regex'],
    exampleArgs: { query: 'function authenticate', path: 'src/' }
  },
  search_file: {
    description: 'Busca arquivos pelo padrão glob no repositório.',
    required: ['path'],
    exampleArgs: { path: '**/*.ts' }
  },
  run_command: {
    description: 'Executa um comando no terminal do sistema operacional.',
    required: ['command'],
    exampleArgs: { command: 'npm test' }
  },
  process: {
    description: 'Gerencia subprocessos assíncronos e interativos.',
    required: ['action'],
    optional: ['process_id', 'data', 'lines', 'offset'],
    exampleArgs: { action: 'list' }
  },
  send_file: {
    description: 'Envia um arquivo ou mídia para o usuário.',
    required: ['path'],
    optional: ['caption'],
    exampleArgs: { path: 'reports/summary.pdf', caption: 'Relatório final' }
  },
  tool_search: {
    description: 'Pesquisa ferramentas MCP no catálogo ativo usando busca léxica BM25.',
    required: ['queries'],
    optional: ['limit'],
    exampleArgs: { queries: ['database query'] }
  },
  tool_describe: {
    description: 'Obtém o schema JSON e descrição detalhada de ferramentas MCP sob demanda.',
    required: ['names'],
    exampleArgs: { names: ['mcp_sqlite_query'] }
  },
  tool_call: {
    description: 'Executa uma ferramenta MCP com seus respectivos argumentos.',
    required: ['name'],
    optional: ['arguments'],
    exampleArgs: { name: 'mcp_sqlite_query', arguments: { query: 'SELECT 1;' } }
  },
  skill_view: {
    description: 'Visualiza as instruções de uma habilidade específica.',
    required: ['name'],
    optional: ['file_path'],
    exampleArgs: { name: 'brainstorming' }
  },
  skill_manage: {
    description: 'Cria, edita, aplica patch ou remove arquivos/skills no repositório.',
    required: ['action', 'name'],
    optional: ['content', 'file_path', 'old_string', 'new_string'],
    exampleArgs: { action: 'patch', name: 'my-skill', old_string: 'old', new_string: 'new' }
  },
  memory: {
    description: 'Gerencia memória persistente (projeto ou usuário).',
    required: ['action'],
    optional: ['target', 'content', 'old_str'],
    exampleArgs: { action: 'add', target: 'memory', content: '- Fato durável sobre o projeto.' }
  },
  session_search: {
    description: 'Pesquisa histórico de conversas anteriores via FTS5.',
    required: ['query'],
    optional: ['limit'],
    exampleArgs: { query: 'termo de busca', limit: 5 }
  },
  cronjob: {
    description: 'Gerencia tarefas agendadas (cronjobs) para execução futura ou recorrente.',
    required: ['action'],
    optional: [
      'schedule',
      'prompt',
      'script',
      'monitor_script',
      'no_agent',
      'skills',
      'deliver',
      'attach_to_session',
      'id',
      'name'
    ],
    exampleArgs: { action: 'create', schedule: 'every 1h', prompt: 'Verificar status do servidor' }
  },
  handoff_to_agent: {
    description: 'Transfere (Handoff peer-to-peer) o controle da conversa diretamente para um agente especialista.',
    required: ['target_agent', 'context_summary'],
    optional: ['reason'],
    exampleArgs: {
      target_agent: 'security-auditor',
      context_summary: 'Auditar as rotas de autenticação recém-implementadas.',
      reason: 'Requer revisão especializada de segurança.'
    }
  }
};

export class ActionValidator {
  static validate(parsedObj: any, bridgeToolsManager?: any): ActionValidationResult {
    if (!parsedObj || typeof parsedObj !== 'object') {
      return {
        isValid: false,
        errorMessage: ActionValidator.formatEnvelopeError('A resposta não é um objeto JSON válido.')
      };
    }

    if (typeof parsedObj.action === 'string') {
      const toolName = parsedObj.action.trim();
      return {
        isValid: false,
        candidateTool: toolName,
        errorMessage: ActionValidator.formatEnvelopeError(
          `Você enviou uma chamada plana com "action": "${toolName}". Todas as ações DEVEM seguir o envelope padrão com bloco 'action' contendo 'type' e 'args'.`,
          toolName
        )
      };
    }

    if (
      !parsedObj.action &&
      (!parsedObj.actions || parsedObj.actions.length === 0) &&
      typeof parsedObj.type === 'string'
    ) {
      const toolName = parsedObj.type.trim();
      return {
        isValid: false,
        candidateTool: toolName,
        errorMessage: ActionValidator.formatEnvelopeError(
          `Você enviou a propriedade "type": "${toolName}" na raiz. Todas as ações DEVEM estar aninhadas no objeto "action": { "type": "...", "args": { ... } }.`,
          toolName
        )
      };
    }

    const candidateAction =
      parsedObj.action ||
      (Array.isArray(parsedObj.actions) && parsedObj.actions.length > 0
        ? parsedObj.actions[0]
        : undefined);

    if (!candidateAction || typeof candidateAction !== 'object' || typeof candidateAction.type !== 'string') {
      return { isValid: true };
    }

    const toolName = candidateAction.type.trim();
    const args =
      candidateAction.args && typeof candidateAction.args === 'object'
        ? candidateAction.args
        : candidateAction;

    const nativeRule = NATIVE_TOOLS_VALIDATION_RULES[toolName];
    if (nativeRule) {
      for (const reqField of nativeRule.required) {
        const val = args[reqField] ?? candidateAction[reqField];
        if (val === undefined || val === null || (typeof val === 'string' && val.trim() === '')) {
          return {
            isValid: false,
            candidateTool: toolName,
            errorMessage: ActionValidator.formatParameterError(
              toolName,
              `Parâmetro obrigatório '${reqField}' ausente ou vazio em 'args'.`,
              nativeRule
            )
          };
        }
      }
    }

    if (bridgeToolsManager && typeof bridgeToolsManager.isBridgeTool === 'function') {
      if (bridgeToolsManager.isBridgeTool(toolName)) {
        return {
          isValid: false,
          candidateTool: toolName,
          errorMessage: `[SYSTEM ERROR]: A ferramenta '${toolName}' é uma extensão MCP e deve ser executada através do envelope 'tool_call' com args: { "name": "${toolName}", "arguments": { ... } }.`
        };
      }
    }

    return { isValid: true, candidateTool: toolName };
  }

  static formatEnvelopeError(reason: string, toolName?: string): string {
    const def = toolName ? NATIVE_TOOLS_VALIDATION_RULES[toolName] : undefined;
    const exampleBlock = def
      ? `\n\n💡 EXEMPLO DE USO CORRETO PARA '${toolName}':\n${JSON.stringify(
          {
            thought: `Executando ${toolName}...`,
            action: { type: toolName, args: def.exampleArgs },
            summary: `Chamando ${toolName}.`
          },
          null,
          2
        )}`
      : '';

    return `[SYSTEM ERROR]: Formato de envelope de ação inválido.\nMotivo: ${reason}\n\n📋 ENVELOPE OBRIGATÓRIO:\n{\n  "thought": "Explicação do raciocínio...",\n  "action": {\n    "type": "nome_da_ferramenta",\n    "args": { /* parâmetros */ }\n  },\n  "summary": "Resumo de 1 frase."\n}${exampleBlock}`;
  }

  static formatParameterError(
    toolName: string,
    reason: string,
    def: NativeToolValidationRule
  ): string {
    const hint = def.recoveryHint ? `\n💡 DICA DE RECUPERAÇÃO:\n${def.recoveryHint}` : '';
    return `[SYSTEM ERROR]: [Action ${toolName} Failed]: Parâmetros inválidos em 'args'.\nMotivo: ${reason}\nCampos obrigatórios em 'args': ${JSON.stringify(def.required)}\n\n💡 EXEMPLO DE USO CORRETO:\n${JSON.stringify(
      {
        thought: `Executando ${toolName}...`,
        action: { type: toolName, args: def.exampleArgs },
        summary: `Chamando ${toolName}.`
      },
      null,
      2
    )}${hint}`;
  }
}

