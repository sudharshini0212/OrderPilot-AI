import crypto from 'crypto';
import type { Request, Response, NextFunction } from 'express';
import { ENV, getAuthEnv } from '../config/env.ts';
import type { UserProfile, UserRole } from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { ensureDemoUsers } from '../db/seed.ts';
import { recordAuditLog } from './auditService.ts';
import { authContextStorage } from './authContext.ts';

const signingSecret = ENV.SESSION_SECRET || crypto.randomBytes(32).toString('hex');

export const PRIMARY_SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
export const DEMO_SESSION_TTL_MS = 1000 * 60 * 60 * 2; // 2 hours

const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000;
const RATE_LIMIT_MAX_FAILURES = 20;
const failedAttemptBuckets = new Map<string, { count: number; resetAt: number }>();

export interface AuthTokenPayload {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  isDemoSession: boolean;
  iat: number;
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
    const parsed = JSON.parse(Buffer.from(data, 'base64url').toString('utf-8')) as Partial<AuthTokenPayload>;
    if (
      !parsed ||
      typeof parsed.userId !== 'string' ||
      typeof parsed.role !== 'string' ||
      typeof parsed.exp !== 'number'
    ) {
      return null;
    }
    if (Date.now() >= parsed.exp) return null;
    return {
      userId: parsed.userId,
      name: typeof parsed.name === 'string' ? parsed.name : 'OrderPilot User',
      email: typeof parsed.email === 'string' ? parsed.email : '',
      role: parsed.role as UserRole,
      isDemoSession: Boolean(parsed.isDemoSession),
      iat: typeof parsed.iat === 'number' ? parsed.iat : 0,
      exp: parsed.exp,
    };
  } catch {
    return null;
  }
}

function constantTimeComparePasscode(provided: string, expected: string): boolean {
  const h1 = crypto.scryptSync(provided, 'orderpilot-salt', 32);
  const h2 = crypto.scryptSync(expected, 'orderpilot-salt', 32);
  return crypto.timingSafeEqual(h1, h2);
}

export function checkAuthRateLimit(clientKey: string): { allowed: boolean; retryAfterSeconds?: number } {
  const now = Date.now();
  const bucket = failedAttemptBuckets.get(clientKey);
  if (!bucket) return { allowed: true };
  if (now >= bucket.resetAt) {
    failedAttemptBuckets.delete(clientKey);
    return { allowed: true };
  }
  if (bucket.count >= RATE_LIMIT_MAX_FAILURES) {
    return {
      allowed: false,
      retryAfterSeconds: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)),
    };
  }
  return { allowed: true };
}

export function recordAuthFailure(clientKey: string): void {
  const now = Date.now();
  const bucket = failedAttemptBuckets.get(clientKey);
  if (!bucket || now >= bucket.resetAt) {
    failedAttemptBuckets.set(clientKey, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return;
  }
  bucket.count += 1;
}

export function clearAuthFailures(clientKey: string): void {
  failedAttemptBuckets.delete(clientKey);
}

export function getAuthConfig(): {
  adminPasscodeRequired: boolean;
  operatorPasscodeRequired: boolean;
} {
  const env = getAuthEnv();
  const demoAdminActive = env.DEMO_LOGIN_ENABLED && Boolean(env.DEMO_ADMIN_PASSCODE);
  const demoOperatorActive = env.DEMO_LOGIN_ENABLED && Boolean(env.DEMO_OPERATOR_PASSCODE);
  return {
    adminPasscodeRequired: Boolean(env.ADMIN_PASSCODE) || demoAdminActive,
    operatorPasscodeRequired: Boolean(env.OPERATOR_PASSCODE) || demoOperatorActive,
  };
}

export async function issueSessionForRole(
  role: UserRole,
  passcode?: string,
  options?: { skipAudit?: boolean }
): Promise<
  | { token: string; user: UserProfile; isDemoSession: boolean; expiresAt: string }
  | { error: string; status: number }
> {
  const env = getAuthEnv();
  const providedPasscode = typeof passcode === 'string' ? passcode.trim() : '';

  const primaryPasscode = role === 'admin' ? env.ADMIN_PASSCODE : env.OPERATOR_PASSCODE;
  const demoPasscode = role === 'admin' ? env.DEMO_ADMIN_PASSCODE : env.DEMO_OPERATOR_PASSCODE;
  const demoActive = env.DEMO_LOGIN_ENABLED && Boolean(demoPasscode);

  let isDemoSession = false;

  if (primaryPasscode && providedPasscode && constantTimeComparePasscode(providedPasscode, primaryPasscode)) {
    isDemoSession = false;
  } else if (demoActive && providedPasscode && constantTimeComparePasscode(providedPasscode, demoPasscode)) {
    isDemoSession = true;
  } else if (primaryPasscode || demoActive) {
    return {
      error: role === 'admin' ? 'Invalid administrator passcode.' : 'Invalid operator passcode.',
      status: 403,
    };
  }

  const usersCol = getCollection<UserProfile>('users');
  let user: UserProfile | null = null;

  if (isDemoSession) {
    await ensureDemoUsers();
    const demoUserId = role === 'admin' ? 'USR-DEMO-ADMIN-01' : 'USR-DEMO-OPS-01';
    user = await usersCol.findOne({ userId: demoUserId });
    if (!user || user.role !== role) {
      return { error: `Demo user profile unavailable for role: ${role}`, status: 404 };
    }
  } else {
    const primaryUserId = role === 'admin' ? 'USR-ADMIN-01' : 'USR-OPS-01';
    user = await usersCol.findOne({ userId: primaryUserId });
    if (!user) {
      const roleUsers = await usersCol.find({ role });
      user = roleUsers.find((u) => !u.isDemoAccount && !u.userId.startsWith('USR-DEMO-')) || null;
    }
    if (!user) {
      return { error: `No user profile configured for role: ${role}`, status: 404 };
    }
  }

  const now = Date.now();
  const ttlMs = isDemoSession ? DEMO_SESSION_TTL_MS : PRIMARY_SESSION_TTL_MS;
  const exp = now + ttlMs;

  const payload: AuthTokenPayload = {
    userId: user.userId,
    name: user.name,
    email: user.email,
    role: user.role,
    isDemoSession,
    iat: now,
    exp,
  };

  const expiresAt = new Date(exp).toISOString();

  if (!options?.skipAudit) {
    await recordAuditLog({
      actor: user.name,
      actorRole: user.role,
      action: isDemoSession ? 'auth.demo_session_started' : 'auth.session_started',
      entityType: 'system',
      entityId: user.userId,
      summary: isDemoSession
        ? `Hackathon demo ${user.role} session started for ${user.userId} (expires ${expiresAt})`
        : `Primary ${user.role} session started for ${user.userId}`,
      metadata: {
        isDemoSession,
        authMode: isDemoSession ? 'demo_passcode' : primaryPasscode ? 'primary_passcode' : 'open_preview',
        userId: user.userId,
        role: user.role,
        expiresAt,
      },
    });
  }

  return {
    token: signPayload(payload),
    user,
    isDemoSession,
    expiresAt,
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
  authContextStorage.run(
    {
      userId: payload.userId,
      name: payload.name,
      email: payload.email,
      role: payload.role,
      isDemoSession: payload.isDemoSession,
    },
    () => next()
  );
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

export function requireNonDemoSession(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
  if (!req.user) {
    res.status(401).json({ error: 'Authentication required.' });
    return;
  }
  if (req.user.isDemoSession) {
    res.status(403).json({
      error: 'Demo sessions cannot modify production credentials or access restricted system secrets.',
    });
    return;
  }
  next();
}
