import dotenv from 'dotenv';

dotenv.config();

export const ENV = {
  PORT: Number(process.env.PORT || 3000),
  APP_URL: process.env.APP_URL || `http://localhost:${process.env.PORT || 3000}`,
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',
  MONGODB_URI: process.env.MONGODB_URI || '',
  MONGODB_DB_NAME: process.env.MONGODB_DB_NAME || 'orderpilot_ai',
  ADMIN_PASSCODE: process.env.ADMIN_PASSCODE || '',
  OPERATOR_PASSCODE: process.env.OPERATOR_PASSCODE || '',
  SESSION_SECRET: process.env.SESSION_SECRET || '',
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
