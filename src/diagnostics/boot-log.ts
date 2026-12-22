import fs from 'node:fs';
import path from 'node:path';

/*
 * Process-level diagnostics that work inside Passenger.
 *
 * Passenger captures stdout/stderr into its own log, which is often not reachable
 * on shared hosting. So every diagnostic line is written twice:
 *   1. to stderr (Passenger log / terminal), and
 *   2. to <app root>/logs/joyn-boot.log (readable from the MilesWeb File Manager).
 *
 * This module must never throw and must never receive secrets. Callers pass only
 * key names, booleans, hosts, ports, database names and error codes/messages.
 */

/** dist/diagnostics -> app root, and src/diagnostics -> project root under ts-node. */
export const APP_ROOT = path.resolve(__dirname, '..', '..');
export const LOG_DIR = path.join(APP_ROOT, 'logs');
export const BOOT_LOG_PATH = path.join(LOG_DIR, 'joyn-boot.log');

const MAX_LOG_BYTES = 1024 * 1024; // rotate at 1 MB, keep one previous file

let lastWriteError: string | null = null;

/** Last error hit while writing the log file (null if the last write succeeded). */
export function getLogWriteError(): string | null {
  return lastWriteError;
}

function rotateIfLarge(): void {
  try {
    const st = fs.statSync(BOOT_LOG_PATH);
    if (st.size > MAX_LOG_BYTES) {
      fs.renameSync(BOOT_LOG_PATH, BOOT_LOG_PATH + '.1');
    }
  } catch {
    // file does not exist yet
  }
}

export function writeDiagnostic(
  level: 'info' | 'warn' | 'error',
  event: string,
  data: Record<string, unknown> = {}
): void {
  let line: string;
  try {
    line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, level, event, ...data });
  } catch {
    line = JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, level, event, note: 'unserialisable data' });
  }

  try {
    if (level === 'info') console.log('[JOYN] ' + line);
    else console.error('[JOYN] ' + line);
  } catch {
    // stdout/stderr closed: ignore, the file below is the fallback
  }

  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    rotateIfLarge();
    fs.appendFileSync(BOOT_LOG_PATH, line + '\n', { mode: 0o640 });
    lastWriteError = null;
  } catch (e: any) {
    // Do not hide this: it is reported by the health endpoint.
    lastWriteError = `${e?.code || 'ERR'}: ${e?.message || String(e)}`;
  }
}
