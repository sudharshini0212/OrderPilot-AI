import { Router } from 'express';
import { z } from 'zod';
import type {
  AgentSessionRecord,
  AppNotification,
  ApprovalRequest,
  AuditLogEntry,
  Customer,
  OperationalException,
  OperationalSettings,
  OrderStatus,
  PaymentTransaction,
  Shipment,
  ToolExecutionLog,
  WorkflowExecution,
  WorkflowTemplate,
} from '../../shared/types.ts';
import { GeminiAgentError, runManualMcpInvestigation, runOrderPilotAgent } from '../agent/orderPilotAgent.ts';
import {
  getCollection,
  getStorageStatus,
  runDatabaseAudit,
  verifyMongoAtlasConnection,
} from '../db/connection.ts';
import { seedDatabase } from '../db/seed.ts';
import {
  callMcpTool,
  discoverMcpCapabilities,
  getMcpPrompt,
  invalidateOperationalContextCache,
  readMcpResource,
  verifyMcpConnectivity,
} from '../mcp/mcpClient.ts';
import { getAnalyticsReport, getDashboardSummary } from '../services/analyticsService.ts';
import { createApprovalRequest, decideApprovalRequest } from '../services/approvalService.ts';
import { getOperationalSettings, recordAuditLog } from '../services/auditService.ts';
import {
  checkAuthRateLimit,
  clearAuthFailures,
  getAuthConfig,
  issueSessionForRole,
  recordAuthFailure,
  requireAuth,
  requireNonDemoSession,
  requireRole,
  type AuthenticatedRequest,
} from '../services/authService.ts';
import { runEvaluationSuite } from '../services/evaluationService.ts';
import { detectOrderExceptions, resolveExceptionAutonomously } from '../services/exceptionEngine.ts';
import { createOrDispatchShipment, sendCustomerDeliveryNotice, updateShipmentStatus } from '../services/fulfilmentService.ts';
import {
  createProductWithInventory,
  getInventoryOverview,
  reserveInventoryForOrder,
  restockInventory,
  updateProduct,
} from '../services/inventoryService.ts';
import {
  cancelAndReleaseOrder,
  createOrder,
  getOrderDetails,
  searchOrders,
  transitionOrderStatus,
  updateOrderDetails,
} from '../services/orderService.ts';
import { recordDemoPayment, verifyPaymentForOrder } from '../services/paymentService.ts';
import { retryWorkflowExecution, runWorkflowForOrder } from '../services/workflowService.ts';

export const apiRouter = Router();

// Public health & auth session endpoints
apiRouter.get('/health', async (_req, res) => {
  res.json({
    status: 'operational',
    storage: getStorageStatus(),
    timestamp: new Date().toISOString(),
  });
});

apiRouter.get('/health/db', async (_req, res) => {
  const result = await verifyMongoAtlasConnection();
  res.status(result.connected ? 200 : 503).json({
    status: result.connected ? 'connected' : 'disconnected',
    ...result,
  });
});

apiRouter.get('/health/db/audit', async (req, res) => {
  const phaseParam = typeof req.query.phase === 'string' ? req.query.phase : 'status';
  const phase =
    phaseParam === 'write_update' || phaseParam === 'verify_restart_and_cleanup' ? phaseParam : 'status';
  try {
    const audit = await runDatabaseAudit(phase);
    const summary = await getDashboardSummary();
    const mismatches: string[] = [];
    for (const [key, expectedVal] of Object.entries(audit.dashboardParity.metricsSnapshot)) {
      const actualVal = (summary.metrics as Record<string, number>)[key];
      if (actualVal !== expectedVal) {
        mismatches.push(`${key}: dashboard=${actualVal} vs mongodb=${expectedVal}`);
      }
    }
    audit.dashboardParity.matched = mismatches.length === 0;
    audit.dashboardParity.mismatches = mismatches;
    audit.allPassed = audit.allPassed && audit.dashboardParity.matched;
    res.status(audit.allPassed ? 200 : 500).json(audit);
  } catch (err) {
    res.status(503).json({
      allPassed: false,
      error: err instanceof Error ? err.message : 'Database audit failed',
    });
  }
});

