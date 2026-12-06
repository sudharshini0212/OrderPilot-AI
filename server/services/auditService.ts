import crypto from 'crypto';
import type {
  AppNotification,
  AuditLogEntry,
  OperationalSettings,
  RiskSeverity,
  UserRole,
} from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { getCurrentAuthContext } from './authContext.ts';

export async function recordAuditLog(params: {
  actor: string;
  actorRole: UserRole | 'autonomous_agent' | 'system_engine';
  action: string;
  entityType: AuditLogEntry['entityType'];
  entityId: string;
  summary: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}): Promise<AuditLogEntry> {
  const authCtx = getCurrentAuthContext();
  const isDemo = Boolean(params.metadata?.isDemoSession || authCtx?.isDemoSession);
  const mergedMetadata =
    isDemo || params.metadata
      ? {
          ...(params.metadata || {}),
          ...(isDemo
            ? {
                isDemoSession: true,
                ...(authCtx ? { sessionUserId: authCtx.userId, sessionRole: authCtx.role } : {}),
              }
            : {}),
        }
      : undefined;

  const entry: AuditLogEntry = {
    auditId: `AUD-${Date.now().toString().slice(-6)}-${crypto.randomBytes(2).toString('hex').toUpperCase()}`,
    timestamp: new Date().toISOString(),
    actor: params.actor,
    actorRole: params.actorRole,
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId,
    summary: params.summary,
    idempotencyKey: params.idempotencyKey,
    ...(mergedMetadata ? { metadata: mergedMetadata } : {}),
  };
  await getCollection<AuditLogEntry>('auditLogs').insertOne(entry);
  return entry;
}

export async function createNotification(params: {
  severity: RiskSeverity;
  title: string;
  message: string;
  relatedOrderId?: string;
}): Promise<AppNotification> {
  const note: AppNotification = {
    notificationId: `NTF-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    severity: params.severity,
    title: params.title,
    message: params.message,
    relatedOrderId: params.relatedOrderId,
    read: false,
    createdAt: new Date().toISOString(),
  };
  await getCollection<AppNotification>('notifications').insertOne(note);
  return note;
}

export async function getOperationalSettings(): Promise<OperationalSettings> {
  const settings = await getCollection<OperationalSettings>('settings').findOne({ settingsId: 'DEFAULT' });
  if (settings) return settings;
  const fallback: OperationalSettings = {
    settingsId: 'DEFAULT',
    stuckOrderThresholdHours: 24,
    manualProcessingBaselineMinutes: 14,
    maxWorkflowRetries: 3,
    autoResolveSafeExceptions: true,
    requireApprovalAboveAmount: 250,
    updatedAt: new Date().toISOString(),
    updatedBy: 'System Default',
  };
  await getCollection<OperationalSettings>('settings').insertOne(fallback);
  return fallback;
}
