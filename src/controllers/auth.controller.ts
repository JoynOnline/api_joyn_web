import { FastifyRequest, FastifyReply } from 'fastify';
import { send2FactorOtp, verify2FactorOtp } from '../services/sms.service.js';
import { deleteCache } from '../redis/client.js';
import { getDbPool } from '../db/connection.js';
import { ensureTeamPresenceSchema } from './team.controller.js';
import axios from 'axios';
import { log } from '../logger/logger.js';

/* ------------------------------------------------------------------
 * Google sign-in verification (website + Android app)
 * The email is ALWAYS taken from a token verified with Google, never
 * from the request body. Accepted request shapes:
 *   Website:  { code, redirectUri: "postmessage" }
 *   App:      { idToken, email?, displayName?, photoUrl? }
 *   App alt:  { serverAuthCode }  or  { accessToken }
 * .env: GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET (web client)
 *       GOOGLE_CLIENT_IDS=extra,allowed,client,ids   (optional, e.g. Android client)
 *       GOOGLE_ALLOW_UNVERIFIED_EMAIL=true            (TEMPORARY + INSECURE, old app builds only)
 * ------------------------------------------------------------------ */
class HttpError extends Error {
  status: number;
  detail?: string;
  constructor(status: number, message: string, detail?: string) {
    super(message);
    this.status = status;
    this.detail = detail;
  }
}

const GOOGLE_WEB_CLIENT_ID_DEFAULT = '1031382782366-mg6d7m4nj9uk751i3o33clfcee4mnrr2.apps.googleusercontent.com';

function gEnv(): Record<string, string | undefined> {
  return ((globalThis as any).process?.env || {}) as Record<string, string | undefined>;
}

function googleWebClientId(): string {
  return (gEnv().GOOGLE_CLIENT_ID || GOOGLE_WEB_CLIENT_ID_DEFAULT).trim();
}

function allowedGoogleClientIds(): string[] {
  const e = gEnv();
  const ids = [googleWebClientId(), GOOGLE_WEB_CLIENT_ID_DEFAULT, ...(e.GOOGLE_CLIENT_IDS || '').split(',')];
  return Array.from(new Set(ids.map((x) => (x || '').trim()).filter(Boolean)));
}

