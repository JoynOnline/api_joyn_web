import './index.js'; // initialize the existing dotenv configuration; no changes to customer auth

const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
const passwordHash = process.env.ADMIN_PASSWORD_HASH || '';
const totpSecret = (process.env.ADMIN_TOTP_SECRET || '').replace(/\s/g, '').toUpperCase();
const jwtSecret = process.env.ADMIN_JWT_SECRET || '';

export const adminConfig = {
  email,
  name: (process.env.ADMIN_NAME || 'Admin').trim() || 'Admin',
  passwordHash,
  totpSecret,
  jwtSecret,
  sessionExpiresIn: '1h',
  ready: !!email && /^scrypt:[a-f0-9]{32}:[a-f0-9]{64}$/i.test(passwordHash)
    && /^[A-Z2-7]{32}$/.test(totpSecret)
    && jwtSecret.length >= 64
    && jwtSecret !== process.env.JWT_SECRET,
};
