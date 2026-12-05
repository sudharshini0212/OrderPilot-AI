import crypto from 'crypto';
import type { Request, Response } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type {
  OperationalException,
  Order,
  WorkflowExecution,
} from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { getDashboardSummary } from '../services/analyticsService.ts';
import { createApprovalRequest } from '../services/approvalService.ts';
import { createNotification, recordAuditLog } from '../services/auditService.ts';
import { detectOrderExceptions, resolveExceptionAutonomously } from '../services/exceptionEngine.ts';
import {
  checkDeliveryStatus,
  createOrDispatchShipment,
  sendCustomerDeliveryNotice,
} from '../services/fulfilmentService.ts';
import { checkInventoryAvailability, reserveInventoryForOrder } from '../services/inventoryService.ts';
import { getOrderDetails, searchOrders } from '../services/orderService.ts';
import { verifyPaymentForOrder } from '../services/paymentService.ts';
import { runWorkflowForOrder } from '../services/workflowService.ts';

function jsonText(data: unknown) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
  };
}

export function createOrderPilotMcpServer(): McpServer {
  const server = new McpServer({
    name: 'orderpilot-mcp-server',
    version: '1.0.0',
  });

  // 1. get_order_details
  server.registerTool(
    'get_order_details',
    {
      description: 'Fetch full details for an order including line items, customer info, payment transactions, shipment, and lifecycle timeline.',
      inputSchema: {
        orderId: z.string().describe('Order ID such as ORD1025'),
      },
    },
    async ({ orderId }) => {
      const details = await getOrderDetails(orderId);
      if (!details) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: `Order ${orderId} not found.` }) }],
        };
      }
      return jsonText(details);
    }
  );

  // 2. search_orders
  server.registerTool(
    'search_orders',
    {
      description: 'Search and filter orders by query string, orderStatus, paymentStatus, fulfilmentStatus, or deliveryStatus.',
      inputSchema: {
        query: z.string().optional().describe('Free-text search across orderId, customerName, or SKU'),
        orderStatus: z.string().optional().describe('Filter by orderStatus (pending, validated, processing, packed, shipped, delivered, exception, cancelled)'),
        paymentStatus: z.string().optional().describe('Filter by paymentStatus (pending, verified, failed, mismatched, duplicate_detected)'),
        fulfilmentStatus: z.string().optional().describe('Filter by fulfilmentStatus (awaiting, assigned, picking, packed, dispatched, halted)'),
        deliveryStatus: z.string().optional().describe('Filter by deliveryStatus (not_dispatched, in_transit, delayed, failed_delivery, delivered)'),
        limit: z.number().optional().describe('Maximum results to return (default 15)'),
      },
    },
    async (args) => {
      const results = await searchOrders({
        query: args.query,
        orderStatus: args.orderStatus,
        paymentStatus: args.paymentStatus,
        fulfilmentStatus: args.fulfilmentStatus,
        deliveryStatus: args.deliveryStatus,
        limit: args.limit ?? 15,
      });
      return jsonText({ count: results.length, orders: results });
    }
  );

  // 3. check_inventory
  server.registerTool(
    'check_inventory',
    {
      description: 'Check product catalogue stock availability across all 3 warehouses (WH-EAST, WH-CENTRAL, WH-WEST), including reserved and low-stock flags.',
      inputSchema: {
        productId: z.string().optional().describe('Product ID such as PRD-02'),
        sku: z.string().optional().describe('Product SKU such as SKU-DOCK-TB4'),
        warehouseId: z.string().optional().describe('Warehouse ID (WH-EAST, WH-CENTRAL, WH-WEST)'),
      },
    },
    async (args) => {
      const items = await checkInventoryAvailability(args);
      return jsonText({ count: items.length, inventory: items });
    }
  );

  // 4. reserve_inventory
  server.registerTool(
    'reserve_inventory',
    {
      description: 'Atomically reserve inventory for an order at a specified warehouse. Prevents overselling and identifies alternate warehouses if out of stock.',
      inputSchema: {
        orderId: z.string().describe('Order ID to allocate inventory for'),
        warehouseId: z.string().optional().describe('Target warehouse ID (WH-EAST, WH-CENTRAL, WH-WEST)'),
      },
    },
    async ({ orderId, warehouseId }) => {
      const result = await reserveInventoryForOrder({
        orderId,
        warehouseId,
        actor: 'OrderPilot MCP Tool',
      });
      return jsonText(result);
    }
  );

  // 5. verify_payment
  server.registerTool(
    'verify_payment',
    {
      description: 'Verify simulated demo payment transactions for an order, detect mismatches or duplicate payments, and optionally synchronize safe mismatches.',
      inputSchema: {
        orderId: z.string().describe('Order ID to verify payment for'),
        syncIfSafe: z.boolean().optional().describe('If true and a single valid payment matches order total, synchronize order paymentStatus cleanly'),
      },
    },
    async ({ orderId, syncIfSafe }) => {
      const result = await verifyPaymentForOrder({
        orderId,
        syncIfSafe: Boolean(syncIfSafe),
        actor: 'OrderPilot MCP Tool',
      });
      if ('error' in result) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      }
      return jsonText(result);
    }
  );

  // 6. check_delivery_status
  server.registerTool(
    'check_delivery_status',
    {
      description: 'Check shipment tracking, carrier SLA delays, failed delivery attempts, and customer notification status for an order.',
      inputSchema: {
        orderId: z.string().describe('Order ID to inspect delivery for'),
      },
    },
    async ({ orderId }) => {
      const status = await checkDeliveryStatus(orderId);
      return jsonText(status);
    }
  );

  // 7. detect_order_exception
  server.registerTool(
    'detect_order_exception',
    {
      description: 'Run the automated exception engine on a specific order or across the entire operational dataset (Scenarios A-H).',
      inputSchema: {
        orderId: z.string().optional().describe('Optional Order ID; omit to scan all orders and low-stock products'),
      },
    },
    async ({ orderId }) => {
      const result = await detectOrderExceptions(orderId);
      return jsonText(result);
    }
  );

  // 8. analyze_order_risk
  server.registerTool(
    'analyze_order_risk',
    {
      description: 'Analyze operational risk for an order across payment integrity, stock availability, duplicate risk, and SLA delivery delays.',
      inputSchema: {
        orderId: z.string().describe('Order ID to analyze'),
      },
    },
    async ({ orderId }) => {
      const details = await getOrderDetails(orderId);
      if (!details) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: `Order ${orderId} not found.` }) }] };
      }
      const payCheck = await verifyPaymentForOrder({ orderId, syncIfSafe: false, actor: 'RiskAnalyzer' });
      const delCheck = await checkDeliveryStatus(orderId);
      const factors: string[] = [];
      let score = 0;

      if (details.order.duplicateOfOrderId) {
        score += 40;
        factors.push(`Duplicate of ${details.order.duplicateOfOrderId}`);
      }
      if ('mismatchDetected' in payCheck && payCheck.mismatchDetected) {
        score += 35;
        factors.push(payCheck.summary);
      }
      if (details.order.inventoryStatus === 'shortage') {
        score += 30;
        factors.push('Warehouse inventory shortage');
      }
      if (delCheck.isFailed) {
        score += 45;
        factors.push(`Failed delivery: ${delCheck.shipment?.failureReason}`);
      } else if (delCheck.isDelayed) {
        score += 25;
        factors.push(`Shipment delayed by ${delCheck.shipment?.delayHours}h`);
      }
      if (details.order.totalAmount >= 1000) {
        score += 10;
        factors.push('High-value order (>= $1,000)');
      }

      const riskLevel = score >= 60 ? 'critical' : score >= 35 ? 'high' : score >= 15 ? 'medium' : 'low';
      return jsonText({
        orderId,
        riskLevel,
        riskFactors: factors,
        requiresHumanApprovalForFinancialOrReassignment: score >= 30 || details.order.totalAmount >= 250,
      });
    }
  );

  // 9. recommend_resolution
  server.registerTool(
    'recommend_resolution',
    {
      description: 'Evaluate an open exception or order issue, recommend a policy-compliant resolution, and optionally execute safe non-destructive steps.',
      inputSchema: {
        exceptionId: z.string().optional().describe('Exception ID such as EXC-5001'),
        orderId: z.string().optional().describe('Order ID to inspect for open exceptions'),
        executeSafeAction: z.boolean().optional().describe('If true, automatically execute safe permitted actions (never executes sensitive refunds/cancellations without approval)'),
      },
    },
    async ({ exceptionId, orderId, executeSafeAction }) => {
      const excCol = getCollection<OperationalException>('exceptions');
      let exc = exceptionId ? await excCol.findOne({ exceptionId }) : null;
      if (!exc && orderId) {
        const list = await excCol.find({ orderId });
        exc = list.find((e) => e.status === 'open' || e.status === 'investigating') || list[0] || null;
      }
      if (!exc) {
        return jsonText({ found: false, message: 'No matching exception found.' });
      }
      if (executeSafeAction) {
        const res = await resolveExceptionAutonomously({
          exceptionId: exc.exceptionId,
          actor: 'OrderPilot AI Agent',
        });
        return jsonText(res);
      }
      return jsonText({
        exceptionId: exc.exceptionId,
        scenarioCode: exc.scenarioCode,
        category: exc.category,
        severity: exc.severity,
        requiresHumanApproval: exc.requiresHumanApproval,
        recommendedResolution: exc.recommendedResolution,
        evidence: exc.evidence,
      });
    }
  );

  // 10. create_support_ticket
  server.registerTool(
    'create_support_ticket',
    {
      description: 'Create an internal operations support ticket and notification linked to an order for follow-up.',
      inputSchema: {
        orderId: z.string().describe('Related Order ID'),
        title: z.string().describe('Short ticket summary'),
        details: z.string().describe('Detailed findings and next steps'),
        severity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
      },
    },
    async ({ orderId, title, details, severity }) => {
      const ticketId = `TKT-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const note = await createNotification({
        severity: severity || 'medium',
        title: `[${ticketId}] ${title}`,
        message: details,
        relatedOrderId: orderId,
      });
      await recordAuditLog({
        actor: 'OrderPilot AI Agent',
        actorRole: 'autonomous_agent',
        action: 'support_ticket.created',
        entityType: 'order',
        entityId: orderId,
        summary: `Created support ticket ${ticketId}: ${title}`,
      });
      return jsonText({ ticketId, notificationId: note.notificationId, orderId, title, status: 'open' });
    }
  );

  // 11. request_action_approval
  server.registerTool(
    'request_action_approval',
    {
      description: 'Queue a sensitive action (refund, order cancellation, inventory reassignment, customer compensation) in the Human Approval Centre. Required before executing high-impact actions.',
      inputSchema: {
        orderId: z.string().describe('Order ID affected by the proposed action'),
        proposedAction: z.enum(['issue_refund', 'cancel_order', 'reassign_inventory', 'customer_compensation', 'resolve_payment_mismatch']),
        actionLabel: z.string().describe('Clear human-readable label of the proposed action'),
        actionParams: z.record(z.string(), z.unknown()).describe('Exact structured parameters bound to this approval'),
        aiRecommendation: z.string().describe('AI justification and recommendation'),
        evidence: z.array(z.string()).describe('List of concrete evidence items observed from tools'),
        riskLevel: z.enum(['low', 'medium', 'high', 'critical']),
        exceptionId: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const res = await createApprovalRequest({
          orderId: args.orderId,
          exceptionId: args.exceptionId,
          proposedAction: args.proposedAction,
          actionLabel: args.actionLabel,
          actionParams: args.actionParams,
          aiRecommendation: args.aiRecommendation,
          evidence: args.evidence,
          riskLevel: args.riskLevel,
          requestedBy: 'OrderPilot AI Agent',
        });
        return jsonText(res);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: err instanceof Error ? err.message : 'Approval request validation failed' }) }],
        };
      }
    }
  );

  // 12. get_workflow_status
  server.registerTool(
    'get_workflow_status',
    {
      description: 'Retrieve automation workflow execution records, retry counts, failure reasons, and outcomes.',
      inputSchema: {
        orderId: z.string().optional().describe('Filter workflow executions by Order ID'),
        status: z.string().optional().describe('Filter by workflow status (running, succeeded, failed, escalated, recovered, awaiting_approval)'),
      },
    },
    async ({ orderId, status }) => {
      const all = await getCollection<WorkflowExecution>('workflowExecutions').find({}, { startedAt: -1 });
      const filtered = all.filter((w) => {
        if (orderId && w.orderId !== orderId) return false;
        if (status && w.status !== status) return false;
        return true;
      });
      return jsonText({ count: filtered.length, executions: filtered });
    }
  );

  // 13. get_operational_metrics
  server.registerTool(
    'get_operational_metrics',
    {
      description: 'Retrieve live database-calculated operational KPIs across orders, inventory shortages, exceptions, approvals, and workflow success rates.',
      inputSchema: {},
    },
    async () => {
      const summary = await getDashboardSummary();
      return jsonText(summary.metrics);
    }
  );

  // 14. dispatch_shipment
  server.registerTool(
    'dispatch_shipment',
    {
      description: 'Create and dispatch a simulated warehouse shipment for an order whose payment is verified and inventory is allocated.',
      inputSchema: {
        orderId: z.string().describe('Order ID ready for dispatch'),
        warehouseId: z.string().optional().describe('Fulfilment warehouse ID (defaults to assigned warehouse)'),
        carrier: z.string().optional().describe('Carrier name such as FedEx Priority Freight or UPS Supply Chain'),
      },
    },
    async ({ orderId, warehouseId, carrier }) => {
      const res = await createOrDispatchShipment({
        orderId,
        warehouseId,
        carrier,
        actor: 'OrderPilot MCP Tool',
      });
      if (!res.success) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(res) }] };
      }
      return jsonText(res);
    }
  );

  // 15. send_customer_notice
  server.registerTool(
    'send_customer_notice',
    {
      description: 'Send a simulated proactive customer shipping or delay notification and record it in the order timeline and audit trail.',
      inputSchema: {
        orderId: z.string().describe('Order ID to notify customer about'),
        message: z.string().optional().describe('Optional custom notification summary'),
      },
    },
    async ({ orderId, message }) => {
      const res = await sendCustomerDeliveryNotice({
        orderId,
        message,
        actor: 'OrderPilot MCP Tool',
      });
      if (!res.success) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(res) }] };
      }
      return jsonText(res);
    }
  );

  // 16. trigger_workflow
  server.registerTool(
    'trigger_workflow',
    {
      description: 'Execute an OrderPilot automation workflow template (WF-01 through WF-06) against an order with idempotency tracking.',
      inputSchema: {
        workflowId: z.string().describe('Workflow template ID (WF-01 to WF-06)'),
        orderId: z.string().optional().describe('Target Order ID'),
      },
    },
    async ({ workflowId, orderId }) => {
      try {
        const execution = await runWorkflowForOrder({
          workflowId,
          orderId,
          actor: 'OrderPilot MCP Tool',
        });
        return jsonText(execution);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ error: err instanceof Error ? err.message : 'Workflow failed' }) }],
        };
      }
    }
  );

  // MCP Resources (4 required URIs)
  server.registerResource(
    'orders_resource',
    'orderpilot://orders',
    { title: 'OrderPilot Orders Feed', description: 'Current orders stored in OrderPilot database', mimeType: 'application/json' },
    async (uri) => {
      const orders = await getCollection<Order>('orders').find({}, { createdAt: -1 }, 30);
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(orders, null, 2) }] };
    }
  );

  server.registerResource(
    'inventory_resource',
    'orderpilot://inventory',
    { title: 'OrderPilot Inventory Snapshot', description: 'Multi-warehouse inventory availability and reorder status', mimeType: 'application/json' },
    async (uri) => {
      const inv = await checkInventoryAvailability({});
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(inv, null, 2) }] };
    }
  );

  server.registerResource(
    'exceptions_resource',
    'orderpilot://exceptions',
    { title: 'OrderPilot Active Exceptions', description: 'Detected operational exceptions across Scenarios A-H', mimeType: 'application/json' },
    async (uri) => {
      const excs = await getCollection<OperationalException>('exceptions').find({}, { detectedAt: -1 });
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(excs, null, 2) }] };
    }
  );

  server.registerResource(
    'metrics_resource',
    'orderpilot://operations/metrics',
    { title: 'OrderPilot Operational Metrics', description: 'Live operational KPIs and automation rates', mimeType: 'application/json' },
    async (uri) => {
      const summary = await getDashboardSummary();
      return { contents: [{ uri: uri.href, mimeType: 'application/json', text: JSON.stringify(summary.metrics, null, 2) }] };
    }
  );

  // MCP Prompts (3 required reusable prompts)
  server.registerPrompt(
    'investigate_order',
    {
      title: 'Investigate Order Lifecycle',
      description: 'Step-by-step SOP to investigate an order across payment, inventory, and shipment tools.',
      argsSchema: { orderId: z.string().describe('Order ID to investigate') },
    },
    ({ orderId }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Investigate order ${orderId} thoroughly. Call get_order_details, verify_payment, check_inventory, and check_delivery_status. Identify any exception or mismatch, take safe corrective actions if permitted, or request human approval via request_action_approval for sensitive operations.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    'resolve_fulfilment_exception',
    {
      title: 'Resolve Fulfilment Exception',
      description: 'SOP for resolving warehouse shortages, delayed shipments, or failed deliveries.',
      argsSchema: { orderId: z.string().describe('Order ID with fulfilment exception') },
    },
    ({ orderId }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Inspect fulfilment and inventory state for ${orderId}. Check alternative warehouses via check_inventory, check delivery via check_delivery_status, and either resolve safe notification steps or submit a warehouse reassignment approval request.`,
          },
        },
      ],
    })
  );

  server.registerPrompt(
    'analyze_payment_mismatch',
    {
      title: 'Analyze Payment Mismatch',
      description: 'SOP for investigating payment-order discrepancies and duplicate gateway captures.',
      argsSchema: { orderId: z.string().describe('Order ID with suspected payment mismatch') },
    },
    ({ orderId }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Verify all demo payment transactions for ${orderId} using verify_payment and get_order_details. Distinguish safe missing-sync updates from duplicate captures or overcharges that require refund approval.`,
          },
        },
      ],
    })
  );

  return server;
}

const activeTransports = new Map<string, StreamableHTTPServerTransport>();

export async function handleMcpHttpRequest(req: Request, res: Response): Promise<void> {
  try {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;

    if (req.method === 'POST') {
      let transport: StreamableHTTPServerTransport | undefined;
      if (sessionId && activeTransports.has(sessionId)) {
        transport = activeTransports.get(sessionId);
      } else if (!sessionId && isInitializeRequest(req.body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => crypto.randomUUID(),
          onsessioninitialized: (sid) => {
            if (transport) {
              activeTransports.set(sid, transport);
            }
          },
        });
        transport.onclose = () => {
          if (transport?.sessionId) {
            activeTransports.delete(transport.sessionId);
          }
        };
        const server = createOrderPilotMcpServer();
        await server.connect(transport);
      } else {
        // Fallback stateless execution if client sent a request after server restart
        const statelessTransport = new StreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
        });
        const server = createOrderPilotMcpServer();
        await server.connect(statelessTransport);
        await statelessTransport.handleRequest(req, res, req.body);
        return;
      }

      if (transport) {
        await transport.handleRequest(req, res, req.body);
        return;
      }
    } else if (req.method === 'GET' || req.method === 'DELETE') {
      if (sessionId && activeTransports.has(sessionId)) {
        const transport = activeTransports.get(sessionId)!;
        await transport.handleRequest(req, res);
        return;
      }
      res.status(400).json({ error: 'Invalid or missing mcp-session-id header.' });
      return;
    }

    res.status(405).json({ error: 'Method not allowed on MCP endpoint.' });
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({ error: err instanceof Error ? err.message : 'MCP transport error' });
    }
  }
}
