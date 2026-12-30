import fs from 'node:fs';
import path from 'node:path';
import { Writable } from 'node:stream';

/*
 * File sinks for the logger. Writes are synchronous appends (unchanged from the
 * previous diagnostics module) with in-process daily + size rotation and a
 * 14-day retention sweep. Async writes are a later step.
 *
 * dist/logger -> app root, and src/logger -> project root under ts-node.
 */
export const APP_ROOT = path.resolve(__dirname, '..', '..');
export const LOG_DIR = path.join(APP_ROOT, 'logs');
export const APP_LOG_PATH = path.join(LOG_DIR, 'app.log');
export const ERROR_LOG_PATH = path.join(LOG_DIR, 'error.log');
export const BOOT_LOG_PATH = path.join(LOG_DIR, 'joyn-boot.log');

export const MAX_LOG_BYTES = 10 * 1024 * 1024;
export const RETENTION_DAYS = 14;

export const ROTATED_NAME_RE = /^(joyn-boot\.log|app\.log|error\.log)\.(\d{4}-\d{2}-\d{2})(?:\.(\d+))?$/;

let lastWriteError: string | null = null;
let lastCleanupDay: string | null = null;

export function getLogWriteError(): string | null {
  return lastWriteError;
}

function formatUtcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function nextArchivePath(filePath: string, day: string): string {
  const base = `${filePath}.${day}`;
  if (!fs.existsSync(base)) return base;
  let i = 1;
  while (fs.existsSync(`${base}.${i}`)) i += 1;
  return `${base}.${i}`;
}

function cleanupOldArchives(today: string): void {
  if (lastCleanupDay === today) return;
  lastCleanupDay = today;
  try {
    const cutoffMs = Date.now() - RETENTION_DAYS * 24 * 60 * 60 * 1000;
    for (const name of fs.readdirSync(LOG_DIR)) {
      if (!ROTATED_NAME_RE.test(name)) continue;
      const fullPath = path.join(LOG_DIR, name);
      try {
        if (fs.statSync(fullPath).mtimeMs < cutoffMs) fs.unlinkSync(fullPath);
      } catch {
        // ignore single-file cleanup errors
      }
    }
  } catch {
    // ignore cleanup errors
  }
}

function rotateIfNeeded(filePath: string): void {
  const today = formatUtcDay(new Date());
  try {
    const st = fs.statSync(filePath);
    const fileDay = formatUtcDay(st.mtime);
    if (fileDay < today || st.size >= MAX_LOG_BYTES) {
      fs.renameSync(filePath, nextArchivePath(filePath, fileDay));
      lastCleanupDay = null;
    }
  } catch {
    // file does not exist yet
  }
  cleanupOldArchives(today);
}

/** Append one line to a file. Never throws; the last failure is kept for /health. */
export function appendLine(filePath: string, line: string): void {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    rotateIfNeeded(filePath);
    fs.appendFileSync(filePath, line.endsWith('\n') ? line : line + '\n', { mode: 0o640 });
    lastWriteError = null;
  } catch (e: any) {
    lastWriteError = `${e?.code || 'ERR'}: ${e?.message || String(e)}`;
  }
}

/** Writable stream that appends each log line to a file. Pino passes one line per write. */
export function fileSink(filePath: string, filter?: (line: string) => boolean): Writable {
  return new Writable({
    write(chunk: Buffer | string, _enc, callback) {
      const text = chunk.toString('utf8');
      for (const line of text.split('\n')) {
        if (line.trim().length === 0) continue;
        if (filter && !filter(line)) continue;
        appendLine(filePath, line);
      }
      callback();
    },
  });
}
