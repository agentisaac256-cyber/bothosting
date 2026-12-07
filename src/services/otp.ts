const OTP_TTL_MS = 10 * 60 * 1000; // codes are valid for 10 minutes
const RESEND_COOLDOWN_MS = 60 * 1000; // must wait 60s between resends

function generateCode(): string {
  return String(Math.floor(100000 + Math.random() * 900000)); // 6 digits
}

export function buildOtp(): { code: string; expiresAt: number } {
  return {
    code: generateCode(),
    expiresAt: Date.now() + OTP_TTL_MS,
  };
}

export function isExpired(expiresAt: string | number | null | undefined): boolean {
  return !expiresAt || Date.now() > Number(expiresAt);
}

export function canResend(lastSentAt: string | number | null | undefined): boolean {
  if (!lastSentAt) return true;
  return Date.now() - Number(lastSentAt) > RESEND_COOLDOWN_MS;
}

export function secondsUntilResend(lastSentAt: string | number | null | undefined): number {
  if (!lastSentAt) return 0;
  const remaining = RESEND_COOLDOWN_MS - (Date.now() - Number(lastSentAt));
  return Math.max(0, Math.ceil(remaining / 1000));
}