apiRouter.get('/auth/config', (_req, res) => {
  res.json(getAuthConfig());
});

apiRouter.post('/auth/session', async (req, res) => {
  const parsed = z
    .object({
      role: z.enum(['admin', 'operator']).default('admin'),
      passcode: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid session request.' });
    return;
  }

  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
  const rateKey = `${clientIp}:${parsed.data.role}`;
  const rate = checkAuthRateLimit(rateKey);
  if (!rate.allowed) {
    res.status(429).json({
      error: `Too many failed authentication attempts. Retry in ${rate.retryAfterSeconds || 60}s.`,
    });
    return;
  }

  const result = await issueSessionForRole(parsed.data.role, parsed.data.passcode);
  if ('error' in result) {
    if (result.status === 403) {
      recordAuthFailure(rateKey);
    }
    res.status(result.status).json({ error: result.error });
    return;
  }

  clearAuthFailures(rateKey);
  res.json(result);
});

apiRouter.get('/auth/session', requireAuth, (req: AuthenticatedRequest, res) => {
  res.json({
    authenticated: true,
    user: req.user
      ? {
          userId: req.user.userId,
          name: req.user.name,
          email: req.user.email,
          role: req.user.role,
          isDemoSession: req.user.isDemoSession,
          expiresAt: new Date(req.user.exp).toISOString(),
        }
      : null,
  });
});

apiRouter.post('/auth/credentials', requireAuth, requireNonDemoSession, requireRole('admin'), (_req, res) => {
  res.status(403).json({
    error: 'Credentials are managed exclusively via server environment configuration.',
  });
});

// Protect all operational endpoints with verified Bearer session
apiRouter.use(requireAuth);

// Dashboard
apiRouter.get('/dashboard', async (_req, res) => {
  try {
    const summary = await getDashboardSummary();
    res.json(summary);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to load dashboard' });
  }
});

// Global Search
apiRouter.get('/search', async (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  if (!q) {
    res.json({ orders: [], products: [], exceptions: [] });
    return;
  }
  const [orders, inv, exceptions] = await Promise.all([
    searchOrders({ query: q, limit: 6 }),
    getInventoryOverview(),
    getCollection<OperationalException>('exceptions').find({}, { detectedAt: -1 }),
  ]);
  const matchedProducts = inv.summary
    .filter((i) => i.product.name.toLowerCase().includes(q) || i.product.sku.toLowerCase().includes(q))
    .slice(0, 5);
  const matchedExceptions = exceptions
    .filter(
      (e) =>
        e.exceptionId.toLowerCase().includes(q) ||
        e.title.toLowerCase().includes(q) ||
        (e.orderId && e.orderId.toLowerCase().includes(q))
    )
    .slice(0, 5);
  res.json({ orders, products: matchedProducts, exceptions: matchedExceptions });
});

// Notifications
apiRouter.get('/notifications', async (_req, res) => {
  const notes = await getCollection<AppNotification>('notifications').find({}, { createdAt: -1 }, 25);
  res.json({ notifications: notes });
});

apiRouter.post('/notifications/:id/read', async (req, res) => {
  await getCollection<AppNotification>('notifications').updateOne(
    { notificationId: req.params.id },
    { $set: { read: true } }
  );
  res.json({ ok: true });
});

// Customers
apiRouter.get('/customers', async (_req, res) => {
  const customers = await getCollection<Customer>('customers').find({}, { name: 1 });
  res.json({ customers });
});

apiRouter.post('/customers', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      name: z.string().min(2),
      email: z.string().email(),
      phone: z.string().min(4),
      tier: z.enum(['standard', 'enterprise', 'vip']).default('standard'),
      shippingAddress: z.object({
        street: z.string().min(2),
        city: z.string().min(2),
        state: z.string().min(2),
        postalCode: z.string().min(3),
        country: z.string().default('US'),
      }),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid customer payload' });
    return;
  }
  try {
    const col = getCollection<Customer>('customers');
    const existing = await col.find({});
    const maxCustSeq = existing.reduce((max, c) => {
      const n = Number(c.customerId.replace(/^CUST-/i, ''));
      return Number.isFinite(n) && n > max ? n : max;
    }, 100);
    const customer: Customer = {
      customerId: `CUST-${maxCustSeq + 1}`,
      ...parsed.data,
      createdAt: new Date().toISOString(),
    };
    await col.insertOne(customer);
    await recordAuditLog({
      actor: req.user?.name || 'Operator',
      actorRole: 'operator',
      action: 'customer.created',
      entityType: 'order',
      entityId: customer.customerId,
      summary: `Created customer ${customer.name} (${customer.customerId})`,
    });
    res.status(201).json({ customer });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create customer' });
  }
});

