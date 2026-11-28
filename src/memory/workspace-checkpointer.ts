import * as fs from 'node:fs';
import * as path from 'node:path';

export interface FileSnapshotEntry {
  filePath: string;
  existedBefore: boolean;
  previousContent: string | null;
  capturedAt: number;
}

export interface TurnCheckpoint {
  turnId: string;
  sessionId: string;
  createdAt: number;
  files: Record<string, FileSnapshotEntry>;
}

export interface RewindFilesResult {
  turnsRewound: number;
  restoredFiles: string[];
  deletedFiles: string[];
}

/**
 * Time-travel workspace checkpointer for shark-sdk.
 * Captures pre-mutation file states per turn so `/rewind [n]` or `agent.rewind()`
 * can deterministically roll back modified, created, and deleted files on disk.
 */
export class WorkspaceCheckpointer {
  private projectRoot: string;
  private storageDir: string;

  constructor(projectRoot: string = process.cwd()) {
    this.projectRoot = path.resolve(projectRoot);
    this.storageDir = path.join(this.projectRoot, '.shark', 'checkpoints');
  }

  private getSessionFile(sessionId: string): string {
    const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
    return path.join(this.storageDir, `${safeId}.json`);
  }

  public loadCheckpoints(sessionId: string): TurnCheckpoint[] {
    const filePath = this.getSessionFile(sessionId);
    if (!fs.existsSync(filePath)) {
      return [];
    }
    try {
      const raw = fs.readFileSync(filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private saveCheckpoints(sessionId: string, checkpoints: TurnCheckpoint[]): void {
    try {
      if (!fs.existsSync(this.storageDir)) {
        fs.mkdirSync(this.storageDir, { recursive: true });
      }
      // Keep last 50 turns per session to bound disk usage
      const bounded = checkpoints.slice(-50);
      fs.writeFileSync(this.getSessionFile(sessionId), JSON.stringify(bounded, null, 2), 'utf-8');
    } catch {}
  }

  public beginTurn(sessionId: string, turnId?: string): string {
    const checkpoints = this.loadCheckpoints(sessionId);
    const id = turnId || `turn_${Date.now()}_${ checkpoints.length + 1 }`;
    checkpoints.push({
      turnId: id,
      sessionId,
      createdAt: Date.now(),
      files: {}
    });
    this.saveCheckpoints(sessionId, checkpoints);
    return id;
  }

  /**
   * Captures the initial state of a file before a tool mutates it within the current turn.
   * Only records the state on the first touch within a given turn so multiple edits in the same
   * turn still roll back to the pre-turn state.
   */
  public captureBeforeMutation(
    sessionId: string,
    targetFilePath: string,
    turnId?: string
  ): void {
    const resolvedPath = path.resolve(this.projectRoot, targetFilePath);
    const checkpoints = this.loadCheckpoints(sessionId);
    let currentTurn = turnId
      ? checkpoints.find(c => c.turnId === turnId)
      : checkpoints[checkpoints.length - 1];

    if (!currentTurn) {
      currentTurn = {
        turnId: turnId || `turn_${Date.now()}_1`,
        sessionId,
        createdAt: Date.now(),
        files: {}
      };
      checkpoints.push(currentTurn);
    }

    if (currentTurn.files[resolvedPath]) {
      // Already captured pre-turn baseline for this file in this turn
      return;
    }

    const existedBefore = fs.existsSync(resolvedPath);
    let previousContent: string | null = null;
    if (existedBefore) {
      try {
        const stat = fs.statSync(resolvedPath);
        if (stat.isFile() && stat.size <= 5 * 1024 * 1024) {
          previousContent = fs.readFileSync(resolvedPath, 'utf-8');
        }
      } catch {}
    }

    currentTurn.files[resolvedPath] = {
      filePath: resolvedPath,
      existedBefore,
      previousContent,
      capturedAt: Date.now()
    };

    this.saveCheckpoints(sessionId, checkpoints);
  }

  /**
   * Rolls back the last `turnsCount` turns on disk in reverse chronological order.
   */
  public rewindTurns(sessionId: string, turnsCount: number = 1): RewindFilesResult {
    const checkpoints = this.loadCheckpoints(sessionId);
    if (checkpoints.length === 0 || turnsCount <= 0) {
      return { turnsRewound: 0, restoredFiles: [], deletedFiles: [] };
    }

    const count = Math.min(turnsCount, checkpoints.length);
    const turnsToRollback = checkpoints.splice(checkpoints.length - count, count).reverse();
    const restoredSet = new Set<string>();
    const deletedSet = new Set<string>();

    for (const turn of turnsToRollback) {
      for (const snap of Object.values(turn.files)) {
        try {
          if (snap.existedBefore && snap.previousContent !== null) {
            const dir = path.dirname(snap.filePath);
            if (!fs.existsSync(dir)) {
              fs.mkdirSync(dir, { recursive: true });
            }
            fs.writeFileSync(snap.filePath, snap.previousContent, 'utf-8');
            restoredSet.add(path.relative(this.projectRoot, snap.filePath) || snap.filePath);
            deletedSet.delete(path.relative(this.projectRoot, snap.filePath) || snap.filePath);
          } else if (!snap.existedBefore) {
            if (fs.existsSync(snap.filePath)) {
              fs.unlinkSync(snap.filePath);
            }
            deletedSet.add(path.relative(this.projectRoot, snap.filePath) || snap.filePath);
            restoredSet.delete(path.relative(this.projectRoot, snap.filePath) || snap.filePath);
          }
        } catch {}
      }
    }

    this.saveCheckpoints(sessionId, checkpoints);

    return {
      turnsRewound: count,
      restoredFiles: Array.from(restoredSet),
      deletedFiles: Array.from(deletedSet)
    };
  }
}

