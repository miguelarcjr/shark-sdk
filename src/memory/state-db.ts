import { createRequire } from 'node:module';
import * as path from 'node:path';
import * as fs from 'node:fs';
import type { StorageProvider, StoredMessage, SessionSearchResult } from './index.js';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

export type SearchResult = SessionSearchResult;

export class StateDB implements StorageProvider {
  private db: any;

  constructor(dbPath?: string) {
    const isTestEnv = !!(process.env.VITEST || process.env.NODE_ENV === 'test');
    const finalPath = dbPath || (isTestEnv ? ':memory:' : path.join(process.cwd(), '.shark', 'state.db'));
    if (finalPath !== ':memory:') {
      const dir = path.dirname(finalPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(finalPath);
    try {
      if (finalPath !== ':memory:') {
        this.db.exec('PRAGMA journal_mode = WAL;');
      }
      this.db.exec('PRAGMA busy_timeout = 10000;');
    } catch {}
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS session_histories (
        session_id TEXT PRIMARY KEY,
        messages_json TEXT NOT NULL,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
        content,
        content='messages',
        content_rowid='id'
      );

      CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', old.id, old.content);
      END;

      CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
        INSERT INTO messages_fts(messages_fts, rowid, content) VALUES('delete', old.id, old.content);
        INSERT INTO messages_fts(rowid, content) VALUES (new.id, new.content);
      END;
    `);
  }

  recordMessage(sessionId: string, role: StoredMessage['role'], content: string): void {
    const stmt = this.db.prepare(
      'INSERT INTO messages (session_id, role, content) VALUES (?, ?, ?)'
    );
    stmt.run(sessionId, role, content);
  }

  getHistory(sessionId: string): StoredMessage[] {
    const stmt = this.db.prepare(
      'SELECT messages_json FROM session_histories WHERE session_id = ?'
    );
    const row = stmt.get(sessionId) as { messages_json?: string } | undefined;
    if (row?.messages_json) {
      try {
        const parsed = JSON.parse(row.messages_json);
        if (Array.isArray(parsed)) {
          return parsed.map((m: any) => ({
            sessionId,
            role: m.role,
            content: m.content,
            timestamp: m.timestamp
          }));
        }
      } catch {}
    }

    const msgStmt = this.db.prepare(
      'SELECT id, session_id as sessionId, role, content, timestamp FROM messages WHERE session_id = ? ORDER BY id ASC'
    );
    return msgStmt.all(sessionId) as StoredMessage[];
  }

  saveHistory(sessionId: string, messages: StoredMessage[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO session_histories (session_id, messages_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(session_id) DO UPDATE SET
        messages_json = excluded.messages_json,
        updated_at = CURRENT_TIMESTAMP
    `);
    stmt.run(sessionId, JSON.stringify(messages));
  }

  search(query: string, options?: { limit?: number; sessionId?: string }): SessionSearchResult[] {
    const limit = options?.limit ?? 5;
    const cleanQuery = query.replace(/['"*]/g, ' ').trim();
    if (!cleanQuery) return [];

    let sql = `
      SELECT m.id, m.session_id as sessionId, m.role, m.content, m.timestamp, rank
      FROM messages_fts f
      JOIN messages m ON m.id = f.rowid
      WHERE messages_fts MATCH ?
    `;
    const params: any[] = [cleanQuery];

    if (options?.sessionId) {
      sql += ' AND m.session_id = ?';
      params.push(options.sessionId);
    }

    sql += ' ORDER BY rank LIMIT ?';
    params.push(limit);

    const stmt = this.db.prepare(sql);
    return stmt.all(...params) as SessionSearchResult[];
  }

  close(): void {
    try {
      this.db.close();
    } catch {}
  }
}