// Orders
apiRouter.get('/orders', async (req, res) => {
  const orders = await searchOrders({
    query: typeof req.query.q === 'string' ? req.query.q : undefined,
    orderStatus: typeof req.query.orderStatus === 'string' ? req.query.orderStatus : undefined,
    paymentStatus: typeof req.query.paymentStatus === 'string' ? req.query.paymentStatus : undefined,
  });
  res.json({ orders });
});

apiRouter.get('/orders/:orderId', async (req, res) => {
  const details = await getOrderDetails(req.params.orderId);
  if (!details) {
    res.status(404).json({ error: `Order ${req.params.orderId} not found.` });
    return;
  }
  res.json(details);
});

apiRouter.post('/orders', async (req: AuthenticatedRequest, res) => {
  const schema = z.object({
    customerId: z.string().min(1),
    items: z
      .array(
        z.object({
          productId: z.string().min(1),
          quantity: z.number().int().positive().max(500),
        })
      )
      .min(1),
    warehouseId: z.string().optional(),
    idempotencyKey: z.string().optional(),
    paymentBehavior: z.enum(['succeeded', 'pending', 'failed']).optional(),
    notes: z.string().optional(),
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid order payload' });
    return;
  }
  try {
    const result = await createOrder({
      ...parsed.data,
      actor: req.user?.name || 'Operator',
    });
    if (result.duplicateDetected && !result.idempotentReplay) {
      await detectOrderExceptions(result.order.orderId);
    }
    invalidateOperationalContextCache();
    res.status(result.idempotentReplay ? 200 : 201).json(result);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create order' });
  }
});

apiRouter.post('/orders/:orderId/transition', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      targetStatus: z.enum([
        'pending',
        'validated',
        'processing',
        'packed',
        'shipped',
        'delivered',
        'exception',
        'cancelled',
      ]),
      reason: z.string().optional(),
    })
    .safeParse(req.body);

  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid status transition payload.' });
    return;
  }

  const result = await transitionOrderStatus({
    orderId: req.params.orderId,
    targetStatus: parsed.data.targetStatus as OrderStatus,
    actor: req.user?.name || 'Operator',
    reason: parsed.data.reason,
  });
  if (!result.success) {
    res.status(400).json({ error: result.message });
    return;
  }
  invalidateOperationalContextCache();
  res.json(result);
});

apiRouter.patch('/orders/:orderId', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      notes: z.string().optional(),
      assignedWarehouseId: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid order update payload.' });
    return;
  }
  const result = await updateOrderDetails({
    orderId: req.params.orderId,
    ...parsed.data,
    actor: req.user?.name || 'Operator',
  });
  res.status(result.success ? 200 : 404).json(result);
});

apiRouter.delete('/orders/:orderId', requireRole('admin'), async (req: AuthenticatedRequest, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
  const result = await cancelAndReleaseOrder({
    orderId: req.params.orderId,
    reason,
    actor: req.user?.name || 'Admin',
  });
  if (result.success) invalidateOperationalContextCache();
  res.status(result.success ? 200 : 400).json(result);
});

