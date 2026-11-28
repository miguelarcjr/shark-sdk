import { z } from 'zod';
import { defineTool, type ToolDefinition } from '../tools/tool-registry.js';
import { BridgeToolsManager, type BridgeExecutionResult } from './bridge-tools.js';
import { ToolCatalogSearch, type DeferredToolEntry, type ToolSearchResult } from './tool-catalog-search.js';
import { generateTieredManifest, type TieredDisclosureOptions } from './tiered-disclosure.js';
import { McpManager, type McpServerConfig, type McpServersMap } from './mcp-manager.js';

export {
  ToolCatalogSearch,
  type DeferredToolEntry,
  type ToolSearchResult,
  generateTieredManifest,
  type TieredDisclosureOptions,
  BridgeToolsManager,
  type BridgeExecutionResult,
  McpManager,
  type McpServerConfig,
  type McpServersMap
};

export function createMcpBridgeTools(bridge: BridgeToolsManager): ToolDefinition<any>[] {
  const toolSearch = defineTool({
    name: 'tool_search',
    description: 'Pesquisa ferramentas MCP no catálogo ativo usando busca léxica BM25',
    schema: z.object({
      queries: z.array(z.string()).min(1),
      limit: z.number().int().min(1).max(20).optional()
    }),
    execute: async ({ queries, limit }) => {
      const res = await bridge.executeToolSearch({ queries, limit });
      return `[Action tool_search Success]:\n${JSON.stringify(res.output, null, 2)}`;
    }
  });

  const toolDescribe = defineTool({
    name: 'tool_describe',
    description: 'Obtém o schema JSON completo e descrição detalhada de ferramentas MCP sob demanda',
    schema: z.object({
      names: z.array(z.string()).min(1)
    }),
    execute: async ({ names }) => {
      const res = await bridge.executeToolDescribe({ names });
      return `[Action tool_describe Success]:\n${JSON.stringify(res.output, null, 2)}`;
    }
  });

  const toolCall = defineTool({
    name: 'tool_call',
    description: 'Executa uma ferramenta MCP com seus respectivos argumentos',
    schema: z.object({
      name: z.string().min(1),
      arguments: z.union([z.record(z.string(), z.any()), z.string()]).optional()
    }),
    execute: async ({ name, arguments: rawArgs }) => {
      const parsedArgs =
        typeof rawArgs === 'string'
          ? JSON.parse(rawArgs || '{}')
          : rawArgs || {};
      const res = await bridge.executeToolCall({ name, arguments: parsedArgs });
      if (!res.success) {
        throw new Error(typeof res.output === 'string' ? res.output : JSON.stringify(res.output));
      }
      return `[Action tool_call(${name}) Success]:\n${
        typeof res.output === 'string' ? res.output : JSON.stringify(res.output, null, 2)
      }`;
    }
  });

  return [toolSearch, toolDescribe, toolCall];
}
