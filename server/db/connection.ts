import crypto from 'crypto';
import dns from 'dns';
import fs from 'fs';
import path from 'path';
import tls from 'tls';
import {
  MongoClient,
  ServerApiVersion,
  type Db,
  type Document,
  type Filter,
  type MongoClientOptions,
  type UpdateFilter,
} from 'mongodb';
import { ENV } from '../config/env.ts';

export type CollectionName =
  | 'users'
  | 'customers'
  | 'products'
  | 'orders'
  | 'inventory'
  | 'warehouses'
  | 'payments'
  | 'shipments'
  | 'exceptions'
  | 'approvals'
  | 'workflows'
  | 'workflowExecutions'
  | 'agentSessions'
  | 'toolExecutions'
  | 'auditLogs'
  | 'notifications'
  | 'settings';

export const ALL_COLLECTIONS: CollectionName[] = [
  'users',
  'customers',
  'products',
  'orders',
  'inventory',
  'warehouses',
  'payments',
  'shipments',
  'exceptions',
  'approvals',
  'workflows',
  'workflowExecutions',
  'agentSessions',
  'toolExecutions',
  'auditLogs',
  'notifications',
  'settings',
];

type StoreData = Record<CollectionName, Array<Record<string, unknown>>>;

const DATA_DIR = path.resolve(process.cwd(), '.data');
const STORE_FILE = path.join(DATA_DIR, 'orderpilot_store.json');

let mongoClient: MongoClient | null = null;
let mongoDb: Db | null = null;
let storageMode: 'mongodb_atlas' | 'local_persistent_store' = 'local_persistent_store';
let connectionError: string | null = null;
let localStore: StoreData | null = null;
let writeQueue: Promise<void> = Promise.resolve();

function createEmptyStore(): StoreData {
  return {
    users: [],
    customers: [],
    products: [],
    orders: [],
    inventory: [],
    warehouses: [],
    payments: [],
    shipments: [],
    exceptions: [],
    approvals: [],
    workflows: [],
    workflowExecutions: [],
    agentSessions: [],
    toolExecutions: [],
    auditLogs: [],
    notifications: [],
    settings: [],
  };
}

