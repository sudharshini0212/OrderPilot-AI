import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { NextFunction, Response } from 'express';
import type { AuditLogEntry, UserProfile } from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { recordAuditLog } from '../services/auditService.ts';
import {
  DEMO_SESSION_TTL_MS,
  PRIMARY_SESSION_TTL_MS,
  getAuthConfig,
  issueSessionForRole,
  requireAuth,
  requireNonDemoSession,
  requireRole,
  verifyToken,
  type AuthenticatedRequest,
} from '../services/authService.ts';

const AUTH_ENV_KEYS = [
  'ADMIN_PASSCODE',
  'OPERATOR_PASSCODE',
  'DEMO_ADMIN_PASSCODE',
  'DEMO_OPERATOR_PASSCODE',
  'DEMO_LOGIN_ENABLED',
] as const;

const savedEnv: Record<string, string | undefined> = {};
const STORE_FILE = path.resolve(process.cwd(), '.data', 'orderpilot_store.json');
let storeSnapshot: string | null = null;
let storeExistedBefore = false;

function createMockRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res as unknown as Response & { statusCode: number; body: unknown };
}

describe('OrderPilot Authentication & Hackathon Demo Sessions', () => {
  before(async () => {
    for (const key of AUTH_ENV_KEYS) {
      savedEnv[key] = process.env[key];
    }

    storeExistedBefore = fs.existsSync(STORE_FILE);
    if (storeExistedBefore) {
      storeSnapshot = fs.readFileSync(STORE_FILE, 'utf-8');
    }

    const usersCol = getCollection<UserProfile>('users');
    const primaryAdmin = await usersCol.findOne({ userId: 'USR-ADMIN-01' });
    if (!primaryAdmin) {
      await usersCol.insertOne({
        userId: 'USR-ADMIN-01',
        name: 'Elena Vance',
        email: 'elena.vance@orderpilot.io',
        role: 'admin',
        department: 'VP Order Operations',
        isDemoAccount: false,
        createdAt: new Date().toISOString(),
      });
    }
    const primaryOps = await usersCol.findOne({ userId: 'USR-OPS-01' });
    if (!primaryOps) {
      await usersCol.insertOne({
        userId: 'USR-OPS-01',
        name: 'Marcus Chen',
        email: 'marcus.chen@orderpilot.io',
        role: 'operator',
        department: 'Fulfilment Operations Specialist',
        isDemoAccount: false,
        createdAt: new Date().toISOString(),
      });
    }
  });

  beforeEach(() => {
    process.env.ADMIN_PASSCODE = 'test-primary-admin-secret';
    process.env.OPERATOR_PASSCODE = 'test-primary-ops-secret';
    process.env.DEMO_ADMIN_PASSCODE = 'test-demo-admin-pass';
    process.env.DEMO_OPERATOR_PASSCODE = 'test-demo-ops-pass';
    process.env.DEMO_LOGIN_ENABLED = 'true';
  });

  after(() => {
    for (const key of AUTH_ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }

    // Restore local fallback store state so tests leave zero test residue
    if (storeExistedBefore && storeSnapshot !== null) {
      fs.writeFileSync(STORE_FILE, storeSnapshot, 'utf-8');
    } else if (!storeExistedBefore && fs.existsSync(STORE_FILE)) {
      fs.unlinkSync(STORE_FILE);
    }
  });

  it('authenticates valid demo admin and demo operator credentials onto dedicated demo user profiles', async () => {
    const adminRes = await issueSessionForRole('admin', 'test-demo-admin-pass');
    assert.ok('token' in adminRes, 'Demo admin login should succeed');
    assert.equal(adminRes.user.userId, 'USR-DEMO-ADMIN-01');
    assert.equal(adminRes.user.role, 'admin');
    assert.equal(adminRes.user.isDemoAccount, true);
    assert.equal(adminRes.isDemoSession, true);

    const adminPayload = verifyToken(adminRes.token);
    assert.ok(adminPayload);
    assert.equal(adminPayload.userId, 'USR-DEMO-ADMIN-01');
    assert.equal(adminPayload.isDemoSession, true);
    assert.equal(adminPayload.exp - adminPayload.iat, DEMO_SESSION_TTL_MS);
    assert.ok(DEMO_SESSION_TTL_MS < PRIMARY_SESSION_TTL_MS, 'Demo TTL must be shorter than primary TTL');

    const opsRes = await issueSessionForRole('operator', 'test-demo-ops-pass');
    assert.ok('token' in opsRes, 'Demo operator login should succeed');
    assert.equal(opsRes.user.userId, 'USR-DEMO-OPS-01');
    assert.equal(opsRes.user.role, 'operator');
    assert.equal(opsRes.user.isDemoAccount, true);
    assert.equal(opsRes.isDemoSession, true);

    const opsPayload = verifyToken(opsRes.token);
    assert.ok(opsPayload);
    assert.equal(opsPayload.userId, 'USR-DEMO-OPS-01');
    assert.equal(opsPayload.isDemoSession, true);

    // Verify demo session start was logged distinctly in auditLogs
    const auditLogs = await getCollection<AuditLogEntry>('auditLogs').find({ action: 'auth.demo_session_started' });
    assert.ok(
      auditLogs.some((a) => a.entityId === 'USR-DEMO-ADMIN-01' && a.metadata?.isDemoSession === true),
      'Demo admin login must be marked distinctly in auditLogs'
    );
  });

  it('rejects invalid demo credentials and disables demo logins when DEMO_LOGIN_ENABLED=false', async () => {
    const wrongAdmin = await issueSessionForRole('admin', 'wrong-demo-passcode');
    assert.ok('error' in wrongAdmin);
    assert.equal(wrongAdmin.status, 403);

    const emptyOps = await issueSessionForRole('operator', '');
    assert.ok('error' in emptyOps);
    assert.equal(emptyOps.status, 403);

    // Even if primary passcode is empty, an active demo passcode must still block blank login
    delete process.env.ADMIN_PASSCODE;
    const blankWhenDemoActive = await issueSessionForRole('admin', '');
    assert.ok('error' in blankWhenDemoActive);
    assert.equal(blankWhenDemoActive.status, 403);

    // Disable demo login cleanly via DEMO_LOGIN_ENABLED=false
    process.env.ADMIN_PASSCODE = 'test-primary-admin-secret';
    process.env.DEMO_LOGIN_ENABLED = 'false';

    const disabledAdmin = await issueSessionForRole('admin', 'test-demo-admin-pass');
    assert.ok('error' in disabledAdmin);
    assert.equal(disabledAdmin.status, 403);

    const disabledOps = await issueSessionForRole('operator', 'test-demo-ops-pass');
    assert.ok('error' in disabledOps);
    assert.equal(disabledOps.status, 403);
  });

  it('enforces strict role separation and blocks demo sessions from restricted credential access', async () => {
    // Cross-role demo passcodes must be rejected
    const adminPassAsOps = await issueSessionForRole('operator', 'test-demo-admin-pass');
    assert.ok('error' in adminPassAsOps);
    assert.equal(adminPassAsOps.status, 403);

    const opsPassAsAdmin = await issueSessionForRole('admin', 'test-demo-ops-pass');
    assert.ok('error' in opsPassAsAdmin);
    assert.equal(opsPassAsAdmin.status, 403);

    const demoAdmin = await issueSessionForRole('admin', 'test-demo-admin-pass');
    const demoOps = await issueSessionForRole('operator', 'test-demo-ops-pass');
    assert.ok('token' in demoAdmin && 'token' in demoOps);

    // Demo operator passes requireAuth, but is blocked by requireRole('admin')
    let opsReqPassedAuth = false;
    const opsReq = {
      headers: { authorization: `Bearer ${demoOps.token}` },
    } as unknown as AuthenticatedRequest;
    const opsRes = createMockRes();
    const opsLoggedInsideContext = await new Promise<AuditLogEntry>((resolve, reject) => {
      requireAuth(opsReq, opsRes, (() => {
        opsReqPassedAuth = true;
        recordAuditLog({
          actor: opsReq.user!.name,
          actorRole: opsReq.user!.role,
          action: 'test.demo_operator_action',
          entityType: 'system',
          entityId: 'TEST-01',
          summary: 'Verified demo operator context tagging',
        })
          .then(resolve)
          .catch(reject);
      }) as NextFunction);
    });
    assert.equal(opsReqPassedAuth, true);
    assert.equal(opsLoggedInsideContext.metadata?.isDemoSession, true);
    assert.equal(opsLoggedInsideContext.metadata?.sessionUserId, 'USR-DEMO-OPS-01');

    const roleGateRes = createMockRes();
    let adminGateAllowed = false;
    requireRole('admin')(opsReq, roleGateRes, () => {
      adminGateAllowed = true;
    });
    assert.equal(adminGateAllowed, false);
    assert.equal(roleGateRes.statusCode, 403);

    // Demo admin passes requireRole('admin'), but is blocked by requireNonDemoSession
    const adminReq = {
      headers: { authorization: `Bearer ${demoAdmin.token}` },
    } as unknown as AuthenticatedRequest;
    const adminAuthRes = createMockRes();
    await new Promise<void>((resolve) => {
      requireAuth(adminReq, adminAuthRes, () => resolve());
    });
    let adminRoleAllowed = false;
    requireRole('admin')(adminReq, createMockRes(), () => {
      adminRoleAllowed = true;
    });
    assert.equal(adminRoleAllowed, true);

    const nonDemoRes = createMockRes();
    let nonDemoAllowed = false;
    requireNonDemoSession(adminReq, nonDemoRes, () => {
      nonDemoAllowed = true;
    });
    assert.equal(nonDemoAllowed, false);
    assert.equal(nonDemoRes.statusCode, 403);
  });

  it('rejects expired demo sessions in verifyToken and requireAuth', async () => {
    const realNow = Date.now;
    let demoToken = '';
    try {
      const issuedAt = realNow() - DEMO_SESSION_TTL_MS - 5000;
      Date.now = () => issuedAt;
      const expiredSession = await issueSessionForRole('admin', 'test-demo-admin-pass');
      assert.ok('token' in expiredSession);
      demoToken = expiredSession.token;
    } finally {
      Date.now = realNow;
    }

    assert.equal(verifyToken(demoToken), null);

    const req = {
      headers: { authorization: `Bearer ${demoToken}` },
    } as unknown as AuthenticatedRequest;
    const res = createMockRes();
    let nextCalled = false;
    requireAuth(req, res, () => {
      nextCalled = true;
    });
    assert.equal(nextCalled, false);
    assert.equal(res.statusCode, 401);
  });

  it('preserves existing primary login compatibility and never leaks passcodes via getAuthConfig', async () => {
    // Primary credentials still work even when DEMO_LOGIN_ENABLED=false
    process.env.DEMO_LOGIN_ENABLED = 'false';

    const primaryAdmin = await issueSessionForRole('admin', 'test-primary-admin-secret');
    assert.ok('token' in primaryAdmin);
    assert.equal(primaryAdmin.user.userId, 'USR-ADMIN-01');
    assert.equal(primaryAdmin.isDemoSession, false);
    const adminTokenPayload = verifyToken(primaryAdmin.token);
    assert.ok(adminTokenPayload);
    assert.equal(adminTokenPayload.isDemoSession, false);
    assert.equal(adminTokenPayload.exp - adminTokenPayload.iat, PRIMARY_SESSION_TTL_MS);

    const primaryOps = await issueSessionForRole('operator', 'test-primary-ops-secret');
    assert.ok('token' in primaryOps);
    assert.equal(primaryOps.user.userId, 'USR-OPS-01');
    assert.equal(primaryOps.isDemoSession, false);

    // /api/auth/config only exposes boolean flags and never leaks secrets
    process.env.DEMO_LOGIN_ENABLED = 'true';
    const cfg = getAuthConfig();
    assert.deepEqual(Object.keys(cfg).sort(), ['adminPasscodeRequired', 'operatorPasscodeRequired']);
    assert.equal(cfg.adminPasscodeRequired, true);
    assert.equal(cfg.operatorPasscodeRequired, true);
    const serializedCfg = JSON.stringify(cfg);
    assert.equal(serializedCfg.includes('test-primary'), false);
    assert.equal(serializedCfg.includes('test-demo'), false);
  });
});
