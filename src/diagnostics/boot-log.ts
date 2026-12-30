import fs from 'node:fs';
import path from 'node:path';
import { log } from '../logger/logger.js';
import {
  APP_LOG_PATH,
  BOOT_LOG_PATH,
  ERROR_LOG_PATH,
  LOG_DIR,
  MAX_LOG_BYTES,
  RETENTION_DAYS,
  ROTATED_NAME_RE,
  getLogWriteError,
} from '../logger/sinks.js';

/*
 * Diagnostic events (boot, DB, SMS, config, crashes) and the admin log reader.
 *
 * Writing goes through the shared Pino logger (src/logger/logger.ts), so these lines
 * use the same JSON schema as HTTP and app logs. Each event is tagged diag:true, which
 * routes it to logs/joyn-boot.log as well as app.log and stdout.
 */

export { getLogWriteError };

export type LogType = 'boot' | 'app' | 'error';

const LOG_FILES: Record<LogType, string> = {
  boot: BOOT_LOG_PATH,
  app: APP_LOG_PATH,
  error: ERROR_LOG_PATH,
};

export { LOG_DIR, MAX_LOG_BYTES, RETENTION_DAYS };

export function writeDiagnostic(
  level: 'info' | 'warn' | 'error',
  event: string,
  data: Record<string, unknown> = {}
): void {
  // The shared logger redacts secrets in every field, so no extra handling is needed here.
  log[level]({ ...data, event, diag: true }, event);
}

function numericLevelToName(level: unknown): string {
  if (typeof level === 'string') return level.toLowerCase();
  if (typeof level !== 'number') return 'info';
  if (level >= 60) return 'fatal';
  if (level >= 50) return 'error';
  if (level >= 40) return 'warn';
  if (level >= 30) return 'info';
  if (level >= 20) return 'debug';
  return 'trace';
}

export function listLogFiles() {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const active: Array<{ type: LogType; file: string; sizeBytes: number; updatedAt: string | null }> = [];
  const archives: Array<{ file: string; sizeBytes: number; updatedAt: string }> = [];

  for (const [type, filePath] of Object.entries(LOG_FILES) as Array<[LogType, string]>) {
    const file = path.basename(filePath);
    try {
      const st = fs.statSync(filePath);
      active.push({ type, file, sizeBytes: st.size, updatedAt: st.mtime.toISOString() });
    } catch {
      active.push({ type, file, sizeBytes: 0, updatedAt: null });
    }
  }

  try {
    for (const name of fs.readdirSync(LOG_DIR)) {
      if (!ROTATED_NAME_RE.test(name)) continue;
      const st = fs.statSync(path.join(LOG_DIR, name));
      archives.push({ file: name, sizeBytes: st.size, updatedAt: st.mtime.toISOString() });
    }
    archives.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  } catch {
    // ignore
  }

  return {
    logWriteError: getLogWriteError(),
    maxFileBytes: MAX_LOG_BYTES,
    retentionDays: RETENTION_DAYS,
    active,
    archives,
  };
}

export function readRecentLogs(
  type: LogType,
  options: { lines?: number; level?: string; q?: string } = {}
) {
  const filePath = LOG_FILES[type];
  const maxLines = Math.min(Math.max(Number(options.lines) || 100, 1), 500);
  const levelFilter = options.level?.trim().toLowerCase() || '';
  const searchFilter = options.q?.trim().toLowerCase() || '';

  let st: fs.Stats;
  try {
    st = fs.statSync(filePath);
  } catch {
    return { type, file: path.basename(filePath), sizeBytes: 0, updatedAt: null, count: 0, entries: [] };
  }

  // Read at most the last 1 MB so large files stay fast and low-memory
  const readBytes = Math.min(st.size, 1024 * 1024);
  const start = st.size - readBytes;
  const buf = Buffer.alloc(readBytes);
  const fd = fs.openSync(filePath, 'r');
  try {
    fs.readSync(fd, buf, 0, readBytes, start);
  } finally {
    fs.closeSync(fd);
  }

  let rawLines = buf.toString('utf8').split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (start > 0 && rawLines.length > 0) rawLines = rawLines.slice(1); // drop partial leading line

  const parsedEntries: Array<Record<string, unknown>> = [];
  for (let i = rawLines.length - 1; i >= 0 && parsedEntries.length < maxLines; i -= 1) {
    const line = rawLines[i];
    if (searchFilter && !line.toLowerCase().includes(searchFilter)) continue;

    let entry: Record<string, unknown>;
    try {
      const obj = JSON.parse(line);
      entry = typeof obj === 'object' && obj !== null ? { ...obj } : { msg: String(obj) };
      // Lines written before the Pino migration used ts (ISO) instead of time
      if (entry.time === undefined && entry.ts !== undefined) entry.time = entry.ts;
      if (entry.msg === undefined && typeof entry.event === 'string') entry.msg = entry.event;
      const levelName = numericLevelToName(entry.level);
      if (levelFilter && levelName !== levelFilter) continue;
      entry.levelName = levelName;
    } catch {
      if (levelFilter && levelFilter !== 'info') continue;
      entry = { raw: line, levelName: 'info' };
    }

    parsedEntries.push(entry);
  }

  parsedEntries.reverse(); // chronological order

  return {
    type,
    file: path.basename(filePath),
    sizeBytes: st.size,
    updatedAt: st.mtime.toISOString(),
    count: parsedEntries.length,
    entries: parsedEntries,
  };
}