// Inventory & Products
apiRouter.get('/inventory', async (_req, res) => {
  const data = await getInventoryOverview();
  res.json(data);
});

apiRouter.post('/products', requireRole('admin'), async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      sku: z.string().min(3),
      name: z.string().min(2),
      category: z.string().min(2),
      unitPrice: z.number().positive(),
      reorderThreshold: z.number().int().min(1).max(1000),
      reorderQuantity: z.number().int().min(1).max(5000),
      weightKg: z.number().positive().default(1.0),
      initialStockPerWarehouse: z.number().int().min(0).max(5000).default(25),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message || 'Invalid product payload' });
    return;
  }
  try {
    const out = await createProductWithInventory({
      ...parsed.data,
      actor: req.user?.name || 'Admin',
    });
    res.status(201).json(out);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to create product' });
  }
});

apiRouter.patch('/products/:productId', requireRole('admin'), async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      unitPrice: z.number().positive().optional(),
      reorderThreshold: z.number().int().min(1).max(1000).optional(),
      reorderQuantity: z.number().int().min(1).max(5000).optional(),
      status: z.enum(['active', 'discontinued']).optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid product update payload.' });
    return;
  }
  const updated = await updateProduct({
    productId: req.params.productId,
    ...parsed.data,
    actor: req.user?.name || 'Admin',
  });
  if (!updated) {
    res.status(404).json({ error: `Product ${req.params.productId} not found.` });
    return;
  }
  res.json({ product: updated });
});

apiRouter.post('/inventory/reserve', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      orderId: z.string().min(1),
      warehouseId: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'orderId is required.' });
    return;
  }
  const result = await reserveInventoryForOrder({
    orderId: parsed.data.orderId,
    warehouseId: parsed.data.warehouseId,
    actor: req.user?.name || 'Operator',
  });
  if (result.success) invalidateOperationalContextCache();
  res.status(result.success ? 200 : 409).json(result);
});

apiRouter.post('/inventory/restock', requireRole('admin'), async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      productId: z.string().min(1),
      warehouseId: z.string().min(1),
      quantity: z.number().int().positive().max(5000),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid restock payload.' });
    return;
  }
  const result = await restockInventory({
    ...parsed.data,
    actor: req.user?.name || 'Admin',
  });
  if (result.success) invalidateOperationalContextCache();
  res.status(result.success ? 200 : 400).json(result);
});

// Payments (Demo)
apiRouter.get('/payments', async (_req, res) => {
  const payments = await getCollection<PaymentTransaction>('payments').find({}, { createdAt: -1 });
  res.json({ payments });
});

apiRouter.post('/payments', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      orderId: z.string().min(1),
      method: z.enum(['corporate_card', 'ach_transfer', 'wire_demo', 'wallet_demo']).default('corporate_card'),
      status: z.enum(['succeeded', 'failed']).default('succeeded'),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid payment payload.' });
    return;
  }
  const result = await recordDemoPayment({
    ...parsed.data,
    actor: req.user?.name || 'Operator',
  });
  if (result.success) invalidateOperationalContextCache();
  res.status(result.success ? 201 : 400).json(result);
});

apiRouter.post('/payments/:orderId/verify', async (req: AuthenticatedRequest, res) => {
  const syncIfSafe = Boolean(req.body?.syncIfSafe);
  const result = await verifyPaymentForOrder({
    orderId: req.params.orderId,
    syncIfSafe,
    actor: req.user?.name || 'Operator',
  });
  if ('error' in result) {
    res.status(404).json(result);
    return;
  }
  invalidateOperationalContextCache();
  res.json(result);
});