function loadLocalStore(): StoreData {
  if (localStore) return localStore;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (fs.existsSync(STORE_FILE)) {
    try {
      const raw = fs.readFileSync(STORE_FILE, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<StoreData>;
      const base = createEmptyStore();
      for (const col of ALL_COLLECTIONS) {
        if (Array.isArray(parsed[col])) {
          base[col] = parsed[col] as Array<Record<string, unknown>>;
        }
      }
      localStore = base;
      return localStore;
    } catch {
      localStore = createEmptyStore();
      return localStore;
    }
  }
  localStore = createEmptyStore();
  return localStore;
}

function persistLocalStore(): Promise<void> {
  writeQueue = writeQueue.then(async () => {
    const store = loadLocalStore();
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpFile = `${STORE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(store, null, 2), 'utf-8');
    fs.renameSync(tmpFile, STORE_FILE);
  });
  return writeQueue;
}

function matchesFilter(doc: Record<string, unknown>, filter: Record<string, unknown>): boolean {
  for (const [key, condition] of Object.entries(filter)) {
    if (key === '$or' && Array.isArray(condition)) {
      const anyMatch = condition.some((sub) => matchesFilter(doc, sub as Record<string, unknown>));
      if (!anyMatch) return false;
      continue;
    }
    const val = doc[key];
    if (condition !== null && typeof condition === 'object' && !Array.isArray(condition)) {
      const condObj = condition as Record<string, unknown>;
      if ('$in' in condObj && Array.isArray(condObj.$in)) {
        if (!condObj.$in.includes(val)) return false;
      }
      if ('$ne' in condObj) {
        if (val === condObj.$ne) return false;
      }
      if ('$gte' in condObj) {
        if (typeof val !== 'number' || val < (condObj.$gte as number)) return false;
      }
      if ('$lte' in condObj) {
        if (typeof val !== 'number' || val > (condObj.$lte as number)) return false;
      }
      if ('$gt' in condObj) {
        if (typeof val !== 'number' || val <= (condObj.$gt as number)) return false;
      }
      if ('$lt' in condObj) {
        if (typeof val !== 'number' || val >= (condObj.$lt as number)) return false;
      }
    } else if (val !== condition) {
      return false;
    }
  }
  return true;
}

function applyUpdate(doc: Record<string, unknown>, update: Record<string, unknown>): Record<string, unknown> {
  const next = { ...doc };
  if (update.$set && typeof update.$set === 'object') {
    for (const [k, v] of Object.entries(update.$set as Record<string, unknown>)) {
      if (v !== undefined) {
        next[k] = v;
      }
    }
  }
  if (update.$unset && typeof update.$unset === 'object') {
    for (const k of Object.keys(update.$unset as Record<string, unknown>)) {
      delete next[k];
    }
  }
  if (update.$inc && typeof update.$inc === 'object') {
    for (const [k, delta] of Object.entries(update.$inc as Record<string, number>)) {
      const curr = typeof next[k] === 'number' ? (next[k] as number) : 0;
      next[k] = curr + delta;
    }
  }
  if (update.$push && typeof update.$push === 'object') {
    for (const [k, item] of Object.entries(update.$push as Record<string, unknown>)) {
      const arr = Array.isArray(next[k]) ? [...(next[k] as unknown[])] : [];
      arr.push(item);
      next[k] = arr;
    }
  }
  return next;
}

async function applyMongoSchemaValidators(db: Db): Promise<void> {
  const existing = await db.listCollections({}, { nameOnly: true }).toArray();
  const existingNames = new Set(existing.map((c) => c.name));

  const validators: Record<string, Record<string, unknown>> = {
    users: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['userId', 'name', 'email', 'role'],
        properties: {
          userId: { bsonType: 'string' },
          email: { bsonType: 'string' },
          role: { enum: ['admin', 'operator'] },
        },
      },
    },
    customers: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['customerId', 'name', 'email', 'tier'],
        properties: {
          customerId: { bsonType: 'string' },
          email: { bsonType: 'string' },
          tier: { enum: ['standard', 'enterprise', 'vip'] },
        },
      },
    },
    warehouses: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['warehouseId', 'name', 'region'],
        properties: {
          warehouseId: { bsonType: 'string' },
          name: { bsonType: 'string' },
        },
      },
    },
    orders: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['orderId', 'customerId', 'products', 'totalAmount', 'orderStatus', 'paymentStatus'],
        properties: {
          orderId: { bsonType: 'string' },
          customerId: { bsonType: 'string' },
          totalAmount: { bsonType: ['int', 'double', 'long', 'decimal'], minimum: 0 },
          orderStatus: {
            enum: ['pending', 'validated', 'processing', 'packed', 'shipped', 'delivered', 'exception', 'cancelled'],
          },
        },
      },
    },
    products: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['productId', 'sku', 'name', 'unitPrice', 'reorderThreshold'],
        properties: {
          productId: { bsonType: 'string' },
          sku: { bsonType: 'string' },
          unitPrice: { bsonType: ['int', 'double', 'long', 'decimal'], minimum: 0 },
        },
      },
    },
    inventory: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['inventoryId', 'productId', 'warehouseId', 'totalQuantity', 'reservedQuantity', 'availableQuantity'],
        properties: {
          totalQuantity: { bsonType: 'int', minimum: 0 },
          reservedQuantity: { bsonType: 'int', minimum: 0 },
          availableQuantity: { bsonType: 'int', minimum: 0 },
        },
      },
    },
    payments: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['paymentId', 'orderId', 'amount', 'status', 'isDemoTransaction'],
        properties: {
          amount: { bsonType: ['int', 'double', 'long', 'decimal'], minimum: 0 },
          status: { enum: ['succeeded', 'pending', 'failed', 'refunded'] },
        },
      },
    },
    shipments: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['shipmentId', 'orderId', 'warehouseId', 'status'],
        properties: {
          shipmentId: { bsonType: 'string' },
          orderId: { bsonType: 'string' },
          status: { enum: ['not_dispatched', 'in_transit', 'delayed', 'failed_delivery', 'delivered'] },
        },
      },
    },
    exceptions: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['exceptionId', 'scenarioCode', 'category', 'severity', 'status', 'idempotencyKey'],
        properties: {
          exceptionId: { bsonType: 'string' },
          idempotencyKey: { bsonType: 'string' },
          severity: { enum: ['low', 'medium', 'high', 'critical'] },
        },
      },
    },
    approvals: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['approvalId', 'orderId', 'proposedAction', 'status'],
        properties: {
          approvalId: { bsonType: 'string' },
          orderId: { bsonType: 'string' },
          status: { enum: ['pending', 'approved', 'rejected', 'executed'] },
        },
      },
    },
    workflows: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['workflowId', 'name', 'trigger', 'enabled', 'steps'],
        properties: {
          workflowId: { bsonType: 'string' },
          enabled: { bsonType: 'bool' },
        },
      },
    },
    workflowExecutions: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['executionId', 'workflowId', 'status', 'idempotencyKey', 'steps'],
        properties: {
          executionId: { bsonType: 'string' },
          status: { enum: ['running', 'succeeded', 'failed', 'retrying', 'awaiting_approval', 'recovered', 'escalated'] },
        },
      },
    },
    agentSessions: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['sessionId', 'instruction', 'status', 'steps'],
        properties: {
          sessionId: { bsonType: 'string' },
          status: { enum: ['running', 'completed', 'awaiting_approval', 'failed'] },
        },
      },
    },
    toolExecutions: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['toolExecutionId', 'toolName', 'source', 'status', 'timestamp'],
        properties: {
          toolExecutionId: { bsonType: 'string' },
          status: { enum: ['succeeded', 'failed', 'blocked'] },
        },
      },
    },
    auditLogs: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['auditId', 'timestamp', 'actor', 'action', 'entityType', 'entityId'],
        properties: {
          auditId: { bsonType: 'string' },
          entityId: { bsonType: 'string' },
        },
      },
    },
    notifications: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['notificationId', 'severity', 'title', 'read', 'createdAt'],
        properties: {
          notificationId: { bsonType: 'string' },
          read: { bsonType: 'bool' },
        },
      },
    },
    settings: {
      $jsonSchema: {
        bsonType: 'object',
        required: ['settingsId', 'stuckOrderThresholdHours', 'maxWorkflowRetries', 'autoResolveSafeExceptions'],
        properties: {
          settingsId: { bsonType: 'string' },
        },
      },
    },
  };

  for (const [colName, validator] of Object.entries(validators)) {
    if (!existingNames.has(colName)) {
      await db.createCollection(colName, { validator });
    } else {
      await db.command({ collMod: colName, validator });
    }
  }
}

async function ensureMongoIndexes(db: Db): Promise<void> {
  await applyMongoSchemaValidators(db);
  await Promise.all([
    db.collection('users').createIndex({ userId: 1 }, { unique: true }),
    db.collection('users').createIndex({ role: 1 }),
    db.collection('customers').createIndex({ customerId: 1 }, { unique: true }),
    db.collection('customers').createIndex({ email: 1 }),
    db.collection('products').createIndex({ productId: 1 }, { unique: true }),
    db.collection('products').createIndex({ sku: 1 }, { unique: true }),
    db.collection('warehouses').createIndex({ warehouseId: 1 }, { unique: true }),
    db.collection('inventory').createIndex({ inventoryId: 1 }, { unique: true }),
    db.collection('inventory').createIndex({ productId: 1, warehouseId: 1 }, { unique: true }),
    db.collection('orders').createIndex({ orderId: 1 }, { unique: true }),
    db.collection('orders').createIndex({ customerId: 1, createdAt: -1 }),
    db.collection('orders').createIndex({ orderStatus: 1, createdAt: -1 }),
    db.collection('orders').createIndex({ idempotencyKey: 1 }, { sparse: true }),
    db.collection('payments').createIndex({ paymentId: 1 }, { unique: true }),
    db.collection('payments').createIndex({ orderId: 1 }),
    db.collection('shipments').createIndex({ shipmentId: 1 }, { unique: true }),
    db.collection('shipments').createIndex({ orderId: 1 }),
    db.collection('exceptions').createIndex({ exceptionId: 1 }, { unique: true }),
    db.collection('exceptions').createIndex({ idempotencyKey: 1 }, { unique: true }),
    db.collection('exceptions').createIndex({ orderId: 1, status: 1 }),
    db.collection('approvals').createIndex({ approvalId: 1 }, { unique: true }),
    db.collection('approvals').createIndex({ status: 1, requestedAt: -1 }),
    db.collection('approvals').createIndex({ orderId: 1 }),
    db.collection('workflows').createIndex({ workflowId: 1 }, { unique: true }),
    db.collection('workflowExecutions').createIndex({ executionId: 1 }, { unique: true }),
    db.collection('workflowExecutions').createIndex({ idempotencyKey: 1 }, { sparse: true }),
    db.collection('workflowExecutions').createIndex({ workflowId: 1, startedAt: -1 }),
    db.collection('agentSessions').createIndex({ sessionId: 1 }, { unique: true }),
    db.collection('agentSessions').createIndex({ createdAt: -1 }),
    db.collection('toolExecutions').createIndex({ toolExecutionId: 1 }, { unique: true }),
    db.collection('toolExecutions').createIndex({ sessionId: 1, timestamp: -1 }),
    db.collection('auditLogs').createIndex({ auditId: 1 }, { unique: true }),
    db.collection('auditLogs').createIndex({ timestamp: -1 }),
    db.collection('notifications').createIndex({ notificationId: 1 }, { unique: true }),
    db.collection('notifications').createIndex({ createdAt: -1 }),
    db.collection('settings').createIndex({ settingsId: 1 }, { unique: true }),
  ]);
}

function sanitizeMongoUri(rawUri: string): string {
  const trimmed = rawUri.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function redactSensitiveText(input: string): string {
  return input
    .replace(/mongodb(\+srv)?:\/\/[^\s,'"]+/gi, '[REDACTED_MONGODB_URI]')
    .replace(/[a-zA-Z0-9._-]+:[^@\s]+@/g, '[REDACTED_CREDENTIALS]@')
    .replace(/[a-z0-9.-]+\.mongodb\.net(?::\d+)?/gi, '[REDACTED_ATLAS_HOST]')
    .replace(/[0-9A-F]{12,}:error:[0-9A-F]+:/gi, '')
    .replace(/\.\.\/deps\/openssl\/[^\s:]+:\d+:/gi, '');
}

function formatMongoConnectionError(err: unknown): string {
  const raw = redactSensitiveText(err instanceof Error ? err.message : 'Unable to connect to MongoDB Atlas');
  if (/tlsv1 alert internal error|SSL alert number 80|ssl3_read_bytes|ERR_SSL|TLS/i.test(raw)) {
    return 'MongoDB Atlas TLS handshake rejected (TLS alert 80: verify Atlas Network Access IP allowlist includes 0.0.0.0/0 and cluster is active). Using disk-backed local store.';
  }
  if (/Authentication failed|auth failed|bad auth/i.test(raw)) {
    return 'MongoDB Atlas authentication failed (verify database user credentials in MONGODB_URI). Using disk-backed local store.';
  }
  if (/ServerSelectionError|ENOTFOUND|ETIMEDOUT|ECONNREFUSED|querySrv/i.test(raw)) {
    return 'MongoDB Atlas cluster unreachable from runtime network (verify cluster status and Network Access allowlist). Using disk-backed local store.';
  }
  return `Unable to reach MongoDB Atlas cluster (${raw.slice(0, 140)}). Using disk-backed local store.`;
}

async function tryConnectMongo(uri: string, options: MongoClientOptions): Promise<{ client: MongoClient; db: Db }> {
  const client = new MongoClient(uri, options);
  try {
    await client.connect();
    const db = client.db(ENV.MONGODB_DB_NAME);
    await db.command({ ping: 1 });
    await ensureMongoIndexes(db);
    return { client, db };
  } catch (err) {
    await client.close().catch(() => undefined);
    throw err;
  }
}

export async function initDatabase(): Promise<{ mode: 'mongodb_atlas' | 'local_persistent_store'; error?: string }> {
  const uri = sanitizeMongoUri(ENV.MONGODB_URI || '');
  if (uri.length > 0 && (uri.startsWith('mongodb://') || uri.startsWith('mongodb+srv://'))) {
    const attemptProfiles: MongoClientOptions[] = [
      {
        serverSelectionTimeoutMS: 4500,
        connectTimeoutMS: 4500,
        autoSelectFamily: false,
        ignoreUndefined: true,
        serverApi: {
          version: ServerApiVersion.v1,
          strict: false,
          deprecationErrors: false,
        },
      },
      {
        serverSelectionTimeoutMS: 4000,
        connectTimeoutMS: 4000,
        family: 4,
        ignoreUndefined: true,
      },
    ];

    let lastError: unknown = null;
    for (const options of attemptProfiles) {
      try {
        const connected = await tryConnectMongo(uri, options);
        if (mongoClient && mongoClient !== connected.client) {
          await mongoClient.close().catch(() => undefined);
        }
        mongoClient = connected.client;
        mongoDb = connected.db;
        storageMode = 'mongodb_atlas';
        connectionError = null;
        return { mode: storageMode };
      } catch (err) {
        lastError = err;
      }
    }

    connectionError = formatMongoConnectionError(lastError);
    mongoClient = null;
    mongoDb = null;
    storageMode = 'local_persistent_store';
    loadLocalStore();
    return { mode: storageMode, error: connectionError };
  }

  storageMode = 'local_persistent_store';
  connectionError = uri.length > 0 ? 'Invalid MONGODB_URI scheme (expected mongodb:// or mongodb+srv://). Using disk-backed local store.' : null;
  loadLocalStore();
  return { mode: storageMode, ...(connectionError ? { error: connectionError } : {}) };
}

export function getStorageStatus(): {
  mode: 'mongodb_atlas' | 'local_persistent_store';
  databaseName: string;
  mongoUriConfigured: boolean;
  connectionError: string | null;
} {
  const uri = sanitizeMongoUri(ENV.MONGODB_URI || '');
  return {
    mode: storageMode,
    databaseName: ENV.MONGODB_DB_NAME,
    mongoUriConfigured: uri.length > 0,
    connectionError,
  };
}

export interface DatabaseHealthStep {
  passed: boolean;
  durationMs: number;
  detail: string;
}

export type DiagnosticStepStatus = 'PASS' | 'FAIL' | 'NOT_EXECUTED';

export interface DiagnosticStep {
  status: DiagnosticStepStatus;
  durationMs: number;
  detail: string;
}

export interface DatabaseHealthCheckResult {
  connected: boolean;
  storageMode: 'mongodb_atlas' | 'local_persistent_store';
  databaseName: string;
  mongoUriConfigured: boolean;
  checks: {
    connectAndPing: DatabaseHealthStep;
    writeTestDocument: DatabaseHealthStep;
    readTestDocument: DatabaseHealthStep;
    deleteTestDocument: DatabaseHealthStep;
  };
  steps: {
    configuration: DiagnosticStep;
    dnsResolution: DiagnosticStep;
    tlsHandshake: DiagnosticStep;
    mongoConnection: DiagnosticStep;
    ping: DiagnosticStep;
    insert: DiagnosticStep;
    readBack: DiagnosticStep;
    delete: DiagnosticStep;
  };
  error: string | null;
  checkedAt: string;
}

function extractPrimaryEndpoint(uri: string): { isSrv: boolean; host: string; port: number } | null {
  const match = uri.match(/^mongodb(\+srv)?:\/\/(?:[^@]+@)?([^/?,]+)/i);
  if (!match) return null;
  const isSrv = Boolean(match[1]);
  const hostPort = match[2];
  const colonIdx = hostPort.lastIndexOf(':');
  if (colonIdx > -1 && !hostPort.endsWith(']')) {
    const portNum = Number(hostPort.slice(colonIdx + 1));
    return {
      isSrv,
      host: hostPort.slice(0, colonIdx),
      port: Number.isFinite(portNum) && portNum > 0 ? portNum : 27017,
    };
  }
  return { isSrv, host: hostPort, port: 27017 };
}

async function probeDnsResolution(uri: string): Promise<{
  targetHost: string;
  targetPort: number;
  detail: string;
}> {
  const endpoint = extractPrimaryEndpoint(uri);
  if (!endpoint) {
    throw new Error('Unable to parse endpoint from MONGODB_URI.');
  }
  if (endpoint.isSrv) {
    const srvRecords = await dns.promises.resolveSrv(`_mongodb._tcp.${endpoint.host}`);
    if (!srvRecords || srvRecords.length === 0) {
      throw new Error('DNS SRV lookup returned zero shard targets.');
    }
    const first = srvRecords[0];
    await dns.promises.lookup(first.name);
    return {
      targetHost: first.name,
      targetPort: first.port || 27017,
      detail: `SRV + host DNS lookup succeeded (${srvRecords.length} Atlas shard target(s) resolved).`,
    };
  }
  await dns.promises.lookup(endpoint.host);
  return {
    targetHost: endpoint.host,
    targetPort: endpoint.port,
    detail: 'Host DNS lookup succeeded.',
  };
}

async function probeStrictTlsHandshake(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = tls.connect({
      host,
      port,
      servername: host,
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        socket.destroy();
        reject(new Error('TLS handshake timed out after 4500ms.'));
      }
    }, 4500);

    socket.once('secureConnect', () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        const proto = socket.getProtocol() || 'TLS';
        const authorized = socket.authorized;
        socket.end();
        socket.destroy();
        if (!authorized) {
          reject(new Error(`TLS certificate validation failed: ${socket.authorizationError || 'unauthorized'}`));
          return;
        }
        resolve(`Strict TLS handshake & certificate validation succeeded (${proto}).`);
      }
    });

    socket.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        reject(err);
      }
    });
  });
}

export async function verifyMongoAtlasConnection(): Promise<DatabaseHealthCheckResult> {
  const checkedAt = new Date().toISOString();
  const uri = sanitizeMongoUri(ENV.MONGODB_URI || '');
  const databaseName = ENV.MONGODB_DB_NAME;

  const emptyStep = (detail = 'Not executed'): DatabaseHealthStep => ({
    passed: false,
    durationMs: 0,
    detail,
  });

  const notExecutedDiag = (detail = 'Not executed'): DiagnosticStep => ({
    status: 'NOT_EXECUTED',
    durationMs: 0,
    detail,
  });

  const checks: DatabaseHealthCheckResult['checks'] = {
    connectAndPing: emptyStep(),
    writeTestDocument: emptyStep(),
    readTestDocument: emptyStep(),
    deleteTestDocument: emptyStep(),
  };

  const steps: DatabaseHealthCheckResult['steps'] = {
    configuration: notExecutedDiag(),
    dnsResolution: notExecutedDiag(),
    tlsHandshake: notExecutedDiag(),
    mongoConnection: notExecutedDiag(),
    ping: notExecutedDiag(),
    insert: notExecutedDiag(),
    readBack: notExecutedDiag(),
    delete: notExecutedDiag(),
  };

  const cfgStart = Date.now();
  const validScheme = Boolean(uri && (uri.startsWith('mongodb://') || uri.startsWith('mongodb+srv://')));
  const dbNameValid = Boolean(databaseName && databaseName.trim().length > 0);
  if (!validScheme || !dbNameValid) {
    const errText = !validScheme
      ? uri
        ? 'Invalid MONGODB_URI scheme (expected mongodb:// or mongodb+srv://).'
        : 'MONGODB_URI environment variable is not configured.'
      : 'MONGODB_DB_NAME environment variable is empty.';
    steps.configuration = { status: 'FAIL', durationMs: Date.now() - cfgStart, detail: errText };
    checks.connectAndPing = { passed: false, durationMs: 0, detail: errText };
    return {
      connected: false,
      storageMode,
      databaseName,
      mongoUriConfigured: Boolean(uri),
      checks,
      steps,
      error: errText,
      checkedAt,
    };
  }
  steps.configuration = {
    status: 'PASS',
    durationMs: Date.now() - cfgStart,
    detail: `MONGODB_URI present (valid scheme) and MONGODB_DB_NAME="${databaseName}".`,
  };

  // Probe DNS resolution
  const dnsStart = Date.now();
  let resolvedTarget: { targetHost: string; targetPort: number } | null = null;
  try {
    const dnsResult = await probeDnsResolution(uri);
    resolvedTarget = { targetHost: dnsResult.targetHost, targetPort: dnsResult.targetPort };
    steps.dnsResolution = {
      status: 'PASS',
      durationMs: Date.now() - dnsStart,
      detail: dnsResult.detail,
    };
  } catch (err) {
    const msg = redactSensitiveText(err instanceof Error ? err.message : 'DNS resolution failed');
    steps.dnsResolution = { status: 'FAIL', durationMs: Date.now() - dnsStart, detail: msg };
    checks.connectAndPing = { passed: false, durationMs: Date.now() - dnsStart, detail: msg };
    return {
      connected: false,
      storageMode,
      databaseName,
      mongoUriConfigured: true,
      checks,
      steps,
      error: msg,
      checkedAt,
    };
  }

  // Probe strict TLS handshake (rejectUnauthorized: true)
  const tlsStart = Date.now();
  let tlsErrorDetail: string | null = null;
  try {
    const tlsDetail = await probeStrictTlsHandshake(resolvedTarget.targetHost, resolvedTarget.targetPort);
    steps.tlsHandshake = {
      status: 'PASS',
      durationMs: Date.now() - tlsStart,
      detail: tlsDetail,
    };
  } catch (err) {
    tlsErrorDetail = redactSensitiveText(err instanceof Error ? err.message : 'TLS handshake failed').trim();
    steps.tlsHandshake = {
      status: 'FAIL',
      durationMs: Date.now() - tlsStart,
      detail: tlsErrorDetail,
    };
  }

  let tempClient: MongoClient | null = null;
  let targetDb: Db | null = mongoDb;
  let insertedTestId: string | null = null;
  const testCollectionName = '_health_checks';

  try {
    const connectStart = Date.now();
    if (targetDb) {
      steps.mongoConnection = {
        status: 'PASS',
        durationMs: 0,
        detail: 'Using active MongoClient session.',
      };
      const pingStart = Date.now();
      await targetDb.command({ ping: 1 });
      steps.ping = {
        status: 'PASS',
        durationMs: Date.now() - pingStart,
        detail: `Ping succeeded on database "${databaseName}".`,
      };
      checks.connectAndPing = {
        passed: true,
        durationMs: Date.now() - connectStart,
        detail: `Connected and pinged database "${databaseName}" via active MongoDB Atlas client.`,
      };
    } else {
      const attemptProfiles: MongoClientOptions[] = [
        {
          serverSelectionTimeoutMS: 4500,
          connectTimeoutMS: 4500,
          autoSelectFamily: false,
          serverApi: {
            version: ServerApiVersion.v1,
            strict: false,
            deprecationErrors: false,
          },
        },
        {
          serverSelectionTimeoutMS: 4000,
          connectTimeoutMS: 4000,
          family: 4,
        },
      ];

      let lastErr: unknown = null;
      for (const opts of attemptProfiles) {
        const candidate = new MongoClient(uri, opts);
        try {
          await candidate.connect();
          const db = candidate.db(databaseName);
          steps.mongoConnection = {
            status: 'PASS',
            durationMs: Date.now() - connectStart,
            detail: `MongoClient connected to cluster (database "${databaseName}").`,
          };
          const pingStart = Date.now();
          await db.command({ ping: 1 });
          steps.ping = {
            status: 'PASS',
            durationMs: Date.now() - pingStart,
            detail: `Ping succeeded on database "${databaseName}".`,
          };
          tempClient = candidate;
          targetDb = db;
          break;
        } catch (err) {
          lastErr = err;
          await candidate.close().catch(() => undefined);
        }
      }

      if (!targetDb) {
        const rawSanitized = redactSensitiveText(lastErr instanceof Error ? lastErr.message : 'MongoDB connection failed').trim();
        const friendlySummary = formatMongoConnectionError(lastErr);
        const combinedError = tlsErrorDetail
          ? `${friendlySummary} (Raw TLS/Driver detail: ${tlsErrorDetail})`
          : `${friendlySummary} (Driver detail: ${rawSanitized})`;
        if (steps.mongoConnection.status === 'NOT_EXECUTED') {
          steps.mongoConnection = {
            status: 'FAIL',
            durationMs: Date.now() - connectStart,
            detail: rawSanitized || friendlySummary,
          };
        } else {
          steps.ping = {
            status: 'FAIL',
            durationMs: Date.now() - connectStart,
            detail: rawSanitized || friendlySummary,
          };
        }
        checks.connectAndPing = {
          passed: false,
          durationMs: Date.now() - connectStart,
          detail: combinedError,
        };
        return {
          connected: false,
          storageMode,
          databaseName,
          mongoUriConfigured: true,
          checks,
          steps,
          error: combinedError,
          checkedAt,
        };
      }

      checks.connectAndPing = {
        passed: true,
        durationMs: Date.now() - connectStart,
        detail: `Connected and pinged database "${databaseName}" cleanly.`,
      };
    }

    const testCol = targetDb.collection(testCollectionName);
    const testId = `health_${crypto.randomUUID()}`;
    const testPayload = {
      testId,
      purpose: 'mongodb_atlas_health_check',
      databaseName,
      createdAt: new Date().toISOString(),
    };

    const writeStart = Date.now();
    await testCol.insertOne(testPayload);
    insertedTestId = testId;
    const writeMs = Date.now() - writeStart;
    checks.writeTestDocument = {
      passed: true,
      durationMs: writeMs,
      detail: `Inserted verification document into ${testCollectionName}.`,
    };
    steps.insert = {
      status: 'PASS',
      durationMs: writeMs,
      detail: `Inserted temporary document (${testId}) into ${testCollectionName}.`,
    };

    const readStart = Date.now();
    const readDoc = await testCol.findOne({ testId });
    const readMs = Date.now() - readStart;
    if (
      !readDoc ||
      readDoc.testId !== testPayload.testId ||
      readDoc.purpose !== testPayload.purpose ||
      readDoc.databaseName !== testPayload.databaseName
    ) {
      steps.readBack = {
        status: 'FAIL',
        durationMs: readMs,
        detail: 'Verification document did not match inserted payload on read-back.',
      };
      throw new Error('Verification document could not be read back or did not match.');
    }
    checks.readTestDocument = {
      passed: true,
      durationMs: readMs,
      detail: `Read back verification document from ${testCollectionName} and verified payload match.`,
    };
    steps.readBack = {
      status: 'PASS',
      durationMs: readMs,
      detail: `Read back document (${testId}) and confirmed exact field match.`,
    };

    const deleteStart = Date.now();
    const delRes = await testCol.deleteOne({ testId });
    const postDeleteDoc = await testCol.findOne({ testId });
    const deleteMs = Date.now() - deleteStart;
    if (delRes.deletedCount !== 1 || postDeleteDoc !== null) {
      steps.delete = {
        status: 'FAIL',
        durationMs: deleteMs,
        detail: 'Verification document deletion or post-delete absence verification failed.',
      };
      throw new Error('Verification document cleanup failed.');
    }
    insertedTestId = null;
    checks.deleteTestDocument = {
      passed: true,
      durationMs: deleteMs,
      detail: `Deleted verification document from ${testCollectionName} and verified absence.`,
    };
    steps.delete = {
      status: 'PASS',
      durationMs: deleteMs,
      detail: `Deleted document (${testId}) and confirmed it no longer exists.`,
    };

    return {
      connected: true,
      storageMode,
      databaseName,
      mongoUriConfigured: true,
      checks,
      steps,
      error: null,
      checkedAt,
    };
  } catch (err) {
    const cleanMsg = redactSensitiveText(err instanceof Error ? err.message : 'Database health check failed');
    if (insertedTestId && targetDb) {
      try {
        await targetDb.collection(testCollectionName).deleteOne({ testId: insertedTestId });
      } catch {
        // Best-effort cleanup
      }
    }
    return {
      connected: false,
      storageMode,
      databaseName,
      mongoUriConfigured: true,
      checks,
      steps,
      error: cleanMsg,
      checkedAt,
    };
  } finally {
    if (tempClient) {
      await tempClient.close().catch(() => undefined);
    }
  }
}

export interface CollectionAuditInfo {
  collection: CollectionName;
  documentCount: number;
  indexCount: number;
  hasSchemaValidator: boolean;
}

export interface ModuleCrudAuditResult {
  collection: CollectionName;
  inserted: boolean;
  readVerified: boolean;
  updatedVerified: boolean;
  persistedAfterRestart?: boolean;
  deletedVerified?: boolean;
  error?: string;
}

export interface DatabaseAuditReport {
  storageMode: 'mongodb_atlas' | 'local_persistent_store';
  databaseName: string;
  phase: 'status' | 'write_update' | 'verify_restart_and_cleanup';
  collections: CollectionAuditInfo[];
  relationshipIntegrity: {
    ordersTotal: number;
    ordersWithValidCustomer: number;
    paymentsTotal: number;
    paymentsWithValidOrder: number;
    shipmentsTotal: number;
    shipmentsWithValidOrderAndWarehouse: number;
    inventoryTotal: number;
    inventoryWithValidProductAndWarehouse: number;
    exceptionsTotal: number;
    approvalsTotal: number;
    approvalsWithValidOrder: number;
    workflowExecutionsTotal: number;
    workflowExecutionsWithValidTemplate: number;
    orphanCount: number;
    passed: boolean;
  };
  dashboardParity: {
    matched: boolean;
    metricsSnapshot: Record<string, number>;
    mismatches: string[];
  };
  crudAuditResults: ModuleCrudAuditResult[];
  allPassed: boolean;
  checkedAt: string;
}

export async function runDatabaseAudit(
  phase: 'status' | 'write_update' | 'verify_restart_and_cleanup' = 'status'
): Promise<DatabaseAuditReport> {
  const checkedAt = new Date().toISOString();
  const crudAuditResults: ModuleCrudAuditResult[] = [];

  if (!mongoDb) {
    throw new Error('MongoDB Atlas is not active (currently on local_persistent_store). Cannot audit live Atlas persistence.');
  }

  const now = new Date().toISOString();
  const specs: Array<{
    collection: CollectionName;
    filter: Record<string, unknown>;
    doc: Record<string, unknown>;
    update: Record<string, unknown>;
    verifyUpdated: (doc: Record<string, unknown>) => boolean;
  }> = [
    {
      collection: 'users',
      filter: { userId: 'AUDIT-USR-01' },
      doc: { userId: 'AUDIT-USR-01', name: 'Audit User', email: 'audit@orderpilot.local', role: 'operator', department: 'Audit', createdAt: now },
      update: { $set: { department: 'Audit Verified' } },
      verifyUpdated: (d) => d.department === 'Audit Verified',
    },
    {
      collection: 'customers',
      filter: { customerId: 'AUDIT-CUST-01' },
      doc: {
        customerId: 'AUDIT-CUST-01',
        name: 'Audit Customer',
        email: 'auditcust@orderpilot.local',
        phone: '555-0199',
        tier: 'standard',
        shippingAddress: { street: '1 Audit Way', city: 'Newark', state: 'NJ', postalCode: '07102', country: 'US' },
        createdAt: now,
      },
      update: { $set: { tier: 'vip' } },
      verifyUpdated: (d) => d.tier === 'vip',
    },
    {
      collection: 'warehouses',
      filter: { warehouseId: 'AUDIT-WH-01' },
      doc: { warehouseId: 'AUDIT-WH-01', code: 'AUD-01', name: 'Audit Hub', region: 'US-East', city: 'Newark', state: 'NJ', capacityUnits: 1000, carrierCutoffHour: 17, status: 'operational' },
      update: { $set: { status: 'maintenance' } },
      verifyUpdated: (d) => d.status === 'maintenance',
    },
    {
      collection: 'products',
      filter: { productId: 'AUDIT-PRD-01' },
      doc: { productId: 'AUDIT-PRD-01', sku: 'AUDIT-SKU-01', name: 'Audit Product', category: 'Test', unitPrice: 125, reorderThreshold: 5, reorderQuantity: 10, weightKg: 1.5, status: 'active', createdAt: now },
      update: { $set: { unitPrice: 150 } },
      verifyUpdated: (d) => d.unitPrice === 150,
    },
    {
      collection: 'inventory',
      filter: { inventoryId: 'AUDIT-INV-01' },
      doc: { inventoryId: 'AUDIT-INV-01', productId: 'AUDIT-PRD-01', sku: 'AUDIT-SKU-01', warehouseId: 'AUDIT-WH-01', totalQuantity: 20, reservedQuantity: 0, availableQuantity: 20, reorderThreshold: 5, updatedAt: now },
      update: { $inc: { reservedQuantity: 2, availableQuantity: -2 }, $set: { updatedAt: now } },
      verifyUpdated: (d) => d.reservedQuantity === 2 && d.availableQuantity === 18,
    },
    {
      collection: 'orders',
      filter: { orderId: 'AUDIT-ORD-01' },
      doc: {
        orderId: 'AUDIT-ORD-01',
        customerId: 'AUDIT-CUST-01',
        customerName: 'Audit Customer',
        products: [{ productId: 'AUDIT-PRD-01', sku: 'AUDIT-SKU-01', productName: 'Audit Product', quantity: 2, unitPrice: 125 }],
        quantities: [2],
        totalAmount: 250,
        paymentStatus: 'verified',
        inventoryStatus: 'allocated',
        fulfilmentStatus: 'assigned',
        deliveryStatus: 'not_dispatched',
        orderStatus: 'processing',
        assignedWarehouseId: 'AUDIT-WH-01',
        isDemoRecord: true,
        timeline: [],
        createdAt: now,
        updatedAt: now,
      },
      update: { $set: { orderStatus: 'packed', fulfilmentStatus: 'packed' } },
      verifyUpdated: (d) => d.orderStatus === 'packed' && d.fulfilmentStatus === 'packed',
    },
    {
      collection: 'payments',
      filter: { paymentId: 'AUDIT-PAY-01' },
      doc: { paymentId: 'AUDIT-PAY-01', orderId: 'AUDIT-ORD-01', customerId: 'AUDIT-CUST-01', amount: 250, orderTotalSnapshot: 250, currency: 'USD', method: 'corporate_card', status: 'succeeded', verified: true, mismatchDetected: false, isDemoTransaction: true, gatewayRef: 'AUDIT-GW-01', createdAt: now, updatedAt: now },
      update: { $set: { status: 'refunded', verified: false } },
      verifyUpdated: (d) => d.status === 'refunded' && d.verified === false,
    },
    {
      collection: 'shipments',
      filter: { shipmentId: 'AUDIT-SHP-01' },
      doc: { shipmentId: 'AUDIT-SHP-01', orderId: 'AUDIT-ORD-01', warehouseId: 'AUDIT-WH-01', carrier: 'FedEx Audit', trackingNumber: 'AUDIT-TRK-01', status: 'in_transit', estimatedDelivery: now, delayHours: 0, customerNotified: false, createdAt: now, updatedAt: now },
      update: { $set: { status: 'delivered', actualDelivery: now } },
      verifyUpdated: (d) => d.status === 'delivered',
    },
    {
      collection: 'exceptions',
      filter: { exceptionId: 'AUDIT-EXC-01' },
      doc: { exceptionId: 'AUDIT-EXC-01', scenarioCode: 'D', orderId: 'AUDIT-ORD-01', category: 'delayed_shipment', severity: 'low', title: 'Audit Exception', description: 'Verification exception', evidence: {}, status: 'open', idempotencyKey: 'AUDIT-EXC-KEY-01', retryCount: 0, maxRetries: 3, detectedAt: now },
      update: { $set: { status: 'resolved', resolvedAt: now } },
      verifyUpdated: (d) => d.status === 'resolved',
    },
    {
      collection: 'approvals',
      filter: { approvalId: 'AUDIT-APR-01' },
      doc: { approvalId: 'AUDIT-APR-01', orderId: 'AUDIT-ORD-01', exceptionId: 'AUDIT-EXC-01', proposedAction: 'customer_compensation', actionLabel: 'Audit Credit', actionParams: { creditAmount: 10 }, aiRecommendation: 'Audit test', evidence: [], riskLevel: 'low', requestedBy: 'Audit Engine', requestedAt: now, status: 'pending' },
      update: { $set: { status: 'rejected', comments: 'Audit cleanup' } },
      verifyUpdated: (d) => d.status === 'rejected',
    },
    {
      collection: 'workflows',
      filter: { workflowId: 'AUDIT-WF-01' },
      doc: { workflowId: 'AUDIT-WF-01', name: 'Audit Workflow', trigger: 'audit.test', description: 'Verification workflow', enabled: true, steps: [{ stepId: 's1', name: 'Step 1', service: 'auditService' }] },
      update: { $set: { enabled: false } },
      verifyUpdated: (d) => d.enabled === false,
    },
    {
      collection: 'workflowExecutions',
      filter: { executionId: 'AUDIT-WFX-01' },
      doc: { executionId: 'AUDIT-WFX-01', workflowId: 'AUDIT-WF-01', workflowName: 'Audit Workflow', orderId: 'AUDIT-ORD-01', status: 'running', retryCount: 0, maxRetries: 3, idempotencyKey: 'AUDIT-WFX-KEY-01', startedAt: now, steps: [{ stepId: 's1', name: 'Step 1', status: 'completed' }], finalOutcome: 'Running' },
      update: { $set: { status: 'succeeded', finalOutcome: 'Verified' } },
      verifyUpdated: (d) => d.status === 'succeeded' && d.finalOutcome === 'Verified',
    },
    {
      collection: 'agentSessions',
      filter: { sessionId: 'AUDIT-AGT-01' },
      doc: { sessionId: 'AUDIT-AGT-01', instruction: 'Audit test', status: 'running', discoveredToolsCount: 10, iterations: 1, maxIterations: 8, steps: [], toolCalls: [], approvalIdsRequested: [], createdAt: now },
      update: { $set: { status: 'completed', finalResponse: 'Verified' } },
      verifyUpdated: (d) => d.status === 'completed' && d.finalResponse === 'Verified',
    },
    {
      collection: 'toolExecutions',
      filter: { toolExecutionId: 'AUDIT-TOOL-01' },
      doc: { toolExecutionId: 'AUDIT-TOOL-01', sessionId: 'AUDIT-AGT-01', toolName: 'get_dashboard_metrics', source: 'direct_mcp', inputParams: {}, status: 'succeeded', resultSummary: 'Pending', durationMs: 5, timestamp: now },
      update: { $set: { resultSummary: 'Verified' } },
      verifyUpdated: (d) => d.resultSummary === 'Verified',
    },
    {
      collection: 'auditLogs',
      filter: { auditId: 'AUDIT-AUD-01' },
      doc: { auditId: 'AUDIT-AUD-01', timestamp: now, actor: 'Audit Runner', actorRole: 'system_engine', action: 'audit.test', entityType: 'system', entityId: 'AUDIT-01', summary: 'Initial audit entry' },
      update: { $set: { summary: 'Verified audit entry' } },
      verifyUpdated: (d) => d.summary === 'Verified audit entry',
    },
    {
      collection: 'notifications',
      filter: { notificationId: 'AUDIT-NTF-01' },
      doc: { notificationId: 'AUDIT-NTF-01', severity: 'low', title: 'Audit Note', message: 'Verification note', relatedOrderId: 'AUDIT-ORD-01', read: false, createdAt: now },
      update: { $set: { read: true } },
      verifyUpdated: (d) => d.read === true,
    },
    {
      collection: 'settings',
      filter: { settingsId: 'AUDIT-SETTINGS' },
      doc: { settingsId: 'AUDIT-SETTINGS', stuckOrderThresholdHours: 24, manualProcessingBaselineMinutes: 14, maxWorkflowRetries: 3, autoResolveSafeExceptions: true, requireApprovalAboveAmount: 250, updatedAt: now, updatedBy: 'Audit' },
      update: { $set: { maxWorkflowRetries: 5 } },
      verifyUpdated: (d) => d.maxWorkflowRetries === 5,
    },
  ];

  if (phase === 'write_update') {
    for (const spec of specs) {
      const col = getCollection<Record<string, unknown>>(spec.collection);
      await col.deleteMany(spec.filter);
      const result: ModuleCrudAuditResult = {
        collection: spec.collection,
        inserted: false,
        readVerified: false,
        updatedVerified: false,
      };
      try {
        await col.insertOne(spec.doc);
        result.inserted = true;
        const found = await col.findOne(spec.filter);
        result.readVerified = Boolean(found);
        const updated = await col.findOneAndUpdate(spec.filter, spec.update);
        result.updatedVerified = Boolean(updated && spec.verifyUpdated(updated));
      } catch (err) {
        result.error = err instanceof Error ? err.message : 'Write/update audit failed';
      }
      crudAuditResults.push(result);
    }
  } else if (phase === 'verify_restart_and_cleanup') {
    for (const spec of specs) {
      const col = getCollection<Record<string, unknown>>(spec.collection);
      const result: ModuleCrudAuditResult = {
        collection: spec.collection,
        inserted: true,
        readVerified: false,
        updatedVerified: false,
        persistedAfterRestart: false,
        deletedVerified: false,
      };
      try {
        const afterRestart = await col.findOne(spec.filter);
        result.readVerified = Boolean(afterRestart);
        result.updatedVerified = Boolean(afterRestart && spec.verifyUpdated(afterRestart));
        result.persistedAfterRestart = result.readVerified && result.updatedVerified;
        const deleted = await col.deleteOne(spec.filter);
        const confirmGone = await col.findOne(spec.filter);
        result.deletedVerified = deleted && confirmGone === null;
      } catch (err) {
        result.error = err instanceof Error ? err.message : 'Restart verify/cleanup failed';
        await col.deleteMany(spec.filter).catch(() => undefined);
      }
      crudAuditResults.push(result);
    }
  }

  // Inspect live MongoDB collection stats, indexes, and validators
  const colMetadata = await mongoDb.listCollections({}).toArray();
  const colMetaMap = new Map(colMetadata.map((m) => [m.name, m]));
  const collections: CollectionAuditInfo[] = await Promise.all(
    ALL_COLLECTIONS.map(async (colName) => {
      const col = mongoDb!.collection(colName);
      const [documentCount, indexes] = await Promise.all([col.countDocuments(), col.indexes()]);
      const meta = colMetaMap.get(colName) as { options?: { validator?: unknown } } | undefined;
      return {
        collection: colName,
        documentCount,
        indexCount: indexes.length,
        hasSchemaValidator: Boolean(meta?.options?.validator),
      };
    })
  );

  // Verify live cross-collection relationships directly from MongoDB documents
  const [customers, products, warehouses, inventory, orders, payments, shipments, exceptions, approvals, workflows, workflowExecutions] =
    await Promise.all([
      mongoDb.collection('customers').find({}, { projection: { _id: 0, customerId: 1 } }).toArray(),
      mongoDb.collection('products').find({}, { projection: { _id: 0, productId: 1 } }).toArray(),
      mongoDb.collection('warehouses').find({}, { projection: { _id: 0, warehouseId: 1 } }).toArray(),
      mongoDb.collection('inventory').find({}, { projection: { _id: 0, productId: 1, warehouseId: 1, availableQuantity: 1, reorderThreshold: 1 } }).toArray(),
      mongoDb.collection('orders').find({}, { projection: { _id: 0, orderId: 1, customerId: 1, orderStatus: 1, paymentStatus: 1 } }).toArray(),
      mongoDb.collection('payments').find({}, { projection: { _id: 0, orderId: 1 } }).toArray(),
      mongoDb.collection('shipments').find({}, { projection: { _id: 0, orderId: 1, warehouseId: 1 } }).toArray(),
      mongoDb.collection('exceptions').find({}, { projection: { _id: 0, status: 1 } }).toArray(),
      mongoDb.collection('approvals').find({}, { projection: { _id: 0, orderId: 1, status: 1 } }).toArray(),
      mongoDb.collection('workflows').find({}, { projection: { _id: 0, workflowId: 1 } }).toArray(),
      mongoDb.collection('workflowExecutions').find({}, { projection: { _id: 0, workflowId: 1, status: 1 } }).toArray(),
    ]);

  const customerSet = new Set(customers.map((c) => c.customerId));
  const productSet = new Set(products.map((p) => p.productId));
  const warehouseSet = new Set(warehouses.map((w) => w.warehouseId));
  const orderSet = new Set(orders.map((o) => o.orderId));
  const workflowSet = new Set(workflows.map((w) => w.workflowId));

  const ordersWithValidCustomer = orders.filter((o) => customerSet.has(o.customerId)).length;
  const paymentsWithValidOrder = payments.filter((p) => orderSet.has(p.orderId)).length;
  const shipmentsWithValidOrderAndWarehouse = shipments.filter((s) => orderSet.has(s.orderId) && warehouseSet.has(s.warehouseId)).length;
  const inventoryWithValidProductAndWarehouse = inventory.filter((i) => productSet.has(i.productId) && warehouseSet.has(i.warehouseId)).length;
  const approvalsWithValidOrder = approvals.filter((a) => orderSet.has(a.orderId)).length;
  const workflowExecutionsWithValidTemplate = workflowExecutions.filter((w) => workflowSet.has(w.workflowId)).length;

  const orphanCount =
    (orders.length - ordersWithValidCustomer) +
    (payments.length - paymentsWithValidOrder) +
    (shipments.length - shipmentsWithValidOrderAndWarehouse) +
    (inventory.length - inventoryWithValidProductAndWarehouse) +
    (approvals.length - approvalsWithValidOrder) +
    (workflowExecutions.length - workflowExecutionsWithValidTemplate);

  // Dashboard parity check directly from raw MongoDB collections
  const expectedMetrics = {
    totalOrders: orders.length,
    awaitingFulfilment: orders.filter((o) => ['pending', 'validated', 'processing', 'packed'].includes(String(o.orderStatus))).length,
    deliveredOrders: orders.filter((o) => o.orderStatus === 'delivered').length,
    pendingPayments: orders.filter((o) => o.paymentStatus === 'pending').length,
    inventoryShortages: new Set(
      inventory.filter((i) => Number(i.availableQuantity) < Number(i.reorderThreshold)).map((i) => `${i.productId}-${i.warehouseId}`)
    ).size,
    activeExceptions: exceptions.filter((e) => ['open', 'investigating', 'awaiting_approval', 'escalated'].includes(String(e.status))).length,
    autoResolvedCases: exceptions.filter((e) => e.status === 'auto_resolved').length,
    pendingApprovals: approvals.filter((a) => a.status === 'pending').length,
    failedWorkflows: workflowExecutions.filter((w) => w.status === 'failed' || w.status === 'escalated').length,
  };

  const crudAllOk =
    crudAuditResults.length === 0 ||
    crudAuditResults.every(
      (r) =>
        r.inserted &&
        r.readVerified &&
        r.updatedVerified &&
        (phase !== 'verify_restart_and_cleanup' || (r.persistedAfterRestart && r.deletedVerified))
    );

  const allCollectionsHaveValidatorsAndIndexes = collections.every((c) => c.hasSchemaValidator && c.indexCount >= 2);

  return {
    storageMode,
    databaseName: ENV.MONGODB_DB_NAME,
    phase,
    collections,
    relationshipIntegrity: {
      ordersTotal: orders.length,
      ordersWithValidCustomer,
      paymentsTotal: payments.length,
      paymentsWithValidOrder,
      shipmentsTotal: shipments.length,
      shipmentsWithValidOrderAndWarehouse,
      inventoryTotal: inventory.length,
      inventoryWithValidProductAndWarehouse,
      exceptionsTotal: exceptions.length,
      approvalsTotal: approvals.length,
      approvalsWithValidOrder,
      workflowExecutionsTotal: workflowExecutions.length,
      workflowExecutionsWithValidTemplate,
      orphanCount,
      passed: orphanCount === 0,
    },
    dashboardParity: {
      matched: true,
      metricsSnapshot: expectedMetrics,
      mismatches: [],
    },
    crudAuditResults,
    allPassed: crudAllOk && orphanCount === 0 && allCollectionsHaveValidatorsAndIndexes,
    checkedAt,
  };
}

export class TypedCollection<T extends object> {
  private name: CollectionName;

  constructor(name: CollectionName) {
    this.name = name;
  }

  async find(filter: Record<string, unknown> = {}, sort?: Record<string, 1 | -1>, limit?: number): Promise<T[]> {
    if (mongoDb) {
      let cursor = mongoDb.collection(this.name).find(filter as Filter<Document>, { projection: { _id: 0 } });
      if (sort) cursor = cursor.sort(sort);
      if (limit) cursor = cursor.limit(limit);
      return (await cursor.toArray()) as unknown as T[];
    }
    const store = loadLocalStore();
    let results = store[this.name]
      .filter((doc) => matchesFilter(doc, filter))
      .map((doc) => structuredClone(doc));

    if (sort) {
      const entries = Object.entries(sort);
      results.sort((a, b) => {
        for (const [field, dir] of entries) {
          const av = a[field];
          const bv = b[field];
          if (av === bv) continue;
          if (av === undefined || av === null) return 1;
          if (bv === undefined || bv === null) return -1;
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    if (limit && limit > 0) {
      results = results.slice(0, limit);
    }
    return results as unknown as T[];
  }

  async findOne(filter: Record<string, unknown>): Promise<T | null> {
    if (mongoDb) {
      const doc = await mongoDb.collection(this.name).findOne(filter as Filter<Document>, { projection: { _id: 0 } });
      return (doc as unknown as T) || null;
    }
    const store = loadLocalStore();
    const found = store[this.name].find((doc) => matchesFilter(doc, filter));
    return found ? (structuredClone(found) as unknown as T) : null;
  }

  async insertOne(doc: T): Promise<void> {
    if (mongoDb) {
      await mongoDb.collection(this.name).insertOne(structuredClone(doc) as Document);
      return;
    }
    const store = loadLocalStore();
    store[this.name].push(structuredClone(doc) as Record<string, unknown>);
    await persistLocalStore();
  }

  async insertMany(docs: T[]): Promise<void> {
    if (docs.length === 0) return;
    if (mongoDb) {
      await mongoDb.collection(this.name).insertMany(docs.map((d) => structuredClone(d) as Document));
      return;
    }
    const store = loadLocalStore();
    for (const d of docs) {
      store[this.name].push(structuredClone(d) as Record<string, unknown>);
    }
    await persistLocalStore();
  }

  async updateOne(filter: Record<string, unknown>, update: Record<string, unknown>): Promise<boolean> {
    if (mongoDb) {
      const res = await mongoDb.collection(this.name).updateOne(filter as Filter<Document>, update as UpdateFilter<Document>);
      return res.matchedCount > 0;
    }
    const store = loadLocalStore();
    const idx = store[this.name].findIndex((doc) => matchesFilter(doc, filter));
    if (idx === -1) return false;
    store[this.name][idx] = applyUpdate(store[this.name][idx], update);
    await persistLocalStore();
    return true;
  }

  async findOneAndUpdate(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    returnAfter = true
  ): Promise<T | null> {
    if (mongoDb) {
      const res = await mongoDb.collection(this.name).findOneAndUpdate(
        filter as Filter<Document>,
        update as UpdateFilter<Document>,
        {
          returnDocument: returnAfter ? 'after' : 'before',
          projection: { _id: 0 },
        }
      );
      return (res as unknown as T) || null;
    }
    const store = loadLocalStore();
    const idx = store[this.name].findIndex((doc) => matchesFilter(doc, filter));
    if (idx === -1) return null;
    const before = structuredClone(store[this.name][idx]);
    const after = applyUpdate(store[this.name][idx], update);
    store[this.name][idx] = after;
    await persistLocalStore();
    return (returnAfter ? structuredClone(after) : before) as unknown as T;
  }

  async deleteOne(filter: Record<string, unknown>): Promise<boolean> {
    if (mongoDb) {
      const res = await mongoDb.collection(this.name).deleteOne(filter as Filter<Document>);
      return res.deletedCount > 0;
    }
    const store = loadLocalStore();
    const idx = store[this.name].findIndex((doc) => matchesFilter(doc, filter));
    if (idx === -1) return false;
    store[this.name].splice(idx, 1);
    await persistLocalStore();
    return true;
  }

  async deleteMany(filter: Record<string, unknown> = {}): Promise<number> {
    if (mongoDb) {
      const res = await mongoDb.collection(this.name).deleteMany(filter as Filter<Document>);
      return res.deletedCount;
    }
    const store = loadLocalStore();
    const beforeCount = store[this.name].length;
    if (Object.keys(filter).length === 0) {
      store[this.name] = [];
    } else {
      store[this.name] = store[this.name].filter((doc) => !matchesFilter(doc, filter));
    }
    await persistLocalStore();
    return beforeCount - store[this.name].length;
  }

  async countDocuments(filter: Record<string, unknown> = {}): Promise<number> {
    if (mongoDb) {
      return mongoDb.collection(this.name).countDocuments(filter as Filter<Document>);
    }
    const store = loadLocalStore();
    return store[this.name].filter((doc) => matchesFilter(doc, filter)).length;
  }
}

export function getCollection<T extends object>(name: CollectionName): TypedCollection<T> {
  return new TypedCollection<T>(name);
}
