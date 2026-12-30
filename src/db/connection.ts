import pg from 'pg';
import { config } from '../config/index.js';
import { writeDiagnostic } from '../diagnostics/boot-log.js';

const { Pool } = pg;
let pool: pg.Pool | null = null;

export function getDbPool(): pg.Pool {
  if (!pool) {
    pool = new Pool({
      host: config.db.host,
      port: config.db.port,
      user: config.db.user,
      password: config.db.password,
      database: config.db.database,
      max: 20,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 5000,
    });

    pool.on('error', (err) => {
      writeDiagnostic('error', 'db.pool_error', {
        code: (err as any)?.code,
        message: err?.message || String(err),
      });
    });
  }
  return pool;
}

export async function testDbConnection(): Promise<boolean> {
  try {
    const p = getDbPool();
    const res = await p.query('SELECT current_database(), now();');
    writeDiagnostic('info', 'db.connected', {
      database: res.rows[0].current_database,
      host: config.db.host,
      port: config.db.port,
    });
    return true;
  } catch (error: any) {
    writeDiagnostic('warn', 'db.connection_failed', {
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      code: error?.code,
      message: error?.message || String(error),
    });
    return false;
  }
}