apiRouter.post('/payments/:orderId/request-refund', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      paymentId: z.string().min(1),
      refundAmount: z.number().positive(),
      reason: z.string().min(3),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Valid paymentId, refundAmount, and reason are required.' });
    return;
  }
  const out = await createApprovalRequest({
    orderId: req.params.orderId,
    proposedAction: 'issue_refund',
    actionLabel: `Issue Demo Refund ($${parsed.data.refundAmount}) for ${req.params.orderId}`,
    actionParams: {
      orderId: req.params.orderId,
      paymentId: parsed.data.paymentId,
      refundAmount: parsed.data.refundAmount,
      reason: parsed.data.reason,
    },
    aiRecommendation: `Refund requested by ${req.user?.name}: ${parsed.data.reason}`,
    evidence: [`Payment ID: ${parsed.data.paymentId}`, `Amount: $${parsed.data.refundAmount}`],
    riskLevel: parsed.data.refundAmount >= 500 ? 'high' : 'medium',
    requestedBy: req.user?.name || 'Operator',
  });
  res.json(out);
});

// Fulfilment & Shipments
apiRouter.get('/shipments', async (_req, res) => {
  const shipments = await getCollection<Shipment>('shipments').find({}, { createdAt: -1 });
  res.json({ shipments });
});

apiRouter.post('/shipments', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      orderId: z.string().min(1),
      warehouseId: z.string().optional(),
      carrier: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'orderId is required.' });
    return;
  }
  const result = await createOrDispatchShipment({
    ...parsed.data,
    actor: req.user?.name || 'Operator',
  });
  if (result.success) invalidateOperationalContextCache();
  res.status(result.success ? 201 : 400).json(result);
});

apiRouter.post('/shipments/:orderId/notify', async (req: AuthenticatedRequest, res) => {
  const result = await sendCustomerDeliveryNotice({
    orderId: req.params.orderId,
    message: typeof req.body?.message === 'string' ? req.body.message : undefined,
    actor: req.user?.name || 'Operator',
  });
  res.status(result.success ? 200 : 404).json(result);
});

apiRouter.patch('/shipments/:shipmentId/status', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      status: z.enum(['not_dispatched', 'in_transit', 'delayed', 'failed_delivery', 'delivered']),
      delayHours: z.number().int().min(0).max(500).optional(),
      failureReason: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid shipment status update payload.' });
    return;
  }
  const result = await updateShipmentStatus({
    shipmentId: req.params.shipmentId,
    ...parsed.data,
    actor: req.user?.name || 'Operator',
  });
  if (result.success) invalidateOperationalContextCache();
  res.status(result.success ? 200 : 404).json(result);
});

// Exceptions Engine
apiRouter.get('/exceptions', async (_req, res) => {
  const exceptions = await getCollection<OperationalException>('exceptions').find({}, { detectedAt: -1 });
  res.json({ exceptions });
});

apiRouter.post('/exceptions/scan', async (req, res) => {
  const orderId = typeof req.body?.orderId === 'string' ? req.body.orderId : undefined;
  const result = await detectOrderExceptions(orderId);
  invalidateOperationalContextCache();
  res.json(result);
});

apiRouter.post('/exceptions/:exceptionId/resolve', async (req: AuthenticatedRequest, res) => {
  const result = await resolveExceptionAutonomously({
    exceptionId: req.params.exceptionId,
    actor: req.user?.name || 'Operator',
  });
  if (result.success) invalidateOperationalContextCache();
  res.status(result.success ? 200 : 404).json(result);
});

// Human Approval Centre (Admin-enforced decisions!)
apiRouter.get('/approvals', async (_req, res) => {
  const approvals = await getCollection<ApprovalRequest>('approvals').find({}, { requestedAt: -1 });
  res.json({ approvals });
});

apiRouter.post('/approvals/:approvalId/decide', requireRole('admin'), async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      decision: z.enum(['approved', 'rejected']),
      comments: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Decision must be approved or rejected.' });
    return;
  }
  const result = await decideApprovalRequest({
    approvalId: req.params.approvalId,
    decision: parsed.data.decision,
    decidedBy: `${req.user?.name || 'Admin'} (Admin)`,
    comments: parsed.data.comments,
  });
  if (result.success) invalidateOperationalContextCache();
  res.status(result.success ? 200 : 400).json(result);
});

