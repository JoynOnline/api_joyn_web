import { dirname, resolve } from 'path';
import dotenv from 'dotenv';

const configDir = dirname(__filename);
dotenv.config({ path: resolve(configDir, '../../.env') });

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export const config = {
  port: parseInt(process.env.PORT || '3001', 10),
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',
  jwtSecret: process.env.JWT_SECRET || 'joyn_default_jwt_secret',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '15d',
  refreshTokenSecret: process.env.REFRESH_TOKEN_SECRET || 'joyn_default_refresh_secret',
  twoFactorApiKey: process.env.TWO_FACTOR_API_KEY || '1eed4550-986f-11f1-9cb1-0200cd936042',
  fast2sms: {
    apiKey: process.env.FAST2SMS_API_KEY || 'unI5ruwCDO9gEegPZNj1AX0Vh1EJchzXtpSrDNbolIt9vjW1ASfzUR0dNslY4GNaSBkq6KFX5MkNZLK9',
    phoneNumberId: process.env.FAST2SMS_PHONE_NUMBER_ID || '1408305535691553',
    teamMessageId: process.env.FAST2SMS_TEAM_MESSAGE_ID || '50888',
  },
  redis: {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    password: process.env.REDIS_PASSWORD || undefined,
    db: parseInt(process.env.REDIS_DB || '0', 10),
  },
  uploadDir: process.env.UPLOAD_DIR
    ? resolve(process.cwd(), process.env.UPLOAD_DIR)
    : resolve(configDir, '../../uploads'),
  db: {
    host: requireEnv('DB_HOST'),
    port: parseInt(process.env.DB_PORT || '5432', 10),
    user: requireEnv('DB_USER'),
    password: requireEnv('DB_PASSWORD'),
    database: requireEnv('DB_NAME'),
  }
};
