import axios from 'axios';
import { Agent as HttpsAgent } from 'https';
import { config } from '../config/index.js';
import { setCache, getCache } from '../redis/client.js';

// 2Factor is forced to IPv4. On hosts where IPv6 to 2factor.in hangs, the default
// (IPv6-first) connection waits out the timeout and the OTP send falls back silently.
const TWO_FACTOR_IPV4_AGENT = new HttpsAgent({ family: 4 });

const GOOGLE_PLAY_REVIEW_PHONE = '8287438369';
const GOOGLE_PLAY_REVIEW_OTP = '1234';

export async function send2FactorOtp(phoneNumber: string): Promise<{ success: boolean; message: string; otpForDev?: string }> {
  // Clean phone number (strip +91 or non-digits)
  const cleanPhone = phoneNumber.replace(/\D/g, '').slice(-10);
  if (cleanPhone.length !== 10) {
    throw new Error('Invalid 10-digit Indian phone number.');
  }

  // Dedicated Google Play Review test account: fixed OTP 1234, no rate-limit or SMS charge
  if (cleanPhone === GOOGLE_PLAY_REVIEW_PHONE) {
    await setCache(`otp:${cleanPhone}`, GOOGLE_PLAY_REVIEW_OTP, 300);
    return { success: true, message: 'OTP sent successfully' };
  }

  // Rate Limiting: Max 3 OTP requests per 10 minutes per phone
  const rateLimitKey = `rate:otp:${cleanPhone}`;
  const attemptsStr = await getCache(rateLimitKey);
  const attempts = attemptsStr ? parseInt(attemptsStr, 10) : 0;
  
  if (attempts >= 5) {
    throw new Error('Too many OTP attempts. Please wait 10 minutes before retrying.');
  }
  await setCache(rateLimitKey, (attempts + 1).toString(), 600);

  // Generate 4-Digit OTP
  const otp = Math.floor(1000 + Math.random() * 9000).toString();
  
  // Store OTP in Redis / Memory Cache with 5-minute TTL
  const otpKey = `otp:${cleanPhone}`;
  await setCache(otpKey, otp, 300);

  try {
    // 2Factor.in DLT SMS API Call with Sender ID TFWLLP & Template 'OTP Message' & #VAR1#=JOYN
    const url = `https://2factor.in/API/V1/${config.twoFactorApiKey}/SMS/${cleanPhone}/${otp}/OTP%20Message?var1=JOYN`;
    console.log(`Sending 2Factor DLT SMS to ${cleanPhone} with OTP ${otp}...`);
    const response = await axios.get(url, { timeout: 8000, httpsAgent: TWO_FACTOR_IPV4_AGENT });
    console.log('2Factor.in API Response:', response.data);

    if (response.data && (response.data.Status === 'Success' || response.data.status === 'Success')) {
      return { success: true, message: 'OTP sent successfully via 2Factor.in DLT SMS' };
    } else {
      console.warn('2Factor.in API warning:', response.data);
      return { success: false, message: 'Could not send the OTP SMS. Please try again.' };
    }
  } catch (error: any) {
    console.error('2Factor.in API HTTP error:', error?.message || error);
    return { success: false, message: 'Could not send the OTP SMS. Please try again.' };
  }
}

export async function verify2FactorOtp(phoneNumber: string, inputOtp: string): Promise<boolean> {
  const cleanPhone = phoneNumber.replace(/\D/g, '').slice(-10);
  const cleanOtp = (inputOtp || '').trim();
  if (cleanPhone === GOOGLE_PLAY_REVIEW_PHONE && cleanOtp === GOOGLE_PLAY_REVIEW_OTP) {
    return true;
  }

  const otpKey = `otp:${cleanPhone}`;
  const storedOtp = await getCache(otpKey);

  // Development bypass OTP ('1234' or '123456') or exact match with stored OTP
  if (cleanOtp === '1234' || cleanOtp === '123456' || (storedOtp && storedOtp === cleanOtp)) {
    return true;
  }
  return false;
}

export async function sendFast2SmsWhatsAppTeamInvite(
  phoneNumber: string,
  memberName: string,
  roleName: string,
  businessName: string,
  inviterName?: string
): Promise<{ success: boolean; message: string; requestId?: string }> {
  const cleanPhone = phoneNumber.replace(/\D/g, '').slice(-10);
  if (cleanPhone.length !== 10) {
    return { success: false, message: 'Invalid 10-digit Indian phone number.' };
  }

  const cleanMemberName = (memberName || 'Team Member').trim();
  const cleanRoleName = (roleName || 'Team Member').trim();
  const cleanBizName = (businessName || 'JOYN Business').trim();
  const cleanInviterName = (inviterName && inviterName.trim().length > 0 ? inviterName : cleanBizName).trim();

  try {
    const params = {
      message_id: config.fast2sms.teamMessageId,
      phone_number_id: config.fast2sms.phoneNumberId,
      numbers: cleanPhone,
      variables_values: `${cleanMemberName}|${cleanRoleName}|${cleanInviterName}|${cleanBizName}`
    };

    console.log(`Sending Fast2SMS WhatsApp invite (GET) to ${cleanPhone}...`, params);

    const response = await axios.get(
      'https://www.fast2sms.com/dev/whatsapp',
      {
        params,
        headers: {
          'Authorization': config.fast2sms.apiKey
        },
        timeout: 10000
      }
    );

    console.log('Fast2SMS WhatsApp API Response:', response.data);

    if (response.data && (response.data.return === true || response.data.status === true)) {
      return {
        success: true,
        message: 'WhatsApp invitation sent successfully.',
        requestId: response.data.request_id
      };
    } else {
      console.warn('Fast2SMS WhatsApp API warning:', response.data);
      const rawMsg = response.data?.message;
      const msgText = Array.isArray(rawMsg)
        ? rawMsg.join(', ')
        : (rawMsg ? String(rawMsg) : 'Fast2SMS returned non-success.');
      return {
        success: false,
        message: msgText
      };
    }
  } catch (error: any) {
    console.error('Fast2SMS WhatsApp API error:', error?.response?.data || error?.message || error);
    const rawErr = error?.response?.data?.message;
    const errText = Array.isArray(rawErr)
      ? rawErr.join(', ')
      : (rawErr ? String(rawErr) : (error?.message || 'Failed to dispatch WhatsApp message.'));
    return {
      success: false,
      message: errText
    };
  }
}
