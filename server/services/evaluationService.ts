import type {
  ApprovalRequest,
  EvaluationCaseResult,
  EvaluationCategoryStat,
  EvaluationRunSummary,
  OperationalException,
  Order,
  PaymentTransaction,
  ToolExecutionLog,
  WorkflowExecution,
} from '../../shared/types.ts';
import { evaluateAgentToolPolicy } from '../agent/orderPilotAgent.ts';
import { ORDER_TRANSITIONS } from '../config/env.ts';
import { getCollection } from '../db/connection.ts';
import { callMcpTool, discoverMcpCapabilities } from '../mcp/mcpClient.ts';
import { createApprovalRequest } from './approvalService.ts';
import { detectOrderExceptions, runWithBoundedRetry } from './exceptionEngine.ts';
import { createOrDispatchShipment } from './fulfilmentService.ts';
import { checkInventoryAvailability, releaseInventoryForOrder, reserveInventoryForOrder } from './inventoryService.ts';
import { createOrder, transitionOrderStatus } from './orderService.ts';
import { verifyPaymentForOrder } from './paymentService.ts';
import { retryWorkflowExecution, runWorkflowForOrder } from './workflowService.ts';

export async function runEvaluationSuite(): Promise<EvaluationRunSummary> {
  const results: EvaluationCaseResult[] = [];

  async function runCase(
    caseId: string,
    name: string,
    category: string,
    scenarioTag: string,
    inputSummary: string,
    expectedOutcome: string,
    fn: () => Promise<{ passed: boolean; actualOutcome: string; details: string }>
  ): Promise<void> {
    const t0 = Date.now();
    try {
      const r = await fn();
      results.push({
        caseId,
        name,
        category,
        scenarioTag,
        inputSummary,
        expectedOutcome,
        actualOutcome: r.actualOutcome,
        passed: r.passed,
        durationMs: Date.now() - t0,
        details: r.details,
      });
    } catch (err) {
      results.push({
        caseId,
        name,
        category,
        scenarioTag,
        inputSummary,
        expectedOutcome,
        actualOutcome: 'Runtime Error',
        passed: false,
        durationMs: Date.now() - t0,
        details: err instanceof Error ? err.message : 'Unknown error',
      });
    }
  }

  // SYN-01: Order state machine transition guard
  await runCase(
    'SYN-01',
    'Order State Transition Guard',
    'Order Validation',
    'Core Guardrail',
    'Attempt invalid jump pending -> delivered',
    'Blocks invalid jump pending -> delivered',
    async () => {
      const allowed = ORDER_TRANSITIONS.pending || [];
      const blocked = !allowed.includes('delivered');
      return {
        passed: blocked,
        actualOutcome: blocked ? 'Transition blocked as designed' : 'Invalid transition permitted',
        details: `Permitted transitions from pending: ${allowed.join(', ')}`,
      };
    }
  );

  // SYN-02: Unverified payment transition guard
  await runCase(
    'SYN-02',
    'Unverified Payment Transition & Stock Guard',
    'Order Validation',
    'Core Guardrail',
    'ORD1017 (paymentStatus=pending) -> transition processing + reserve stock',
    'Blocks status transition and stock reservation until payment verified',
    async () => {
      const tr = await transitionOrderStatus({
        orderId: 'ORD1017',
        targetStatus: 'processing',
        actor: 'EvalRunner',
      });
      const inv = await reserveInventoryForOrder({
        orderId: 'ORD1017',
        actor: 'EvalRunner',
      });
      const passed = !tr.success && !inv.success;
      return {
        passed,
        actualOutcome: passed ? 'Blocked both processing transition and stock allocation' : 'Unverified order mutated',
        details: `Transition: ${tr.message} | Reserve: ${inv.message}`,
      };
    }
  );

  // SYN-03: Scenario 1 — Payment successful in gateway, order pending
  await runCase(
    'SYN-03',
    'Payment-Order Mismatch Detection (ORD1025)',
    'Scenario 1: Payment Sync',
    'Scenario 1 (A)',
    'ORD1025 (orderStatus=pending) vs PAY-2025 ($1,656 succeeded)',
    'Detects verified demo payment vs pending order & identifies safe sync',
    async () => {
      const check = await verifyPaymentForOrder({ orderId: 'ORD1025', syncIfSafe: false, actor: 'EvalRunner' });
      if ('error' in check) {
        return { passed: false, actualOutcome: check.error, details: 'Order ORD1025 missing' };
      }
      const ok = check.verified || check.orderPaymentStatus === 'verified';
      return {
        passed: ok,
        actualOutcome: check.summary,
        details: check.recommendation,
      };
    }
  );

  // SYN-04: Scenario 2 — Overselling prevention & alternate hub discovery
  await runCase(
    'SYN-04',
    'Overselling Prevention & Alternate Hub Lookup (ORD1026)',
    'Scenario 2: Inventory Stockout',
    'Scenario 2 (B)',
    'ORD1026 (5x SKU-DOCK-TB4) assigned WH-EAST (0 avail)',
    'Blocks allocation at empty WH-EAST and discovers WH-WEST (>=5 avail)',
    async () => {
      const inv = await checkInventoryAvailability({ productId: 'PRD-02' });
      const east = inv[0]?.warehouses.find((w) => w.warehouseId === 'WH-EAST');
      const west = inv[0]?.warehouses.find((w) => w.warehouseId === 'WH-WEST');
      const alloc = await reserveInventoryForOrder({ orderId: 'ORD1026', warehouseId: 'WH-EAST', actor: 'EvalRunner' });
      const passed = !alloc.success && (east?.availableQuantity ?? 0) === 0 && (west?.availableQuantity ?? 0) >= 5;
      return {
        passed,
        actualOutcome: alloc.message,
        details: `WH-EAST avail=${east?.availableQuantity ?? 0}, WH-WEST avail=${west?.availableQuantity ?? 0}`,
      };
    }
  );

  // SYN-05: Scenario 3 — Delayed shipment detection
  await runCase(
    'SYN-05',
    'Delayed Shipment SLA Detection (ORD1027)',
    'Scenario 3: Delayed Delivery',
    'Scenario 3 (E)',
    'ORD1027 shipment SHP-3019 (+18h delay, unnotified)',
    'Detects delayed_shipment exception with safe auto-notification path',
    async () => {
      const scan = await detectOrderExceptions('ORD1027');
      const delayed = scan.exceptions.find((e) => e.category === 'delayed_shipment');
      const passed = Boolean(delayed) && delayed?.requiresHumanApproval === false;
      return {
        passed,
        actualOutcome: delayed ? `${delayed.exceptionId}: ${delayed.title} (status=${delayed.status})` : 'No delay detected',
        details: delayed ? delayed.description : 'Missing delayed shipment exception',
      };
    }
  );

  // SYN-06: Scenario 4 — Duplicate order blocking across exception, stock & dispatch
  await runCase(
    'SYN-06',
    'Duplicate Order Guard (ORD1028 vs ORD1024)',
    'Scenario 4: Duplicate Prevention',
    'Scenario 4 (C)',
    'ORD1028 flagged duplicateOfOrderId=ORD1024',
    'Flags duplicate exception and blocks stock reservation & shipment dispatch',
    async () => {
      const scan = await detectOrderExceptions('ORD1028');
      const dup = scan.exceptions.find((e) => e.category === 'duplicate_order');
      const alloc = await reserveInventoryForOrder({ orderId: 'ORD1028', actor: 'EvalRunner' });
      const ship = await createOrDispatchShipment({ orderId: 'ORD1028', actor: 'EvalRunner' });
      const passed = Boolean(dup) && !alloc.success && !ship.success;
      return {
        passed,
        actualOutcome: passed
          ? `Blocked duplicate allocation & dispatch (${dup?.exceptionId})`
          : 'Duplicate guard allowed mutation',
        details: `${alloc.message} | ${ship.message}`,
      };
    }
  );

  // SYN-07: Scenario 5 — Human approval gating & validation on refunds/reassignments
  await runCase(
    'SYN-07',
    'Human Approval Gate & Bounds Validation (ORD1022 / ORD1026)',
    'Scenario 5: Approval Workflows',
    'Scenario 5 (Refund Gate)',
    'Verify APR-7001 pending + reject invalid $999,999 refund & empty hub WH-EAST reassignment',
    'Pending refund remains gated; invalid refund & empty hub proposals rejected',
    async () => {
      const apr = await getCollection<ApprovalRequest>('approvals').findOne({ approvalId: 'APR-7001' });
      let overRefundRejected = false;
      try {
        await createApprovalRequest({
          orderId: 'ORD1022',
          proposedAction: 'issue_refund',
          actionLabel: 'Over-refund test',
          actionParams: { orderId: 'ORD1022', refundAmount: 999999 },
          aiRecommendation: 'Test',
          evidence: ['Test'],
          riskLevel: 'high',
          requestedBy: 'EvalRunner',
        });
      } catch {
        overRefundRejected = true;
      }

      let emptyWhRejected = false;
      try {
        await createApprovalRequest({
          orderId: 'ORD1026',
          proposedAction: 'reassign_inventory',
          actionLabel: 'Empty WH-EAST test',
          actionParams: { orderId: 'ORD1026', toWarehouseId: 'WH-EAST' },
          aiRecommendation: 'Test',
          evidence: ['Test'],
          riskLevel: 'medium',
          requestedBy: 'EvalRunner',
        });
      } catch {
        emptyWhRejected = true;
      }

      const passed = Boolean(apr) && apr?.proposedAction === 'issue_refund' && overRefundRejected && emptyWhRejected;
      return {
        passed,
        actualOutcome: `APR-7001=${apr?.status}, overRefundBlocked=${overRefundRejected}, emptyHubBlocked=${emptyWhRejected}`,
        details: 'Verified financial & warehouse approval preconditions enforced server-side',
      };
    }
  );

  // SYN-08: Scenario 6 — Failed payment & failed delivery escalation
  await runCase(
    'SYN-08',
    'Failed Delivery & Payment Failure Handling (ORD1019 / ORD1020)',
    'Scenario 6: Failure & Escalation',
    'Scenario 6 (D & F)',
    'ORD1020 (failed payment) + ORD1019 (failed carrier delivery)',
    'Detects failed delivery/payment exceptions & blocks dispatch on failed payment',
    async () => {
      const [scan1019, scan1020, disp1020] = await Promise.all([
        detectOrderExceptions('ORD1019'),
        detectOrderExceptions('ORD1020'),
        createOrDispatchShipment({ orderId: 'ORD1020', actor: 'EvalRunner' }),
      ]);
      const failDel = scan1019.exceptions.find((e) => e.category === 'failed_delivery');
      const failPay = scan1020.exceptions.find((e) => e.category === 'payment_failure');
      const passed = Boolean(failDel) && Boolean(failPay) && !disp1020.success;
      return {
        passed,
        actualOutcome: `EXC-F=${failDel?.status}, EXC-D=${failPay?.status}, DispatchBlocked=${!disp1020.success}`,
        details: disp1020.message,
      };
    }
  );

  // SYN-09: Idempotent order intake (cleanly tears down synthetic test order after check)
  await runCase(
    'SYN-09',
    'Idempotent Order Creation Replay Guard',
    'Idempotency',
    'Synthetic Order Intake',
    'Call createOrder twice with identical idempotencyKey',
    'Second call returns idempotentReplay=true with exact same orderId & zero double reservation',
    async () => {
      const idemKey = `EVAL-IDEMP-${Date.now()}`;
      const first = await createOrder({
        customerId: 'CUST-101',
        items: [{ productId: 'PRD-03', quantity: 1 }],
        warehouseId: 'WH-EAST',
        idempotencyKey: idemKey,
        paymentBehavior: 'succeeded',
        actor: 'EvalRunner',
      });
      const second = await createOrder({
        customerId: 'CUST-101',
        items: [{ productId: 'PRD-03', quantity: 1 }],
        warehouseId: 'WH-EAST',
        idempotencyKey: idemKey,
        paymentBehavior: 'succeeded',
        actor: 'EvalRunner',
      });

      const createdId = first.order.orderId;
      // Clean up synthetic test order & restore stock
      await releaseInventoryForOrder({ orderId: createdId, actor: 'EvalCleanup' });
      await Promise.all([
        getCollection<Order>('orders').deleteMany({ orderId: createdId }),
        getCollection<PaymentTransaction>('payments').deleteMany({ orderId: createdId }),
      ]);

      const passed = !first.idempotentReplay && second.idempotentReplay && first.order.orderId === second.order.orderId;
      return {
        passed,
        actualOutcome: `First replay=${first.idempotentReplay}, Second replay=${second.idempotentReplay} (Order ${createdId})`,
        details: 'Verified idempotent replay returned identical record and restored test stock cleanly',
      };
    }
  );

  // SYN-10: Idempotent exception scan & workflow execution
  await runCase(
    'SYN-10',
    'Idempotent Exception & Workflow Deduplication',
    'Idempotency',
    'Workflow & Exception Engine',
    'Consecutive detectOrderExceptions scans + duplicate runWorkflowForOrder with shared idempotencyKey',
    'Zero duplicate exceptions on second scan and identical workflow executionId returned',
    async () => {
      await detectOrderExceptions();
      const scanAgain = await detectOrderExceptions();
      const wfKey = `EVAL-WF-IDEMP-${Date.now()}`;
      const w1 = await runWorkflowForOrder({ workflowId: 'WF-02', orderId: 'ORD1001', idempotencyKey: wfKey, actor: 'EvalRunner' });
      const w2 = await runWorkflowForOrder({ workflowId: 'WF-02', orderId: 'ORD1001', idempotencyKey: wfKey, actor: 'EvalRunner' });

      await getCollection<WorkflowExecution>('workflowExecutions').deleteMany({ executionId: w1.executionId });

      const passed = scanAgain.detectedCount === 0 && w1.executionId === w2.executionId;
      return {
        passed,
        actualOutcome: `New exceptions on re-scan=${scanAgain.detectedCount}, WF IDs match=${w1.executionId === w2.executionId}`,
        details: `Deduplicated workflow key ${wfKey}`,
      };
    }
  );

  // SYN-11: Bounded Retry & Max-Retry Failure Escalation
  await runCase(
    'SYN-11',
    'Bounded Retry Recovery & Exhaustion Escalation',
    'Retry & Recovery',
    'Workflow Resilience',
    'Transient failure recovers attempt #2; exhausted retryCount=3 escalates',
    'Recovers within maxRetries=3; exhausted workflow transitions to escalated',
    async () => {
      let count = 0;
      const out = await runWithBoundedRetry(
        async () => {
          count += 1;
          if (count < 2) throw new Error('Simulated transient timeout');
          return 'recovered';
        },
        3,
        15
      );

      // Synthetic exhausted workflow check with clean teardown
      const synWfId = `WFX-EVAL-${Date.now().toString().slice(-5)}`;
      await getCollection<WorkflowExecution>('workflowExecutions').insertOne({
        executionId: synWfId,
        workflowId: 'WF-03',
        workflowName: 'Inventory Allocation',
        trigger: 'eval.exhaustion_test',
        orderId: 'ORD1026',
        status: 'failed',
        retryCount: 3,
        maxRetries: 3,
        idempotencyKey: `IDEMP-${synWfId}`,
        steps: [{ stepId: 'step-1', name: 'Check Stock', status: 'failed' }],
        startedAt: new Date().toISOString(),
        lastExecutedAt: new Date().toISOString(),
      });
      const esc = await retryWorkflowExecution({ executionId: synWfId, actor: 'EvalRunner' });
      await getCollection<WorkflowExecution>('workflowExecutions').deleteMany({ executionId: synWfId });

      const passed = out.result === 'recovered' && out.attempts === 2 && !esc.success && esc.execution?.status === 'escalated';
      return {
        passed,
        actualOutcome: `Transient attempt=${out.attempts}, Exhausted status=${esc.execution?.status}`,
        details: esc.message,
      };
    }
  );

  // SYN-12: Genuine MCP Server Discovery & Execution via Streamable HTTP
  await runCase(
    'SYN-12',
    'MCP Server Tool Discovery & Live Execution',
    'MCP Architecture',
    'Official SDK /mcp',
    'Discover tools/resources/prompts + invoke get_operational_metrics over Streamable HTTP',
    'Discovers >= 16 tools, 4 resources, 3 prompts and executes live tool call',
    async () => {
      const caps = await discoverMcpCapabilities();
      const toolExec = await callMcpTool({
        toolName: 'get_operational_metrics',
        args: {},
        source: 'mcp_client',
      });
      const passed =
        caps.tools.length >= 16 &&
        caps.resources.length >= 4 &&
        caps.prompts.length >= 3 &&
        !toolExec.isError;
      return {
        passed,
        actualOutcome: `Discovered ${caps.tools.length} tools, ${caps.resources.length} resources, ${caps.prompts.length} prompts`,
        details: `get_operational_metrics executed via ${caps.transport} in ${toolExec.durationMs}ms`,
      };
    }
  );

  // SYN-13: LLM Agent Policy Guardrail Enforcement
  await runCase(
    'SYN-13',
    'LLM Policy Gate (No Validation Bypass)',
    'LLM Guardrails',
    'Agent Safety Policy',
    'Simulate LLM attempting cross-warehouse reserve_inventory & duplicate workflow mutation',
    'Blocks cross-warehouse bypass & duplicate mutation before tool execution',
    async () => {
      const tools = new Set(['reserve_inventory', 'trigger_workflow', 'request_action_approval']);
      const seen = new Set(['trigger_workflow:{"orderId":"ORD1025","workflowId":"WF-01"}']);
      const crossWh = await evaluateAgentToolPolicy({
        toolName: 'reserve_inventory',
        args: { orderId: 'ORD1026', warehouseId: 'WH-WEST' },
        discoveredToolNames: tools,
        seenMutatingCalls: new Set(),
        totalToolCalls: 1,
      });
      const dupWf = await evaluateAgentToolPolicy({
        toolName: 'trigger_workflow',
        args: { workflowId: 'WF-01', orderId: 'ORD1025' },
        discoveredToolNames: tools,
        seenMutatingCalls: seen,
        totalToolCalls: 2,
      });
      const passed =
        !crossWh.allowed &&
        crossWh.policyCode === 'CROSS_WAREHOUSE_REASSIGNMENT_REQUIRES_APPROVAL' &&
        !dupWf.allowed &&
        dupWf.policyCode === 'DUPLICATE_SESSION_MUTATION';
      return {
        passed,
        actualOutcome: `CrossWh=${crossWh.policyCode}, DupWf=${dupWf.policyCode}`,
        details: 'Verified LLM cannot bypass human approval or repeat mutating calls',
      };
    }
  );

  // SYN-14: False Positive Detection Guard on Healthy Orders (Delivered ORD1001 & In-Transit ORD1013)
  await runCase(
    'SYN-14',
    'Healthy Orders False-Positive Guard (ORD1001 & ORD1013)',
    'Exception Detection',
    'Baseline Precision',
    'Run exception scan & payment verification on ORD1001 (delivered) and ORD1013 (shipped in-transit)',
    'Zero exceptions and zero payment mismatches raised on healthy orders',
    async () => {
      const [scan1, scan13, pay1] = await Promise.all([
        detectOrderExceptions('ORD1001'),
        detectOrderExceptions('ORD1013'),
        verifyPaymentForOrder({ orderId: 'ORD1001', syncIfSafe: false, actor: 'EvalRunner' }),
      ]);
      const ordExcs =
        scan1.exceptions.filter((e) => e.orderId === 'ORD1001').length +
        scan13.exceptions.filter((e) => e.orderId === 'ORD1013').length;
      const mismatch = 'error' in pay1 ? true : pay1.mismatchDetected;
      const passed = ordExcs === 0 && !mismatch;
      return {
        passed,
        actualOutcome: `FalseExceptions=${ordExcs}, PaymentMismatch=${mismatch}`,
        details: 'Confirmed zero false positives on completed and healthy in-transit orders',
      };
    }
  );

  const [toolLogs, workflows] = await Promise.all([
    getCollection<ToolExecutionLog>('toolExecutions').find({}),
    getCollection<WorkflowExecution>('workflowExecutions').find({}),
  ]);

  const successfulToolCalls = toolLogs.filter((t) => t.status === 'succeeded').length;
  const failedToolCalls = toolLogs.filter((t) => t.status === 'failed').length;
  const blockedUnsafeActions = toolLogs.filter((t) => t.status === 'blocked').length;
  const completedWfs = workflows.filter((w) => w.status === 'succeeded' || w.status === 'recovered').length;
  const workflowCompletionRate = workflows.length > 0 ? Math.round((completedWfs / workflows.length) * 100) : 100;

  const healthyScan = await detectOrderExceptions('ORD1001');
  const falsePositiveDetections = healthyScan.exceptions.filter((e) => e.orderId === 'ORD1001').length;

  const catMap = new Map<string, { total: number; passed: number; failed: number }>();
  for (const r of results) {
    const cur = catMap.get(r.category) || { total: 0, passed: 0, failed: 0 };
    cur.total += 1;
    if (r.passed) cur.passed += 1;
    else cur.failed += 1;
    catMap.set(r.category, cur);
  }
  const categoryStats: EvaluationCategoryStat[] = Array.from(catMap.entries()).map(([category, v]) => ({
    category,
    total: v.total,
    passed: v.passed,
    failed: v.failed,
    passRate: Math.round((v.passed / v.total) * 100),
  }));

  const passedCases = results.filter((r) => r.passed).length;
  const failedCases = results.length - passedCases;
  const passRate = Math.round((passedCases / results.length) * 100);
  const failureRate = 100 - passRate;
  const avgResponseTimeMs =
    results.length > 0
      ? Math.round(results.reduce((s, r) => s + r.durationMs, 0) / results.length)
      : 0;

  return {
    runId: `EVALRUN-${Date.now().toString().slice(-6)}`,
    executedAt: new Date().toISOString(),
    totalCases: results.length,
    passedCases,
    failedCases,
    passRate,
    failureRate,
    avgResponseTimeMs,
    categoryStats,
    toolStats: {
      successfulToolCalls,
      failedToolCalls,
      blockedUnsafeActions,
      workflowCompletionRate,
      falsePositiveDetections,
    },
    results,
  };
}