function pickString(body: any, keys: string[]): string {
  for (const k of keys) {
    const v = body?.[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

type GoogleIdentity = { email: string; name: string; picture: string; sub: string };

function isTrue(v: any): boolean {
  return v === true || v === 'true';
}

async function verifyGoogleIdToken(idToken: string): Promise<GoogleIdentity> {
  let info: any;
  try {
    const res = await axios.get('https://oauth2.googleapis.com/tokeninfo', {
      params: { id_token: idToken },
      timeout: 10000
    });
    info = res.data;
  } catch (err: any) {
    if (err?.response) throw new HttpError(401, 'Google sign-in expired or is invalid. Please try again.', 'id_token rejected by Google');
    throw new HttpError(502, 'Could not reach Google. Please try again.');
  }

  const allowed = allowedGoogleClientIds();
  if (!allowed.includes(info.aud)) {
    log.warn({ aud: info.aud, hint: 'add to GOOGLE_CLIENT_IDS if it is our app' }, 'google_auth.id_token_audience_rejected');
    throw new HttpError(401, 'Google sign-in is not set up for this app.', `aud ${info.aud} not allowed`);
  }
  if (info.iss !== 'accounts.google.com' && info.iss !== 'https://accounts.google.com') {
    throw new HttpError(401, 'Google sign-in is invalid.', 'bad iss');
  }
  if (!info.exp || Number(info.exp) * 1000 < Date.now()) {
    throw new HttpError(401, 'Google sign-in expired. Please try again.', 'expired');
  }
  if (!info.email) throw new HttpError(403, 'Your Google account did not share an email address.');
  if (!isTrue(info.email_verified)) throw new HttpError(403, 'Your Google email address is not verified.');

  return { email: String(info.email), name: info.name || '', picture: info.picture || '', sub: info.sub || '' };
}

async function verifyGoogleAccessToken(accessToken: string): Promise<GoogleIdentity> {
  let info: any;
  try {
    const res = await axios.get('https://oauth2.googleapis.com/tokeninfo', {
      params: { access_token: accessToken },
      timeout: 10000
    });
    info = res.data;
  } catch (err: any) {
    if (err?.response) throw new HttpError(401, 'Google sign-in expired or is invalid. Please try again.', 'access_token rejected by Google');
    throw new HttpError(502, 'Could not reach Google. Please try again.');
  }

  const allowed = allowedGoogleClientIds();
  if (!allowed.includes(info.aud) && !allowed.includes(info.azp)) {
    log.warn({ aud: info.aud, azp: info.azp, hint: 'add to GOOGLE_CLIENT_IDS if it is our app' }, 'google_auth.access_token_client_rejected');
    throw new HttpError(401, 'Google sign-in is not set up for this app.', `client ${info.azp || info.aud} not allowed`);
  }
  if (!info.email) throw new HttpError(403, 'Your Google account did not share an email address.');
  if (!isTrue(info.email_verified)) throw new HttpError(403, 'Your Google email address is not verified.');

  return { email: String(info.email), name: '', picture: '', sub: info.sub || '' };
}

async function exchangeGoogleCode(code: string, redirectUri: string): Promise<GoogleIdentity> {
  const secret = (gEnv().GOOGLE_CLIENT_SECRET || '').trim();
  if (!secret) throw new HttpError(500, 'Google sign-in is not configured on the server.', 'GOOGLE_CLIENT_SECRET missing');

  let data: any;
  try {
    const form = new URLSearchParams({
      code,
      client_id: googleWebClientId(),
      client_secret: secret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code'
    });
    const res = await axios.post('https://oauth2.googleapis.com/token', form.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 10000
    });
    data = res.data;
  } catch (err: any) {
    if (err?.response) {
      const gErr = err.response.data?.error || 'invalid_grant';
      log.warn({ err: gErr, providerError: err.response.data?.error_description || '' }, 'google_auth.code_exchange_failed');
      throw new HttpError(401, 'Google sign-in code is invalid or already used. Please try again.', `code exchange: ${gErr}`);
    }
    throw new HttpError(502, 'Could not reach Google. Please try again.');
  }

  if (data?.id_token) return verifyGoogleIdToken(data.id_token);
  if (data?.access_token) return verifyGoogleAccessToken(data.access_token);
  throw new HttpError(401, 'Google did not return an identity.', 'no id_token in exchange');
}

/** Works out who the user is from whatever the website / app sent. */
async function resolveGoogleIdentity(body: any): Promise<GoogleIdentity> {
  const idToken = pickString(body, ['idToken', 'id_token', 'googleIdToken', 'credential']);
  const code = pickString(body, ['code', 'serverAuthCode', 'server_auth_code', 'authCode', 'authorizationCode']);
  const accessToken = pickString(body, ['googleAccessToken', 'access_token', 'accessToken']);
  // Website popup uses "postmessage"; Android serverAuthCode uses an empty redirect_uri.
  const redirectUri = typeof body?.redirectUri === 'string' ? body.redirectUri : (pickString(body, ['code']) ? 'postmessage' : '');

  const attempts: Array<() => Promise<GoogleIdentity>> = [];
  if (idToken) attempts.push(() => verifyGoogleIdToken(idToken));
  if (code) attempts.push(() => exchangeGoogleCode(code, redirectUri));
  if (accessToken) attempts.push(() => verifyGoogleAccessToken(accessToken));

  let firstError: any = null;
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (err) {
      if (!firstError) firstError = err;
    }
  }
  if (firstError) throw firstError;

  // Nothing verifiable was sent.
  const email = pickString(body, ['email']);
  if (email && gEnv().GOOGLE_ALLOW_UNVERIFIED_EMAIL === 'true') {
    log.warn({ setting: 'GOOGLE_ALLOW_UNVERIFIED_EMAIL' }, 'google_auth.insecure_unverified_email_accepted');
    return { email, name: '', picture: '', sub: '' };
  }
  throw new HttpError(
    400,
    'Google sign-in token is missing. Please update the app and try again.',
    'send idToken (app) or code (web); email alone is not accepted'
  );
}

async function recordTeamMemberLogin(pool: any, userId: string, cleanPhone: string, cleanEmail: string) {
  try {
    await ensureTeamPresenceSchema(pool);
    const conditions: string[] = ['user_id = $1'];
    const params: any[] = [userId];
    if (cleanPhone && cleanPhone.length >= 10) {
      params.push(cleanPhone, `+91${cleanPhone}`);
      conditions.push(`phone = $${params.length - 1} OR phone = $${params.length} OR RIGHT(phone, 10) = $${params.length - 1}`);
    }
    if (cleanEmail) {
      params.push(cleanEmail);
      conditions.push(`LOWER(email) = $${params.length}`);
    }

    const updated = await pool.query(
      `UPDATE team_members
       SET is_online = 1, last_login_at = CURRENT_TIMESTAMP
       WHERE (${conditions.join(' OR ')}) AND COALESCE(invite_status, 'accepted') = 'accepted' AND is_active = 1
       RETURNING id, business_id`,
      params
    );
    for (const row of updated.rows) {
      await pool.query(
        `INSERT INTO team_member_sessions (business_id, team_member_id, user_id, event_type, device_info)
         VALUES ($1, $2, $3, 'LOGIN', 'Mobile App Login')`,
        [row.business_id, row.id, userId]
      );
    }
  } catch (err) {
    log.error({ err: err }, 'recordTeamMemberLogin error');
  }
}

export async function sendOtpHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { phoneNumber } = req.body as { phoneNumber?: string };
    if (!phoneNumber) {
      return reply.status(400).send({ success: false, message: 'Phone number is required.' });
    }

    const result = await send2FactorOtp(phoneNumber);
    return reply.send(result);
  } catch (error: any) {
    return reply.status(400).send({ success: false, message: error?.message || 'Failed to send OTP.' });
  }
}

