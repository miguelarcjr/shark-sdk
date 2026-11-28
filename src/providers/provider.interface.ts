export interface AgentAction {
  type: string;
  args?: Record<string, any> | null;
  isSynthetic?: boolean | null;
  [key: string]: any;
}

export interface AgentResponse {
  thought?: string | null;
  action?: AgentAction | null;
  actions: AgentAction[];
  summary?: string;
  isError?: boolean;
  errorMessage?: string;
  message?: string;
  conversation_id?: string;
}

export interface ChatOptions {
  onChunk?: (chunk: string) => void;
  onReasoningChunk?: (chunk: string) => void;
  onComplete?: (response: AgentResponse) => void;
  conversationId?: string;
  agentType?: string;
  systemPrompt?: string;
  hasMcpServers?: boolean;
  responseJsonSchema?: Record<string, any>;
  signal?: AbortSignal;
}

export interface CompletePromptOptions {
  systemPrompt?: string;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AIProvider {
  streamChat(prompt: string, options: ChatOptions): Promise<AgentResponse>;
  completePrompt?(prompt: string, options?: CompletePromptOptions): Promise<string>;
}