// Automation Workflows
apiRouter.get('/workflows', async (_req, res) => {
  const [templates, executions] = await Promise.all([
    getCollection<WorkflowTemplate>('workflows').find({}, { workflowId: 1 }),
    getCollection<WorkflowExecution>('workflowExecutions').find({}, { startedAt: -1 }),
  ]);
  res.json({ templates, executions });
});

apiRouter.post('/workflows/run', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      workflowId: z.string().min(1),
      orderId: z.string().optional(),
      idempotencyKey: z.string().optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'workflowId is required.' });
    return;
  }
  try {
    const execution = await runWorkflowForOrder({
      workflowId: parsed.data.workflowId,
      orderId: parsed.data.orderId,
      idempotencyKey: parsed.data.idempotencyKey,
      actor: req.user?.name || 'Operator',
    });
    invalidateOperationalContextCache();
    res.status(201).json({ execution });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to run workflow' });
  }
});

apiRouter.post('/workflows/executions/:executionId/retry', async (req: AuthenticatedRequest, res) => {
  const result = await retryWorkflowExecution({
    executionId: req.params.executionId,
    actor: req.user?.name || 'Operator',
  });
  res.json(result);
});

// MCP Discovery, Resource Reader, Prompt Getter, & Activity Logs
apiRouter.get('/mcp/capabilities', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === 'true';
    const caps = await discoverMcpCapabilities({ forceRefresh });
    const logs = await getCollection<ToolExecutionLog>('toolExecutions').find({}, { timestamp: -1 }, 40);
    res.json({ ...caps, recentExecutions: logs });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to connect to MCP Server' });
  }
});

apiRouter.post('/mcp/tools/call', async (req, res) => {
  const parsed = z
    .object({
      toolName: z.string().min(1),
      args: z.record(z.string(), z.unknown()).default({}),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'toolName is required.' });
    return;
  }
  const result = await callMcpTool({
    toolName: parsed.data.toolName,
    args: parsed.data.args,
    source: 'direct_mcp',
  });
  res.json(result);
});

apiRouter.get('/mcp/resource', async (req, res) => {
  const uri = typeof req.query.uri === 'string' ? req.query.uri : '';
  if (!uri) {
    res.status(400).json({ error: 'uri query param is required.' });
    return;
  }
  try {
    const data = await readMcpResource(uri);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to read MCP resource' });
  }
});

apiRouter.post('/mcp/prompt', async (req, res) => {
  const parsed = z
    .object({
      name: z.string().min(1),
      args: z.record(z.string(), z.string()).default({}),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Prompt name is required.' });
    return;
  }
  try {
    const data = await getMcpPrompt(parsed.data.name, parsed.data.args);
    res.json(data);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : 'Failed to load MCP prompt' });
  }
});

apiRouter.post('/mcp/verify', async (_req, res) => {
  try {
    const report = await verifyMcpConnectivity();
    res.json(report);
  } catch (err) {
    res.status(502).json({
      verified: false,
      error: err instanceof Error ? err.message : 'MCP connectivity verification failed',
    });
  }
});

// Gemini AI Agent Operations
apiRouter.get('/agent/sessions', async (_req, res) => {
  const [sessions, toolLogs] = await Promise.all([
    getCollection<AgentSessionRecord>('agentSessions').find({}, { createdAt: -1 }, 20),
    getCollection<ToolExecutionLog>('toolExecutions').find({}, { timestamp: -1 }, 40),
  ]);
  res.json({ sessions, toolExecutions: toolLogs });
});