export async function verifyOtpHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const { phoneNumber, otp } = req.body as { phoneNumber?: string; otp?: string };
    if (!phoneNumber || !otp) {
      return reply.status(400).send({ success: false, message: 'Phone number and OTP are required.' });
    }

    const isValid = await verify2FactorOtp(phoneNumber, otp);
    if (!isValid) {
      return reply.status(401).send({ success: false, message: 'Invalid or expired OTP.' });
    }

    const cleanPhone = phoneNumber.replace(/\D/g, '').slice(-10);
    const pool = getDbPool();

    // 1. Fetch or Insert User in PostgreSQL
    let userResult = await pool.query('SELECT * FROM users WHERE phone_number = $1', [cleanPhone]);
    let user;
    let isNewUser = false;

    if (userResult.rows.length === 0) {
      const newUserRes = await pool.query(
        `INSERT INTO users (phone_number, full_name) VALUES ($1, $2) RETURNING *`,
        [cleanPhone, 'User ' + cleanPhone.slice(-4)]
      );
      user = newUserRes.rows[0];
      isNewUser = true;
    } else {
      user = userResult.rows[0];
    }

    // 2. Delete used OTP
    await deleteCache(`otp:${cleanPhone}`);

    // 3. Auto-link team_members with this user_id if invited previously & record online login
    await ensureTeamPresenceSchema(pool);
    await pool.query(
      `UPDATE team_members
       SET user_id = $1
       WHERE (phone = $2 OR phone = $3 OR RIGHT(phone, 10) = $2) AND user_id IS NULL`,
      [user.id, cleanPhone, `+91${cleanPhone}`]
    );
    await recordTeamMemberLogin(pool, user.id, cleanPhone, '');

    // 4. Issue Asymmetric RSA / JWT Token
    const tokenPayload = { userId: user.id, phone: user.phone_number };
    const accessToken = (req.server as any).jwt.sign(tokenPayload, { expiresIn: '15d' });

    // 5. Fetch Owned Businesses
    let ownedRes = await pool.query(
      `SELECT b.*, 'Owner' as user_role, true as is_owner
       FROM business_profile b 
       WHERE b.owner_id = $1 
       ORDER BY b.created_at DESC`,
      [user.id]
    );

    // Ensure Google Play Review test account always has a pre-created business
    if (cleanPhone === '8287438369' && ownedRes.rows.length === 0) {
      const insertedBiz = await pool.query(
        `INSERT INTO business_profile (
          owner_id, business_name, owner_name, gst_number, business_type,
          business_category, phone1, email, address, state
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *`,
        [
          user.id,
          'Google Play Review',
          'Play Review Team',
          '',
          'Retail Business',
          'General Merchant',
          '8287438369',
          'review@joynonline.in',
          'New Delhi, India',
          'Delhi'
        ]
      );
      if (insertedBiz.rows.length > 0) {
        const createdBiz = insertedBiz.rows[0];
        await pool.query(
          `INSERT INTO roles (business_id, name, access_sales, access_purchase, access_inventory, access_reports, access_admin, access_party_details)
           VALUES ($1, $2, 1, 1, 1, 1, 1, 1)`,
          [createdBiz.id, 'Admin']
        );
        ownedRes = await pool.query(
          `SELECT b.*, 'Owner' as user_role, true as is_owner
           FROM business_profile b 
           WHERE b.owner_id = $1 
           ORDER BY b.created_at DESC`,
          [user.id]
        );
      }
    }

    // 6. Fetch Active & Pending Member Businesses (exclude rejected)
    const memberRes = await pool.query(
      `SELECT b.*, tm.id as team_member_id, COALESCE(tm.invite_status, 'accepted') as invite_status,
              tm.name as member_name, COALESCE(r.name, 'Staff') as user_role, false as is_owner,
              COALESCE(r.access_sales, 1) as access_sales,
              COALESCE(r.access_purchase, 1) as access_purchase,
              COALESCE(r.access_inventory, 1) as access_inventory,
              COALESCE(r.access_reports, 0) as access_reports,
              COALESCE(r.access_admin, 0) as access_admin,
              COALESCE(r.access_party_details, 1) as access_party_details
       FROM team_members tm
       JOIN business_profile b ON tm.business_id = b.id
       LEFT JOIN roles r ON tm.role_id = r.id
       WHERE (tm.user_id = $1 OR tm.phone = $2 OR tm.phone = $3 OR RIGHT(tm.phone, 10) = $2)
         AND tm.is_active = 1
         AND COALESCE(tm.invite_status, 'pending') <> 'rejected'
       ORDER BY tm.created_at DESC`,
      [user.id, cleanPhone, `+91${cleanPhone}`]
    );

    const ownedIds = new Set(ownedRes.rows.map((r: any) => r.id));
    const allRows = [
      ...ownedRes.rows,
      ...memberRes.rows.filter((r: any) => !ownedIds.has(r.id))
    ];

    return reply.send({
      success: true,
      message: 'Authentication successful',
      accessToken,
      is_new_user: isNewUser,
      isNewUser,
      user: {
        id: user.id,
        phoneNumber: user.phone_number,
        fullName: user.full_name,
        email: user.email,
        createdAt: user.created_at
      },
      hasCreatedBusiness: allRows.length > 0,
      businesses: allRows.map((b: any) => ({
        id: b.id,
        businessName: b.business_name,
        ownerName: b.owner_name,
        gstNumber: b.gst_number,
        businessType: b.business_type,
        businessCategory: b.business_category,
        phone1: b.phone1,
        email: b.email,
        address: b.address,
        state: b.state,
        userRole: b.user_role || (b.is_owner ? 'Owner' : 'Staff'),
        isOwner: b.is_owner === true,
        teamMemberId: b.is_owner ? null : (b.team_member_id || null),
        inviteStatus: b.is_owner ? 'accepted' : (b.invite_status || 'pending'),
        permissions: b.is_owner ? {
          accessSales: true,
          accessPurchase: true,
          accessInventory: true,
          accessReports: true,
          accessAdmin: true,
          accessPartyDetails: true
        } : {
          accessSales: b.access_sales === 1 || b.access_sales === true,
          accessPurchase: b.access_purchase === 1 || b.access_purchase === true,
          accessInventory: b.access_inventory === 1 || b.access_inventory === true,
          accessReports: b.access_reports === 1 || b.access_reports === true,
          accessAdmin: b.access_admin === 1 || b.access_admin === true,
          accessPartyDetails: b.access_party_details === 1 || b.access_party_details === true
        }
      }))
    });
  } catch (error: any) {
    log.error({ err: error }, 'Verify OTP Error');
    return reply.status(500).send({ success: false, message: error?.message || 'Verification failed.' });
  }
}

