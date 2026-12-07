import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import type {
  AgentSessionRecord,
  Customer,
  OperationalException,
  OperationalSettings,
  Order,
  PaymentTransaction,
  Product,
} from '../../shared/types.ts';
import {
  GeminiAgentError,
  classifyGeminiError,
  runManualMcpInvestigation,
  runOrderPilotAgent,
  type GenerateContentFn,
} from '../agent/orderPilotAgent.ts';
import { ENV } from '../config/env.ts';
import { getCollection } from '../db/connection.ts';
import {
  callMcpTool,
  discoverMcpCapabilities,
  invalidateMcpCaches,
  readMcpResource,
  resetMcpClient,
} from '../mcp/mcpClient.ts';
import { handleMcpHttpRequest } from '../mcp/mcpServer.ts';

const STORE_FILE = path.resolve(process.cwd(), '.data', 'orderpilot_store.json');
let storeSnapshot: string | null = null;
let storeExistedBefore = false;
let originalPort = ENV.PORT;
let mcpServer: http.Server | null = null;

describe('OrderPilot Gemini Quota Efficiency & Manual MCP Fallback', () => {
  before(async () => {
    storeExistedBefore = fs.existsSync(STORE_FILE);
    if (storeExistedBefore) {
      storeSnapshot = fs.readFileSync(STORE_FILE, 'utf-8');
    }

    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.all('/mcp', handleMcpHttpRequest);

    await new Promise<void>((resolve) => {
      mcpServer = app.listen(0, '127.0.0.1', () => {
        const addr = mcpServer!.address();
        if (addr && typeof addr === 'object') {
          ENV.PORT = addr.port;
        }
        resolve();
      });
    });

    resetMcpClient();

    const now = new Date().toISOString();
    await getCollection<OperationalSettings>('settings').deleteMany({ settingsId: 'DEFAULT' });
    await getCollection<OperationalSettings>('settings').insertOne({
      settingsId: 'DEFAULT',
      stuckOrderThresholdHours: 24,
      manualProcessingBaselineMinutes: 14,
      maxWorkflowRetries: 3,
      autoResolveSafeExceptions: true,
      requireApprovalAboveAmount: 250,
      updatedAt: now,
      updatedBy: 'Test Setup',
    });

    await getCollection<Customer>('customers').deleteMany({ customerId: 'CUST-101' });
    await getCollection<Customer>('customers').insertOne({
      customerId: 'CUST-101',
      name: 'Apex Retail Group',
      email: 'ops@apexretail.test',
      phone: '555-0101',
      tier: 'enterprise',
      shippingAddress: {
        street: '100 Market St',
        city: 'Newark',
        state: 'NJ',
        postalCode: '07102',
        country: 'US',
      },
      createdAt: now,
    });

    await getCollection<Product>('products').deleteMany({ productId: 'PRD-01' });
    await getCollection<Product>('products').insertOne({
      productId: 'PRD-01',
      sku: 'SKU-PRO-HUB',
      name: 'Pro Studio Hub',
      category: 'Hardware',
      unitPrice: 120,
      reorderThreshold: 5,
      reorderQuantity: 25,
      weightKg: 1.2,
      status: 'active',
      createdAt: now,
    });

    await getCollection<Order>('orders').deleteMany({ orderId: 'ORD1025' });
    await getCollection<Order>('orders').insertOne({
      orderId: 'ORD1025',
      customerId: 'CUST-101',
      customerName: 'Apex Retail Group',
      products: [
        {
          productId: 'PRD-01',
          sku: 'SKU-PRO-HUB',
          productName: 'Pro Studio Hub',
          quantity: 2,
          unitPrice: 120,
        },
      ],
      quantities: [2],
      totalAmount: 240,
      paymentStatus: 'pending',
      inventoryStatus: 'unallocated',
      fulfilmentStatus: 'awaiting',
      deliveryStatus: 'not_dispatched',
      orderStatus: 'pending',
      assignedWarehouseId: 'WH-EAST',
      isDemoRecord: true,
      timeline: [],
      createdAt: now,
      updatedAt: now,
    });

    await getCollection<PaymentTransaction>('payments').deleteMany({ orderId: 'ORD1025' });
    await getCollection<PaymentTransaction>('payments').insertOne({
      paymentId: 'PAY-1025-1',
      orderId: 'ORD1025',
      customerId: 'CUST-101',
      amount: 240,
      orderTotalSnapshot: 240,
      currency: 'USD',
      method: 'corporate_card',
      status: 'succeeded',
      verified: true,
      mismatchDetected: false,
      isDemoTransaction: true,
      gatewayRef: 'GW-1025-SAFE',
      createdAt: now,
      updatedAt: now,
    });

    await getCollection<OperationalException>('exceptions').deleteMany({ orderId: 'ORD1025' });
    await getCollection<OperationalException>('exceptions').insertOne({
      exceptionId: 'EXC-TEST-1025',
      scenarioCode: 'A',
      orderId: 'ORD1025',
      category: 'payment_order_mismatch',
      severity: 'medium',
      title: 'Captured payment pending order sync',
      description: 'Payment succeeded at gateway while order paymentStatus remained pending.',
      evidence: { paymentId: 'PAY-1025-1', amount: 240 },
      recommendedResolution: 'Verify payment and synchronize order paymentStatus safely.',
      requiresHumanApproval: false,
      status: 'open',
      retryCount: 0,
      maxRetries: 3,
      idempotencyKey: 'TEST-ORD1025-SCEN-A',
      detectedAt: now,
    });
  });

  after(async () => {
    resetMcpClient();
    ENV.PORT = originalPort;
    if (mcpServer) {
      mcpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mcpServer!.close(() => resolve()));
    }

    if (storeExistedBefore && storeSnapshot !== null) {
      fs.writeFileSync(STORE_FILE, storeSnapshot, 'utf-8');
    } else if (!storeExistedBefore && fs.existsSync(STORE_FILE)) {
      fs.unlinkSync(STORE_FILE);
    }
  });

  it('never retries HTTP 429 RESOURCE_EXHAUSTED errors and returns retry hint cleanly', async () => {
    const info = classifyGeminiError(
      new Error(
        'got status: 429 Too Many Requests. {"error":{"code":429,"message":"You exceeded your current quota.","status":"RESOURCE_EXHAUSTED","details":[{"@type":"type.googleapis.com/google.rpc.RetryInfo","retryDelay":"43s"}]}}'
      )
    );
    assert.equal(info.isQuotaExhausted, true);
    assert.equal(info.isRetryable, false);
    assert.equal(info.statusCode, 429);
    assert.equal(info.retryAfterSeconds, 43);

    let callCount = 0;
    const quotaFailFn: GenerateContentFn = async () => {
      callCount += 1;
      throw Object.assign(
        new Error(
          '429 RESOURCE_EXHAUSTED: quota exceeded for gemini-4-hydrogen. {"retryDelay":"43s"}'
        ),
        { status: 429 }
      );
    };

    let caught: unknown = null;
    try {
      await runOrderPilotAgent({
        instruction: 'Investigate order ORD1025.',
        actor: 'Test Operator',
        generateContentFn: quotaFailFn,
      });
    } catch (err) {
      caught = err;
    }

    assert.equal(callCount, 1, 'HTTP 429 must stop immediately on 1st attempt with zero retries');
    assert.ok(caught instanceof GeminiAgentError);
    assert.equal(caught.statusCode, 429);
    assert.equal(caught.errorCode, 'GEMINI_QUOTA_EXHAUSTED');
    assert.equal(caught.retryAfterSeconds, 43);
    assert.equal(caught.canUseManualFallback, true);
    assert.deepEqual(caught.detectedOrderIds, ['ORD1025']);
    assert.ok(caught.session);
    assert.equal(caught.session.status, 'failed');
    assert.equal(caught.session.geminiCallsCount, 1);
  });

  it('caches MCP capabilities and invalidates operational metrics cache after mutating MCP tool calls', async () => {
    invalidateMcpCaches();
    const firstCaps = await discoverMcpCapabilities();
    assert.equal(firstCaps.cached, false);
    assert.ok(firstCaps.tools.length >= 16);

    const secondCaps = await discoverMcpCapabilities();
    assert.equal(secondCaps.cached, true);

    const refreshedCaps = await discoverMcpCapabilities({ forceRefresh: true });
    assert.equal(refreshedCaps.cached, false);

    // Metrics resource caching & mutation invalidation
    const res1 = await readMcpResource('orderpilot://operations/metrics');
    const res2 = await readMcpResource('orderpilot://operations/metrics');
    assert.strictEqual(res1, res2, 'Repeated metrics resource read within TTL should return cached object');

    // Non-mutating MCP call keeps metrics cache intact; mutating MCP tool invalidates cache
    await callMcpTool({ toolName: 'get_operational_metrics', args: {}, source: 'direct_mcp' });
    const res3 = await readMcpResource('orderpilot://operations/metrics');
    assert.strictEqual(res1, res3);

    await callMcpTool({
      toolName: 'verify_payment',
      args: { orderId: 'ORD1025', syncIfSafe: false },
      source: 'direct_mcp',
    });
    const res4 = await readMcpResource('orderpilot://operations/metrics');
    assert.notStrictEqual(res1, res4, 'Mutating MCP tool should invalidate operational metrics cache');
  });

  it('pre-fetches ORD1025 via MCP and completes multi-step investigation in minimal Gemini calls', async () => {
    const capturedPrompts: string[] = [];
    let turn = 0;

    const fakeGeminiFn: GenerateContentFn = async (req) => {
      turn += 1;
      if (turn === 1) {
        const contentsArr = Array.isArray(req.contents) ? req.contents : [];
        const firstPartText =
          (contentsArr[0] as { parts?: Array<{ text?: string }> })?.parts?.[0]?.text || '';
        capturedPrompts.push(firstPartText);

        assert.equal(
          (req.config as { thinkingConfig?: { thinkingLevel?: string } })?.thinkingConfig?.thinkingLevel,
          'LOW'
        );

        return {
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      id: 'fc-verify-1',
                      name: 'verify_payment',
                      args: { orderId: 'ORD1025', syncIfSafe: false },
                    },
                  },
                ],
              },
            },
          ],
          functionCalls: [
            {
              id: 'fc-verify-1',
              name: 'verify_payment',
              args: { orderId: 'ORD1025', syncIfSafe: false },
            },
          ],
          text: '',
        } as unknown as Awaited<ReturnType<GenerateContentFn>>;
      }

      return {
        candidates: [
          {
            content: {
              role: 'model',
              parts: [{ text: 'ORD1025 payment transaction PAY-1025-1 ($240) is verified; safe to synchronize.' }],
            },
          },
        ],
        functionCalls: [],
        text: 'ORD1025 payment transaction PAY-1025-1 ($240) is verified; safe to synchronize.',
      } as unknown as Awaited<ReturnType<GenerateContentFn>>;
    };

    const session: AgentSessionRecord = await runOrderPilotAgent({
      instruction: 'Investigate order ORD1025.',
      actor: 'Test Operator',
      generateContentFn: fakeGeminiFn,
    });

    assert.equal(session.status, 'completed');
    assert.equal(session.geminiCallsCount, 2);
    assert.ok(capturedPrompts[0].includes('Pre-fetched Order Details via MCP'));
    assert.ok(capturedPrompts[0].includes('ORD1025'));
    assert.ok(session.steps.some((s) => s.phase === 'context' && s.toolName === 'get_order_details'));
    assert.ok(session.steps.some((s) => s.phase === 'tool_execution' && s.toolName === 'verify_payment'));
  });

  it('executes strictly read-only Manual MCP Investigation without Gemini or DB mutations', async () => {
    const beforeOrder = await getCollection<Order>('orders').findOne({ orderId: 'ORD1025' });
    assert.ok(beforeOrder);

    const result = await runManualMcpInvestigation({
      instruction: 'Investigate order ORD1025.',
      orderId: 'ORD1025',
      actor: 'Test Operator',
    });

    assert.equal(result.mode, 'manual_mcp_readonly');
    assert.equal(result.aiUsed, false);
    assert.deepEqual(result.targetOrderIds, ['ORD1025']);
    assert.ok(result.toolsExecuted.some((t) => t.toolName === 'get_order_details'));
    assert.ok(result.toolsExecuted.some((t) => t.toolName === 'verify_payment'));
    assert.ok(result.toolsExecuted.some((t) => t.toolName === 'check_delivery_status'));
    assert.ok(result.toolsExecuted.some((t) => t.toolName === 'analyze_order_risk'));
    assert.ok(result.findings.some((f) => f.includes('ORD1025')));
    assert.ok(result.findings.some((f) => f.includes('EXC-TEST-1025')));

    const afterOrder = await getCollection<Order>('orders').findOne({ orderId: 'ORD1025' });
    assert.equal(afterOrder?.orderStatus, beforeOrder.orderStatus);
    assert.equal(afterOrder?.paymentStatus, beforeOrder.paymentStatus);
    assert.equal(afterOrder?.inventoryStatus, beforeOrder.inventoryStatus);
  });
});
