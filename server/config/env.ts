import dotenv from 'dotenv';

dotenv.config();

function sanitizeSecret(raw: string | undefined): string {
  if (!raw) return '';
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

const DEMO_DISABLED_VALUES = new Set(['false', '0', 'no', 'off']);

export function isDemoLoginEnabled(rawValue: string | undefined): boolean {
  const normalized = sanitizeSecret(rawValue).toLowerCase();
  if (!normalized) return true;
  return !DEMO_DISABLED_VALUES.has(normalized);
}

export function getAuthEnv() {
  return {
    ADMIN_PASSCODE: sanitizeSecret(process.env.ADMIN_PASSCODE),
    OPERATOR_PASSCODE: sanitizeSecret(process.env.OPERATOR_PASSCODE),
    DEMO_ADMIN_PASSCODE: sanitizeSecret(process.env.DEMO_ADMIN_PASSCODE),
    DEMO_OPERATOR_PASSCODE: sanitizeSecret(process.env.DEMO_OPERATOR_PASSCODE),
    DEMO_LOGIN_ENABLED: isDemoLoginEnabled(process.env.DEMO_LOGIN_ENABLED),
  };
}

export const ENV = {
  PORT: Number(process.env.PORT || 3000),
  APP_URL: sanitizeSecret(process.env.APP_URL) || `http://localhost:${process.env.PORT || 3000}`,
  GEMINI_API_KEY: sanitizeSecret(process.env.GEMINI_API_KEY),
  MONGODB_URI: sanitizeSecret(process.env.MONGODB_URI),
  MONGODB_DB_NAME: sanitizeSecret(process.env.MONGODB_DB_NAME) || 'orderpilot_ai',
  ADMIN_PASSCODE: sanitizeSecret(process.env.ADMIN_PASSCODE),
  OPERATOR_PASSCODE: sanitizeSecret(process.env.OPERATOR_PASSCODE),
  DEMO_ADMIN_PASSCODE: sanitizeSecret(process.env.DEMO_ADMIN_PASSCODE),
  DEMO_OPERATOR_PASSCODE: sanitizeSecret(process.env.DEMO_OPERATOR_PASSCODE),
  DEMO_LOGIN_ENABLED: isDemoLoginEnabled(process.env.DEMO_LOGIN_ENABLED),
  SESSION_SECRET: sanitizeSecret(process.env.SESSION_SECRET),
};

export const ORDER_TRANSITIONS: Record<string, string[]> = {
  pending: ['validated', 'exception', 'cancelled'],
  validated: ['processing', 'exception', 'cancelled'],
  processing: ['packed', 'exception', 'cancelled'],
  packed: ['shipped', 'exception', 'cancelled'],
  shipped: ['delivered', 'exception'],
  delivered: [],
  exception: ['validated', 'processing', 'packed', 'shipped', 'cancelled'],
  cancelled: [],
};