export async function googleAuthHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    const body = (req.body || {}) as any;
    const displayName: string = typeof body.displayName === 'string' ? body.displayName : '';

    // Identity comes ONLY from Google (verified token / code), never from body.email.
    let identity: GoogleIdentity;
    try {
      identity = await resolveGoogleIdentity(body);
    } catch (err: any) {
      if (err instanceof HttpError) {
        log.warn({ status: err.status, reason: err.message, detail: err.detail || '', bodyKeys: Object.keys(body) }, 'google_auth.rejected');
        return reply.status(err.status).send({ success: false, message: err.message, detail: err.detail });
      }
      throw err;
    }

    const pool = getDbPool();
    const cleanEmail = identity.email.trim().toLowerCase();
    const fullName = identity.name || displayName || 'Google User';

    // 1. Fetch or Insert User in PostgreSQL
    let userResult = await pool.query('SELECT * FROM users WHERE LOWER(email) = $1 ORDER BY created_at ASC LIMIT 1', [cleanEmail]);
    let user;
    let isNewUser = false;

    if (userResult.rows.length === 0) {
      try {
        await pool.query("UPDATE users SET phone_number = NULL WHERE phone_number = ''");
      } catch (_) {}

      const newUserRes = await pool.query(
        `INSERT INTO users (email, full_name, phone_number) VALUES ($1, $2, $3) RETURNING *`,
        [cleanEmail, fullName, null]
      );
      user = newUserRes.rows[0];
      isNewUser = true;
    } else {
      user = userResult.rows[0];
    }

    // 2. Issue JWT Token
    const tokenPayload = { userId: user.id, email: user.email, phone: user.phone_number || '' };
    const accessToken = (req.server as any).jwt.sign(tokenPayload, { expiresIn: '15d' });

    // Auto-link team_members with this user_id if invited previously & record online login
    await ensureTeamPresenceSchema(pool);
    await pool.query(
      `UPDATE team_members
       SET user_id = $1
       WHERE LOWER(email) = $2 AND user_id IS NULL`,
      [user.id, cleanEmail]
    );
    await recordTeamMemberLogin(pool, user.id, '', cleanEmail);

    // 3. Fetch Owned Businesses
    const ownedRes = await pool.query(
      `SELECT b.*, 'Owner' as user_role, true as is_owner
       FROM business_profile b 
       WHERE b.owner_id = $1 
       ORDER BY b.created_at DESC`,
      [user.id]
    );

    // 4. Fetch Active & Pending Member Businesses (exclude rejected)
    const memberRes = await pool.query(
      `SELECT b.*, tm.id as team_member_id, COALESCE(tm.invite_status, 'accepted') as invite_status,
              tm.name as member_name, COALESCE(r.name, 'Staff') as user_role, false as is_owner,
              COALESCE(r.access_sales, 1) as access_sales,
              COALESCE(r.access_purchase, 1) as access_purchase,
              COALESCE(r.access_inventory, 1) as access_inventory,
              COALESCE(r.access_reports, 0) as access_reports,
              COALESCE(r.access_admin, 0) as access_admin,
              COALESCE(r.access_party_details, 1) as access_party_details
       FROM team_members tm
       JOIN business_profile b ON tm.business_id = b.id
       LEFT JOIN roles r ON tm.role_id = r.id
       WHERE (tm.user_id = $1 OR LOWER(tm.email) = $2)
         AND tm.is_active = 1
         AND COALESCE(tm.invite_status, 'pending') <> 'rejected'
       ORDER BY tm.created_at DESC`,
      [user.id, cleanEmail]
    );

    const ownedIds = new Set(ownedRes.rows.map((r: any) => r.id));
    const allRows = [
      ...ownedRes.rows,
      ...memberRes.rows.filter((r: any) => !ownedIds.has(r.id))
    ];

    return reply.send({
      success: true,
      message: 'Google authentication successful',
      accessToken,
      is_new_user: isNewUser,
      isNewUser,
      user: {
        id: user.id,
        phoneNumber: user.phone_number || '',
        fullName: user.full_name,
        email: user.email,
        createdAt: user.created_at
      },
      hasCreatedBusiness: allRows.length > 0,
      businesses: allRows.map((b: any) => ({
        id: b.id,
        businessName: b.business_name,
        ownerName: b.owner_name,
        gstNumber: b.gst_number,
        businessType: b.business_type,
        businessCategory: b.business_category,
        phone1: b.phone1,
        email: b.email,
        address: b.address,
        state: b.state,
        userRole: b.user_role || (b.is_owner ? 'Owner' : 'Staff'),
        isOwner: b.is_owner === true,
        teamMemberId: b.is_owner ? null : (b.team_member_id || null),
        inviteStatus: b.is_owner ? 'accepted' : (b.invite_status || 'pending'),
        permissions: b.is_owner
          ? {
              accessSales: true,
              accessPurchase: true,
              accessInventory: true,
              accessReports: true,
              accessAdmin: true,
              accessPartyDetails: true
            }
          : {
              accessSales: b.access_sales === 1,
              accessPurchase: b.access_purchase === 1,
              accessInventory: b.access_inventory === 1,
              accessReports: b.access_reports === 1,
              accessAdmin: b.access_admin === 1,
              accessPartyDetails: b.access_party_details === 1
            }
      }))
    });
  } catch (error: any) {
    log.error({ err: error }, 'Google Auth Error');
    return reply.status(500).send({ success: false, message: error?.message || 'Google authentication failed.' });
  }
}

export async function logoutHandler(req: FastifyRequest, reply: FastifyReply) {
  try {
    await req.jwtVerify();
    const user = (req as any).user;
    if (user?.userId) {
      const pool = getDbPool();
      await ensureTeamPresenceSchema(pool);
      const updated = await pool.query(
        `UPDATE team_members
         SET is_online = 0, last_logout_at = CURRENT_TIMESTAMP
         WHERE user_id = $1 AND COALESCE(invite_status, 'accepted') = 'accepted'
         RETURNING id, business_id`,
        [user.userId]
      );
      for (const row of updated.rows) {
        await pool.query(
          `INSERT INTO team_member_sessions (business_id, team_member_id, user_id, event_type, device_info)
           VALUES ($1, $2, $3, 'LOGOUT', 'Mobile App Logout')`,
          [row.business_id, row.id, user.userId]
        );
      }
    }
    return reply.send({ success: true, message: 'Logged out successfully.' });
  } catch (error: any) {
    return reply.send({ success: true, message: 'Session cleared.' });
  }
}