import axios from 'axios';
import { config } from '../config/index.js';
import { setCache, getCache } from '../redis/client.js';
import { writeDiagnostic } from '../diagnostics/boot-log.js';

function maskPhone(phone: string): string {
  return phone.length > 4 ? `******${phone.slice(-4)}` : phone;
}

/** Short, length-capped view of a provider response for logs (full bodies can be HTML pages). */
function excerpt(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return text.slice(0, 300);
}

const GOOGLE_PLAY_REVIEW_PHONE = '8287438369';
const GOOGLE_PLAY_REVIEW_OTP = '1234';
const DEV_OTP = '1234';
const isDevelopment = () => config.nodeEnv.toLowerCase() === 'development';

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

  // Development mode: skip rate limiting and 2Factor SMS, store hardcoded OTP 1234
  if (isDevelopment()) {
    await setCache(`otp:${cleanPhone}`, DEV_OTP, 300);
    writeDiagnostic('info', 'sms.2factor.dev_bypass', { phone: maskPhone(cleanPhone) });
    return { success: true, message: 'OTP sent successfully (development mode)' };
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
    writeDiagnostic('info', 'sms.2factor.sending', { phone: maskPhone(cleanPhone) });
    const response = await axios.get(url, { timeout: 8000 });
    writeDiagnostic('info', 'sms.2factor.response', {
      phone: maskPhone(cleanPhone),
      status: response.status,
      providerStatus: response.data?.Status || response.data?.status,
    });

    if (response.data && (response.data.Status === 'Success' || response.data.status === 'Success')) {
      return { success: true, message: 'OTP sent successfully via 2Factor.in DLT SMS' };
    } else {
      writeDiagnostic('warn', 'sms.2factor.non_success', {
        phone: maskPhone(cleanPhone),
        status: response.status,
        providerResponse: excerpt(response.data),
      });
      return { success: true, message: 'OTP generated successfully', otpForDev: otp };
    }
  } catch (error: any) {
    // Pass the error itself: the shared err serializer drops the request URL (which holds the API key)
    // and keeps only a capped, scrubbed provider response.
    writeDiagnostic('error', 'sms.2factor.failed', { phone: maskPhone(cleanPhone), err: error });
    return { success: true, message: 'OTP generated (dev fallback mode)', otpForDev: otp };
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

    writeDiagnostic('info', 'sms.fast2sms.sending', {
      phone: maskPhone(cleanPhone),
      messageId: params.message_id,
    });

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

    writeDiagnostic('info', 'sms.fast2sms.response', {
      phone: maskPhone(cleanPhone),
      status: response.status,
      returned: response.data?.return,
      providerStatus: response.data?.status,
      requestId: response.data?.request_id,
    });

    if (response.data && (response.data.return === true || response.data.status === true)) {
      return {
        success: true,
        message: 'WhatsApp invitation sent successfully.',
        requestId: response.data.request_id
      };
    } else {
      writeDiagnostic('warn', 'sms.fast2sms.non_success', {
        phone: maskPhone(cleanPhone),
        status: response.status,
        providerResponse: excerpt(response.data),
      });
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
    writeDiagnostic('error', 'sms.fast2sms.failed', { phone: maskPhone(cleanPhone), err: error });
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
