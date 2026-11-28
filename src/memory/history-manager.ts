import fs from 'node:fs';
import path from 'node:path';
import type { StorageProvider } from './index.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export function mergeConsecutiveRoles(messages: ChatMessage[]): ChatMessage[] {
  const result: ChatMessage[] = [];
  for (const msg of messages) {
    if (!msg || !msg.content) continue;
    if (result.length > 0 && result[result.length - 1].role === msg.role) {
      result[result.length - 1] = {
        ...result[result.length - 1],
        content: `${result[result.length - 1].content}\n\n${msg.content}`
      };
    } else {
      result.push({ ...msg });
    }
  }
  return result;
}

export class HistoryManager {
  private static storageProvider?: StorageProvider;

  static setStorageProvider(provider?: StorageProvider): void {
    this.storageProvider = provider;
  }

  private static getHistoryDir(projectRoot: string = process.cwd()): string {
    const dir = path.resolve(projectRoot, '_sharkrc', 'history');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  private static getFilePath(conversationId: string, projectRoot?: string): string {
    return path.resolve(this.getHistoryDir(projectRoot), `${conversationId}.json`);
  }

  static async getHistory(conversationId: string, projectRoot?: string): Promise<ChatMessage[]> {
    const filePath = this.getFilePath(conversationId, projectRoot);
    if (!fs.existsSync(filePath)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ChatMessage[]) : [];
    } catch {
      return [];
    }
  }

  static async saveHistory(conversationId: string, messages: ChatMessage[], projectRoot?: string): Promise<void> {
    const filePath = this.getFilePath(conversationId, projectRoot);
    fs.writeFileSync(filePath, JSON.stringify(messages, null, 2), 'utf-8');
  }

  static async deleteHistory(conversationId: string, projectRoot?: string): Promise<void> {
    if (this.storageProvider) {
      await this.storageProvider.saveHistory(conversationId, []);
    }
    const filePath = this.getFilePath(conversationId, projectRoot);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }

  static async clearHistory(conversationId: string, projectRoot?: string): Promise<void> {
    await this.deleteHistory(conversationId, projectRoot);
    const rawPath = this.getRawFilePath(conversationId, projectRoot);
    if (fs.existsSync(rawPath)) {
      fs.unlinkSync(rawPath);
    }
  }

  static async appendMessage(conversationId: string, message: ChatMessage, projectRoot?: string): Promise<void> {
    const history = await this.getHistory(conversationId, projectRoot);
    history.push(message);
    await this.saveHistory(conversationId, history, projectRoot);
  }

  private static getRawFilePath(conversationId: string, projectRoot?: string): string {
    return path.resolve(this.getHistoryDir(projectRoot), `${conversationId}.raw.json`);
  }

  static getRawHistoryPath(conversationId: string, projectRoot?: string): string {
    return this.getRawFilePath(conversationId, projectRoot);
  }

  static async getRawHistory(conversationId: string, projectRoot?: string): Promise<ChatMessage[]> {
    if (this.storageProvider) {
      try {
        const stored = await this.storageProvider.getHistory(conversationId);
        if (stored && stored.length > 0) {
          return stored.map(m => ({ role: m.role as ChatMessage['role'], content: m.content }));
        }
      } catch {}
    }
    const filePath = this.getRawFilePath(conversationId, projectRoot);
    if (!fs.existsSync(filePath)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as ChatMessage[]) : [];
    } catch {
      return [];
    }
  }

  static async saveRawHistory(conversationId: string, history: ChatMessage[], projectRoot?: string): Promise<void> {
    if (this.storageProvider) {
      try {
        await this.storageProvider.saveHistory(
          conversationId,
          history.map(m => ({ sessionId: conversationId, role: m.role, content: m.content }))
        );
        return;
      } catch {}
    }
    const filePath = this.getRawFilePath(conversationId, projectRoot);
    fs.writeFileSync(filePath, JSON.stringify(history, null, 2), 'utf-8');
  }

  static isLogicalUserTurn(msg: ChatMessage): boolean {
    if (msg.role !== 'user') return false;
    const content = msg.content || '';
    if (content.startsWith('[Action ') || content.startsWith('[MEMÓRIA')) {
      return false;
    }
    return true;
  }

  static getLogicalTurnIndexes(history: ChatMessage[]): number[] {
    const indexes: number[] = [];
    for (let i = 0; i < history.length; i++) {
      if (this.isLogicalUserTurn(history[i])) {
        indexes.push(i);
      }
    }
    return indexes;
  }

  static async rewindLogicalTurns(
    conversationId: string,
    count: number = 1,
    projectRoot?: string
  ): Promise<{ success: boolean; removedCount: number; remainingCount: number }> {
    const rawHistory = await this.getRawHistory(conversationId, projectRoot);
    if (rawHistory.length === 0) {
      return { success: false, removedCount: 0, remainingCount: 0 };
    }

    const turnIndexes = this.getLogicalTurnIndexes(rawHistory);
    if (turnIndexes.length === 0) {
      return { success: false, removedCount: 0, remainingCount: rawHistory.length };
    }

    const targetTurnIndex = Math.max(0, turnIndexes.length - count);
    const cutOffIndex = turnIndexes[targetTurnIndex];

    const truncatedRaw = rawHistory.slice(0, cutOffIndex);
    await this.saveRawHistory(conversationId, truncatedRaw, projectRoot);

    const formattedHistory = await this.getHistory(conversationId, projectRoot);
    if (formattedHistory.length > 0) {
      const truncatedFormatted = formattedHistory.slice(0, Math.min(formattedHistory.length, cutOffIndex));
      await this.saveHistory(conversationId, truncatedFormatted, projectRoot);
    }

    return {
      success: true,
      removedCount: rawHistory.length - truncatedRaw.length,
      remainingCount: truncatedRaw.length
    };
  }
}