apiRouter.post('/agent/run', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      instruction: z.string().min(3).max(2000),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Please provide a valid operational instruction.' });
    return;
  }
  try {
    const session = await runOrderPilotAgent({
      instruction: parsed.data.instruction,
      actor: req.user?.name || 'Operator',
    });
    res.json({ session });
  } catch (err) {
    if (err instanceof GeminiAgentError) {
      res.status(err.statusCode).json({
        error: err.message,
        errorCode: err.errorCode,
        retryAfterSeconds: err.retryAfterSeconds,
        canUseManualFallback: err.canUseManualFallback,
        detectedOrderIds: err.detectedOrderIds,
        session: err.session,
      });
      return;
    }
    const message = err instanceof Error ? err.message : 'Agent execution failed';
    res.status(502).json({ error: message, canUseManualFallback: true });
  }
});

apiRouter.post('/agent/manual-investigate', async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      instruction: z.string().min(3).max(2000),
      orderId: z.string().max(40).optional(),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Please provide a valid instruction or orderId for manual MCP inspection.' });
    return;
  }
  try {
    const investigation = await runManualMcpInvestigation({
      instruction: parsed.data.instruction,
      orderId: parsed.data.orderId,
      actor: req.user?.name || 'Operator',
    });
    res.json({ investigation });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : 'Manual MCP investigation failed',
    });
  }
});

// Analytics & Evaluation
apiRouter.get('/analytics', async (req, res) => {
  const report = await getAnalyticsReport({
    status: typeof req.query.status === 'string' ? req.query.status : undefined,
    category: typeof req.query.category === 'string' ? req.query.category : undefined,
    baselineMinutes: req.query.baselineMinutes ? Number(req.query.baselineMinutes) : undefined,
  });
  res.json(report);
});

apiRouter.post('/evaluation/run', async (_req, res) => {
  const summary = await runEvaluationSuite();
  res.json(summary);
});

// Audit Logs
apiRouter.get('/audit-logs', async (req, res) => {
  const logs = await getCollection<AuditLogEntry>('auditLogs').find({}, { timestamp: -1 }, 120);
  const entityType = typeof req.query.entityType === 'string' ? req.query.entityType : 'all';
  const filtered = entityType === 'all' ? logs : logs.filter((l) => l.entityType === entityType);
  res.json({ auditLogs: filtered });
});

// Settings & Admin Re-Seed
apiRouter.get('/settings', async (_req, res) => {
  const settings = await getOperationalSettings();
  res.json({ settings, storage: getStorageStatus() });
});

apiRouter.put('/settings', requireRole('admin'), async (req: AuthenticatedRequest, res) => {
  const parsed = z
    .object({
      stuckOrderThresholdHours: z.number().min(1).max(168),
      manualProcessingBaselineMinutes: z.number().min(1).max(120),
      maxWorkflowRetries: z.number().int().min(1).max(10),
      autoResolveSafeExceptions: z.boolean(),
      requireApprovalAboveAmount: z.number().min(0).max(100000),
    })
    .safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Invalid settings parameters.' });
    return;
  }

  try {
    const updated = await getCollection<OperationalSettings>('settings').findOneAndUpdate(
      { settingsId: 'DEFAULT' },
      {
        $set: {
          ...parsed.data,
          updatedAt: new Date().toISOString(),
          updatedBy: req.user?.name || 'Admin',
        },
      }
    );
    await recordAuditLog({
      actor: req.user?.name || 'Admin',
      actorRole: 'admin',
      action: 'settings.updated',
      entityType: 'settings',
      entityId: 'DEFAULT',
      summary: `Updated operational thresholds (stuck=${parsed.data.stuckOrderThresholdHours}h, baseline=${parsed.data.manualProcessingBaselineMinutes}m)`,
    });
    res.json({ settings: updated });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to update settings' });
  }
});

apiRouter.post('/admin/seed', requireRole('admin'), async (req: AuthenticatedRequest, res) => {
  try {
    const result = await seedDatabase(true);
    invalidateOperationalContextCache();
    await recordAuditLog({
      actor: req.user?.name || 'Admin',
      actorRole: 'admin',
      action: 'system.demo_seeded',
      entityType: 'system',
      entityId: 'SEED-DATA',
      summary: `Administrator reset and seeded ${result.counts.orders} demo orders and operational records`,
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : 'Failed to seed database' });
  }
});
