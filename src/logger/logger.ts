import { AsyncLocalStorage } from 'node:async_hooks';
import os from 'node:os';
import pino from 'pino';
import { APP_LOG_PATH, BOOT_LOG_PATH, ERROR_LOG_PATH, fileSink } from './sinks.js';
import { PINO_REDACT_PATHS, redactObject } from './redact.js';
import { errSerializer, reqSerializer } from './serializers.js';

/*
 * Single logger for the whole API. Every line is one JSON object with the same keys:
 *   time (ISO), level (number), levelName, msg, service, env, version, pid, hostname,
 *   plus per-call fields and reqId when the line was written during a request.
 *
 * Sinks:
 *   stdout            all lines
 *   logs/app.log      all lines
 *   logs/error.log    level >= error
 *   logs/joyn-boot.log diagnostic events (writeDiagnostic), for the admin "boot" view
 *
 * This module reads only process.env, so config/index.ts can import it without a cycle.
 */

const nodeEnv = process.env.NODE_ENV || 'development';
const logLevel = process.env.LOG_LEVEL || (nodeEnv === 'production' ? 'info' : 'debug');

const streams: pino.StreamEntry[] = [
  { level: 'trace', stream: process.stdout },
  { level: 'trace', stream: fileSink(APP_LOG_PATH) },
  { level: 'error', stream: fileSink(ERROR_LOG_PATH) },
  { level: 'trace', stream: fileSink(BOOT_LOG_PATH, (line) => line.includes('"diag":true')) },
];

export const rootLogger = pino(
  {
    level: logLevel,
    // Passing base replaces Pino's default (pid, hostname), so both are set explicitly.
    base: {
      service: 'joyn-api',
      env: nodeEnv,
      version: process.env.APP_VERSION || process.env.npm_package_version || 'unknown',
      pid: process.pid,
      hostname: os.hostname(),
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    messageKey: 'msg',
    formatters: {
      level(label, number) {
        return { level: number, levelName: label };
      },
      log(obj) {
        return redactObject(obj) as Record<string, unknown>;
      },
    },
    redact: { paths: PINO_REDACT_PATHS, censor: '[REDACTED]' },
    serializers: {
      err: errSerializer,
      error: errSerializer,
      req: reqSerializer,
    },
  },
  pino.multistream(streams)
);

/**
 * Per-request logger. Fastify's req.log (a child with reqId) is stored here by an
 * onRequest hook, so any code running inside that request logs with its reqId.
 */
export const requestContext = new AsyncLocalStorage<{ log: pino.Logger }>();

function current(): pino.Logger {
  return requestContext.getStore()?.log ?? rootLogger;
}

type Msg = string | undefined;

/**
 * Use everywhere in src/ instead of console.*.
 *   log.error({ err }, 'auth.verify_otp.failed')
 *   log.info({ phone: masked }, 'sms.sent')
 */
export const log = {
  trace: (obj: object | string, msg?: Msg) => (msg === undefined ? current().trace(obj) : current().trace(obj, msg)),
  debug: (obj: object | string, msg?: Msg) => (msg === undefined ? current().debug(obj) : current().debug(obj, msg)),
  info: (obj: object | string, msg?: Msg) => (msg === undefined ? current().info(obj) : current().info(obj, msg)),
  warn: (obj: object | string, msg?: Msg) => (msg === undefined ? current().warn(obj) : current().warn(obj, msg)),
  error: (obj: object | string, msg?: Msg) => (msg === undefined ? current().error(obj) : current().error(obj, msg)),
  fatal: (obj: object | string, msg?: Msg) => (msg === undefined ? current().fatal(obj) : current().fatal(obj, msg)),
};
