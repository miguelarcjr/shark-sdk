export interface StoredMessage {
  id?: number;
  sessionId: string;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  timestamp?: string;
}

export interface SessionSearchResult extends StoredMessage {
  rank: number;
}

export interface StorageProvider {
  recordMessage(sessionId: string, role: StoredMessage['role'], content: string): Promise<void> | void;
  getHistory(sessionId: string): Promise<StoredMessage[]> | StoredMessage[];
  saveHistory(sessionId: string, messages: StoredMessage[]): Promise<void> | void;
  search(query: string, options?: { limit?: number; sessionId?: string }): Promise<SessionSearchResult[]> | SessionSearchResult[];
  close?(): Promise<void> | void;
}

export type MemoryTarget = 'memory' | 'user' | 'soul';

export interface MemorySnapshot {
  memory: string;
  user: string;
  soul: string;
  memoryUsage: { current: number; max: number; percentage: number };
  userUsage: { current: number; max: number; percentage: number };
  composedPromptBlock: string;
}

export interface MemoryProvider {
  readFile(target: MemoryTarget): Promise<string>;
  loadSnapshot(): Promise<MemorySnapshot>;
  updateFile(
    target: MemoryTarget,
    action: 'add' | 'replace' | 'remove',
    content: string,
    oldStr?: string
  ): Promise<{ success: boolean; usage: string; current_entries?: string[] }>;
}

export { StateDB, type SearchResult } from './state-db.js';
export { MemoryStore, type MemoryStoreLimits, type MemoryStoreOptions } from './memory-store.js';
export { HistoryManager, mergeConsecutiveRoles, type ChatMessage } from './history-manager.js';
export { ContextCompressor, type CompressOptions, type SummarizerProvider } from './context-compressor.js';
export { HERMES_COMPRESSION_SYSTEM_PROMPT, buildCompressionUserPrompt } from './compression-prompt.js';
export {
  WorkspaceCheckpointer,
  type FileSnapshotEntry,
  type TurnCheckpoint,
  type RewindFilesResult
} from './workspace-checkpointer.js';
