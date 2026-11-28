import * as fs from 'node:fs';
import * as path from 'node:path';

export interface SdkLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
  debug(message: string, meta?: Record<string, unknown>): void;
}

export const noopLogger: SdkLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {}
};

export const consoleLogger: SdkLogger = {
  info: (msg, meta) => console.info(`[shark-sdk] ${msg}`, meta ?? ''),
  warn: (msg, meta) => console.warn(`[shark-sdk] ${msg}`, meta ?? ''),
  error: (msg, meta) => console.error(`[shark-sdk] ${msg}`, meta ?? ''),
  debug: (msg, meta) => console.debug(`[shark-sdk] ${msg}`, meta ?? '')
};

/**
 * Creates a file-backed SdkLogger (compatible with legacy shark-debug.log format).
 * By default writes to `.shark/shark-debug.log` inside the given directory or exact file path.
 */
export function createFileLogger(logFilePath?: string): SdkLogger {
  const resolvedPath = logFilePath
    ? path.resolve(logFilePath)
    : path.resolve(process.cwd(), '.shark', 'shark-debug.log');

  const writeEntry = (level: string, message: string, meta?: Record<string, unknown>) => {
    try {
      const dir = path.dirname(resolvedPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const timestamp = new Date().toISOString();
      let entry = `[${timestamp}] [${level}] ${message}\n`;
      if (meta !== undefined && Object.keys(meta).length > 0) {
        entry += JSON.stringify(meta, null, 2) + '\n';
      }
      entry += '-'.repeat(40) + '\n';
      fs.appendFileSync(resolvedPath, entry, 'utf-8');
    } catch {
      // Never break execution on logging I/O error
    }
  };

  return {
    info: (msg, meta) => writeEntry('INFO', msg, meta),
    warn: (msg, meta) => writeEntry('WARN', msg, meta),
    error: (msg, meta) => writeEntry('ERROR', msg, meta),
    debug: (msg, meta) => writeEntry('DEBUG', msg, meta)
  };
}
