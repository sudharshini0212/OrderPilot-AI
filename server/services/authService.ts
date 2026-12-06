import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { ENV } from '../config/env.ts';
import type { UserProfile, UserRole } from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';

const signingSecret = ENV.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

export interface AuthTokenPayload {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  exp: number;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthTokenPayload;
}

function signPayload(payload: AuthTokenPayload): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto.createHmac('sha256', signingSecret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

export function verifyToken(token: string): AuthTokenPayload | null {
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto.createHmac('sha256', signingSecret).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expected);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf-8')) as AuthTokenPayload;
    if (Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function constantTimeComparePasscode(provided: string, expected: string): boolean {
  const h1 = crypto.scryptSync(provided, 'orderpilot-salt', 32);
  const h2 = crypto.scryptSync(expected, 'orderpilot-salt', 32);
  return crypto.timingSafeEqual(h1, h2);
}

export function getAuthConfig(): {
  adminPasscodeRequired: boolean;
  operatorPasscodeRequired: boolean;
} {
  return {
    adminPasscodeRequired: Boolean(ENV.ADMIN_PASSCODE),
    operatorPasscodeRequired: Boolean(ENV.OPERATOR_PASSCODE),
  };
}

export async function issueSessionForRole(
  role: UserRole,
  passcode?: string
): Promise<{ token: string; user: UserProfile } | { error: string; status: number }> {
  const providedPasscode = typeof passcode === 'string' ? passcode.trim() : '';

  if (role === 'admin' && ENV.ADMIN_PASSCODE) {
    if (!providedPasscode || !constantTimeComparePasscode(providedPasscode, ENV.ADMIN_PASSCODE)) {
      return { error: 'Invalid administrator passcode.', status: 403 };
    }
  }
  if (role === 'operator' && ENV.OPERATOR_PASSCODE) {
    if (!providedPasscode || !constantTimeComparePasscode(providedPasscode, ENV.OPERATOR_PASSCODE)) {
      return { error: 'Invalid operator passcode.', status: 403 };
    }
  }

  const usersCol = getCollection<UserProfile>('users');
  const user = await usersCol.findOne({ role });
  if (!user) {
    return { error: `No user profile configured for role: ${role}`, status: 404 };
  }

  const payload: AuthTokenPayload = {
    userId: user.userId,
    name: user.name,
    email: user.email,
    role: user.role,
    exp: Date.now() + 1000 * 60 * 60 * 12,
  };

  return {
    token: signPayload(payload),
    user,
  };
}

export function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Authentication required. Provide a valid Bearer session token.' });
    return;
  }
  const token = authHeader.slice('Bearer '.length).trim();
  const payload = verifyToken(token);
  if (!payload) {
    res.status(401).json({ error: 'Session token is invalid or expired.' });
    return;
  }
  req.user = payload;
  next();
}

export function requireRole(requiredRole: UserRole) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: 'Authentication required.' });
      return;
    }
    if (req.user.role !== requiredRole) {
      res.status(403).json({
        error: `Access denied. This action requires ${requiredRole} privileges (current role: ${req.user.role}).`,
      });
      return;
    }
    next();
  };
}
