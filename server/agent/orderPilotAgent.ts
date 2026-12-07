import crypto from 'crypto';
import { GoogleGenAI, ThinkingLevel, type Content, type FunctionDeclaration, type Part } from '@google/genai';
import type {
  AgentSessionRecord,
  AgentStepTrace,
  ApprovalRequest,
  ManualMcpInvestigationResult,
  ManualMcpInvestigationToolOutput,
  OperationalException,
  Order,
  ToolExecutionLog,
  WorkflowTemplate,
} from '../../shared/types.ts';
import { ENV } from '../config/env.ts';
import { getCollection } from '../db/connection.ts';
import { callMcpTool, discoverMcpCapabilities, readMcpResource } from '../mcp/mcpClient.ts';
import { getOperationalSettings, recordAuditLog } from '../services/auditService.ts';

const MAX_ITERATIONS = 5;
const MAX_TOTAL_TOOL_CALLS = 12;
const MUTATING_TOOLS = new Set([
  'reserve_inventory',
  'dispatch_shipment',
  'send_customer_notice',
  'trigger_workflow',
  'request_action_approval',
]);

const SYSTEM_INSTRUCTION = `You are OrderPilot AI, an autonomous e-commerce order operations department agent.
Your responsibility is to investigate operational requests, coordinate lifecycle workflows, detect exceptions, and execute only safe, policy-compliant actions through the discovered MCP tools.

Strict Operational Rules:
1. NEVER invent or guess order IDs, payment records, inventory counts, tracking statuses, or tool results. Rely on the pre-fetched MCP context and call MCP tools for any additional data needed.
2. NEVER claim an action succeeded unless the MCP tool returned confirmation.
3. NEVER bypass human approval for sensitive actions (refunds, order cancellations, cross-warehouse inventory reassignments, or customer compensation). Always use 'request_action_approval' for those and clearly explain that the action is queued in the Approval Centre.
4. For safe non-destructive actions (such as syncing a verified payment to a pending order via verify_payment with syncIfSafe=true, checking inventory, detecting exceptions, or sending a simulated customer delay notice via recommend_resolution with executeSafeAction=true), you may execute them and verify the updated state.
5. Minimize Gemini turns: if pre-fetched order details are already supplied in the prompt, do NOT call get_order_details again for the same order. Batch independent read/check MCP tool calls together in a single turn whenever possible.
6. If a server-side policy guardrail blocks an action, respect the guardrail and pivot to the required compliant tool (for example 'request_action_approval').
7. Keep your final explanation concise, factual, and grounded strictly in the tool outputs observed during this session.`;

function sanitizeJsonSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object') {
    return { type: 'object', properties: {} };
  }
  const copy = { ...(schema as Record<string, unknown>) };
  delete copy.$schema;
  delete copy.additionalProperties;
  if (!copy.type) copy.type = 'object';
  if (!copy.properties) copy.properties = {};
  return copy;
}

function stableStringify(obj: Record<string, unknown>): string {
  const keys = Object.keys(obj).sort();
  const normalized: Record<string, unknown> = {};
  for (const k of keys) {
    normalized[k] = obj[k];
  }
  return JSON.stringify(normalized);
}

function extractOperationalEntities(instruction: string): {
  orderIds: string[];
  exceptionIds: string[];
  skus: string[];
} {
  const orderIds = Array.from(new Set((instruction.match(/\bORD\d{3,6}\b/gi) || []).map((s) => s.toUpperCase())));
  const exceptionIds = Array.from(new Set((instruction.match(/\bEXC-\d{3,6}\b/gi) || []).map((s) => s.toUpperCase())));
  const skus = Array.from(new Set((instruction.match(/\bSKU-[A-Z0-9-]+\b/gi) || []).map((s) => s.toUpperCase())));
  return { orderIds, exceptionIds, skus };
}

export interface PolicyEvaluationResult {
  allowed: boolean;
  policyCode?: string;
  reason?: string;
  requiredNextAction?: string;
}

export async function evaluateAgentToolPolicy(params: {
  toolName: string;
  args: Record<string, unknown>;
  discoveredToolNames: Set<string>;
  seenMutatingCalls: Set<string>;
  totalToolCalls: number;
  maxToolCalls?: number;
}): Promise<PolicyEvaluationResult> {
  const maxCalls = params.maxToolCalls ?? MAX_TOTAL_TOOL_CALLS;

  if (!params.discoveredToolNames.has(params.toolName)) {
    return {
      allowed: false,
      policyCode: 'TOOL_NOT_DISCOVERED',
      reason: `Tool '${params.toolName}' is not registered on the OrderPilot MCP Server.`,
      requiredNextAction: 'Select only tools returned during MCP tool discovery.',
    };
  }

  if (params.totalToolCalls >= maxCalls) {
    return {
      allowed: false,
      policyCode: 'TOOL_BUDGET_EXCEEDED',
      reason: `Bounded execution cap (${maxCalls} MCP tool calls per session) reached.`,
      requiredNextAction: 'Synthesize verified findings and conclude the session.',
    };
  }

  if (MUTATING_TOOLS.has(params.toolName)) {
    const fingerprint = `${params.toolName}:${stableStringify(params.args)}`;
    if (params.seenMutatingCalls.has(fingerprint)) {
      return {
        allowed: false,
        policyCode: 'DUPLICATE_SESSION_MUTATION',
        reason: `Idempotency guard blocked repeating '${params.toolName}' with identical parameters in the same session.`,
        requiredNextAction: 'Use prior tool result or choose a distinct next step.',
      };
    }
  }

  const orderId = typeof params.args.orderId === 'string' ? params.args.orderId : '';

  if (params.toolName === 'reserve_inventory' && orderId) {
    const order = await getCollection<Order>('orders').findOne({ orderId });
    if (order) {
      if (order.orderStatus === 'cancelled') {
        return {
          allowed: false,
          policyCode: 'CANCELLED_ORDER_RESERVATION_BLOCKED',
          reason: `Order ${order.orderId} is cancelled and cannot allocate stock.`,
          requiredNextAction: 'Report cancelled status without modifying inventory.',
        };
      }
      if (order.duplicateOfOrderId) {
        return {
          allowed: false,
          policyCode: 'DUPLICATE_ORDER_RESERVATION_BLOCKED',
          reason: `Order ${order.orderId} is flagged as duplicate of ${order.duplicateOfOrderId}. Stock allocation is blocked.`,
          requiredNextAction: 'Call request_action_approval with proposedAction="cancel_order" if cancellation is needed.',
        };
      }
      if (order.paymentStatus !== 'verified') {
        return {
          allowed: false,
          policyCode: 'UNVERIFIED_PAYMENT_RESERVATION_BLOCKED',
          reason: `Order ${order.orderId} paymentStatus is '${order.paymentStatus}'. Payment verification is required before inventory allocation.`,
          requiredNextAction: 'Run verify_payment first (with syncIfSafe=true only if safe single capture matches order total).',
        };
      }
      const requestedWarehouse = typeof params.args.warehouseId === 'string' ? params.args.warehouseId : '';
      if (
        requestedWarehouse &&
        order.assignedWarehouseId &&
        requestedWarehouse !== order.assignedWarehouseId
      ) {
        return {
          allowed: false,
          policyCode: 'CROSS_WAREHOUSE_REASSIGNMENT_REQUIRES_APPROVAL',
          reason: `Cross-warehouse reassignment from ${order.assignedWarehouseId} to ${requestedWarehouse} for ${order.orderId} requires human approval.`,
          requiredNextAction: 'Queue a reassignment request via request_action_approval with proposedAction="reassign_inventory".',
        };
      }
    }
  }

  if (params.toolName === 'dispatch_shipment' && orderId) {
    const order = await getCollection<Order>('orders').findOne({ orderId });
    if (order) {
      if (order.orderStatus === 'cancelled') {
        return {
          allowed: false,
          policyCode: 'DISPATCH_CANCELLED_ORDER_BLOCKED',
          reason: `Order ${order.orderId} is cancelled and cannot be dispatched.`,
          requiredNextAction: 'Do not dispatch cancelled orders.',
        };
      }
      if (order.duplicateOfOrderId) {
        return {
          allowed: false,
          policyCode: 'DISPATCH_DUPLICATE_ORDER_BLOCKED',
          reason: `Order ${order.orderId} is flagged as duplicate of ${order.duplicateOfOrderId}. Dispatch is blocked.`,
          requiredNextAction: 'Route duplicate order cancellation through request_action_approval.',
        };
      }
      if (order.paymentStatus !== 'verified') {
        return {
          allowed: false,
          policyCode: 'DISPATCH_UNVERIFIED_PAYMENT_BLOCKED',
          reason: `Cannot dispatch ${order.orderId} while paymentStatus is '${order.paymentStatus}'.`,
          requiredNextAction: 'Verify payment before fulfilment dispatch.',
        };
      }
      if (order.inventoryStatus !== 'allocated' && order.inventoryStatus !== 'reassigned') {
        return {
          allowed: false,
          policyCode: 'DISPATCH_UNALLOCATED_STOCK_BLOCKED',
          reason: `Cannot dispatch ${order.orderId} while inventoryStatus is '${order.inventoryStatus}'.`,
          requiredNextAction: 'Ensure inventory is allocated or reassigned via approval before dispatch.',
        };
      }
    }
  }

  if (params.toolName === 'trigger_workflow') {
    const workflowId = typeof params.args.workflowId === 'string' ? params.args.workflowId : '';
    const tpl = workflowId
      ? await getCollection<WorkflowTemplate>('workflows').findOne({ workflowId })
      : null;
    if (!tpl || !tpl.enabled) {
      return {
        allowed: false,
        policyCode: 'INVALID_WORKFLOW_TEMPLATE',
        reason: `Workflow '${workflowId}' is missing or disabled.`,
        requiredNextAction: 'Choose an active workflow template from WF-01 through WF-06.',
      };
    }
  }

  return { allowed: true };
}

async function logBlockedToolAttempt(params: {
  sessionId: string;
  toolName: string;
  args: Record<string, unknown>;
  policy: PolicyEvaluationResult;
}): Promise<ToolExecutionLog> {
  const log: ToolExecutionLog = {
    toolExecutionId: `TOOL-${crypto.randomBytes(2).toString('hex').toUpperCase()}${Date.now().toString().slice(-4)}`,
    sessionId: params.sessionId,
    toolName: params.toolName,
    source: 'agent_loop',
    inputParams: params.args,
    status: 'blocked',
    resultSummary: `Policy blocked [${params.policy.policyCode}]: ${params.policy.reason}`,
    durationMs: 1,
    errorDetails: params.policy.reason,
    timestamp: new Date().toISOString(),
  };
  await getCollection<ToolExecutionLog>('toolExecutions').insertOne(log);
  return log;
}

export interface GeminiErrorInfo {
  errorCode:
    | 'GEMINI_QUOTA_EXHAUSTED'
    | 'GEMINI_RATE_LIMITED'
    | 'GEMINI_AUTH_ERROR'
    | 'GEMINI_BAD_REQUEST'
    | 'GEMINI_TRANSIENT_ERROR'
    | 'GEMINI_UNAVAILABLE';
  statusCode: number;
  isQuotaExhausted: boolean;
  isRetryable: boolean;
  retryAfterSeconds?: number;
  userMessage: string;
  rawSummary: string;
}

export class GeminiAgentError extends Error {
  statusCode: number;
  errorCode: GeminiErrorInfo['errorCode'];
  retryAfterSeconds?: number;
  canUseManualFallback: boolean;
  detectedOrderIds: string[];
  session?: AgentSessionRecord;

  constructor(params: {
    message: string;
    statusCode: number;
    errorCode: GeminiErrorInfo['errorCode'];
    retryAfterSeconds?: number;
    canUseManualFallback?: boolean;
    detectedOrderIds?: string[];
    session?: AgentSessionRecord;
  }) {
    super(params.message);
    this.name = 'GeminiAgentError';
    this.statusCode = params.statusCode;
    this.errorCode = params.errorCode;
    this.retryAfterSeconds = params.retryAfterSeconds;
    this.canUseManualFallback = params.canUseManualFallback ?? true;
    this.detectedOrderIds = params.detectedOrderIds ?? [];
    this.session = params.session;
  }
}

export type GenerateContentFn = (
  request: Parameters<GoogleGenAI['models']['generateContent']>[0]
) => ReturnType<GoogleGenAI['models']['generateContent']>;

export function extractRetryAfterSeconds(rawMessage: string): number | undefined {
  const jsonDelayMatch = rawMessage.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (jsonDelayMatch) {
    const val = Math.ceil(Number(jsonDelayMatch[1]));
    if (Number.isFinite(val) && val > 0) return val;
  }
  const textDelayMatch = rawMessage.match(/retry\s+(?:in|after)\s+(\d+(?:\.\d+)?)\s*(?:s|sec|seconds?)/i);
  if (textDelayMatch) {
    const val = Math.ceil(Number(textDelayMatch[1]));
    if (Number.isFinite(val) && val > 0) return val;
  }
  const headerMatch = rawMessage.match(/retry-after\s*[:=]\s*(\d+)/i);
  if (headerMatch) {
    const val = Number(headerMatch[1]);
    if (Number.isFinite(val) && val > 0) return val;
  }
  return undefined;
}

function getErrorHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const obj = err as Record<string, unknown>;
  if (typeof obj.status === 'number') return obj.status;
  if (typeof obj.statusCode === 'number') return obj.statusCode;
  if (obj.error && typeof obj.error === 'object' && typeof (obj.error as Record<string, unknown>).code === 'number') {
    return (obj.error as Record<string, unknown>).code as number;
  }
  return undefined;
}

export function classifyGeminiError(err: unknown): GeminiErrorInfo {
  const rawMessage = err instanceof Error ? err.message : String(err || 'Gemini API request failed');
  const sanitizedRaw = rawMessage.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]').slice(0, 320);
  const lower = rawMessage.toLowerCase();
  const httpStatus = getErrorHttpStatus(err);
  const retryAfterSeconds = extractRetryAfterSeconds(rawMessage);

  const isQuotaOr429 =
    httpStatus === 429 ||
    lower.includes('resource_exhausted') ||
    lower.includes('429') ||
    lower.includes('quota') ||
    lower.includes('rate limit') ||
    lower.includes('exceeded your current quota');

  if (isQuotaOr429) {
    const retryNote = retryAfterSeconds
      ? ` Retry suggested in ~${retryAfterSeconds}s.`
      : ' Daily free-tier request limit may be reached until quota resets.';
    return {
      errorCode: 'GEMINI_QUOTA_EXHAUSTED',
      statusCode: 429,
      isQuotaExhausted: true,
      isRetryable: false,
      retryAfterSeconds,
      userMessage: `Gemini API quota exhausted (HTTP 429 RESOURCE_EXHAUSTED on gemini-4-hydrogen). Automatic retries were skipped to preserve quota.${retryNote} Use "Manual MCP Inspect (No AI)" for a read-only MCP tool investigation.`,
      rawSummary: sanitizedRaw,
    };
  }

  if (
    httpStatus === 401 ||
    httpStatus === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('permission_denied') ||
    lower.includes('unauthenticated')
  ) {
    return {
      errorCode: 'GEMINI_AUTH_ERROR',
      statusCode: 502,
      isQuotaExhausted: false,
      isRetryable: false,
      userMessage: 'Gemini API authentication failed. Verify GEMINI_API_KEY configuration in Settings > Secrets.',
      rawSummary: sanitizedRaw,
    };
  }

  if (
    httpStatus === 400 ||
    httpStatus === 404 ||
    lower.includes('invalid_argument') ||
    lower.includes('bad request')
  ) {
    return {
      errorCode: 'GEMINI_BAD_REQUEST',
      statusCode: 502,
      isQuotaExhausted: false,
      isRetryable: false,
      userMessage: `Gemini API rejected the agent request (${sanitizedRaw.slice(0, 140)}).`,
      rawSummary: sanitizedRaw,
    };
  }

  const isTransient =
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    lower.includes('503') ||
    lower.includes('502') ||
    lower.includes('504') ||
    lower.includes('timeout') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset') ||
    lower.includes('unavailable');

  if (isTransient) {
    return {
      errorCode: 'GEMINI_TRANSIENT_ERROR',
      statusCode: 502,
      isQuotaExhausted: false,
      isRetryable: true,
      retryAfterSeconds,
      userMessage: 'Gemini API is temporarily unavailable. Please try again shortly or use Manual MCP Inspect.',
      rawSummary: sanitizedRaw,
    };
  }

  return {
    errorCode: 'GEMINI_UNAVAILABLE',
    statusCode: 502,
    isQuotaExhausted: false,
    isRetryable: false,
    userMessage: `Gemini API request failed cleanly: ${sanitizedRaw.slice(0, 160)}`,
    rawSummary: sanitizedRaw,
  };
}

async function generateContentWithRetry(
  generateFn: GenerateContentFn,
  request: Parameters<GoogleGenAI['models']['generateContent']>[0],
  onAttempt?: () => void
) {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 2; attempt++) {
    onAttempt?.();
    try {
      return await generateFn(request);
    } catch (err) {
      lastErr = err;
      const classified = classifyGeminiError(err);
      // NEVER retry 429 / RESOURCE_EXHAUSTED or non-transient 4xx errors
      if (attempt < 2 && classified.isRetryable && !classified.isQuotaExhausted) {
        await new Promise((r) => setTimeout(r, 400));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Gemini API request failed');
}

function summarizePrefetchedOrder(parsed: unknown): Record<string, unknown> {
  if (!parsed || typeof parsed !== 'object') return { raw: parsed };
  const data = parsed as {
    order?: Order;
    payments?: Array<{ paymentId: string; status: string; amount: number; verified: boolean; mismatchDetected: boolean }>;
    shipment?: { shipmentId: string; status: string; carrier: string; trackingNumber: string; delayHours: number; failureReason?: string } | null;
  };
  if (!data.order) return { raw: parsed };
  return {
    orderId: data.order.orderId,
    customerName: data.order.customerName,
    totalAmount: data.order.totalAmount,
    orderStatus: data.order.orderStatus,
    paymentStatus: data.order.paymentStatus,
    inventoryStatus: data.order.inventoryStatus,
    fulfilmentStatus: data.order.fulfilmentStatus,
    deliveryStatus: data.order.deliveryStatus,
    assignedWarehouseId: data.order.assignedWarehouseId || null,
    duplicateOfOrderId: data.order.duplicateOfOrderId || null,
    items: data.order.products.map((p) => ({ sku: p.sku, productId: p.productId, qty: p.quantity, price: p.unitPrice })),
    payments: (data.payments || []).map((p) => ({
      paymentId: p.paymentId,
      status: p.status,
      amount: p.amount,
      verified: p.verified,
      mismatchDetected: p.mismatchDetected,
    })),
    shipment: data.shipment
      ? {
          shipmentId: data.shipment.shipmentId,
          status: data.shipment.status,
          delayHours: data.shipment.delayHours,
          failureReason: data.shipment.failureReason || null,
        }
      : null,
  };
}

export async function runOrderPilotAgent(params: {
  instruction: string;
  actor: string;
  generateContentFn?: GenerateContentFn;
}): Promise<AgentSessionRecord> {
  const t0 = Date.now();
  const sessionId = `SES-${crypto.randomBytes(2).toString('hex').toUpperCase()}${Date.now().toString().slice(-4)}`;
  const steps: AgentStepTrace[] = [];
  const createdApprovalIds: string[] = [];
  const touchedOrderIds = new Set<string>();
  const seenMutatingCalls = new Set<string>();
  const entities = extractOperationalEntities(params.instruction);
  let toolsDiscoveredCount = 0;
  let toolsExecutedCount = 0;
  let geminiCallsCount = 0;

  if (!params.generateContentFn && (!ENV.GEMINI_API_KEY || ENV.GEMINI_API_KEY === 'MY_GEMINI_API_KEY')) {
    throw new GeminiAgentError({
      message:
        'GEMINI_API_KEY is not configured in server secrets. Add it in Settings > Secrets, or use Manual MCP Inspect (No AI).',
      statusCode: 502,
      errorCode: 'GEMINI_AUTH_ERROR',
      canUseManualFallback: true,
      detectedOrderIds: entities.orderIds,
    });
  }

  try {
    // Stage 1: Context Understanding (grounded via cached MCP metrics resource + operational policies + order prefetch)
    const tCtx = Date.now();
    for (const id of entities.orderIds) {
      touchedOrderIds.add(id);
    }

    const [settings, metricsRes] = await Promise.all([
      getOperationalSettings(),
      readMcpResource('orderpilot://operations/metrics').catch(() => null),
    ]);

    let metricsSnapshotText = '{}';
    if (
      metricsRes &&
      typeof metricsRes === 'object' &&
      'contents' in metricsRes &&
      Array.isArray((metricsRes as { contents?: Array<{ text?: string }> }).contents)
    ) {
      const rawText = (metricsRes as { contents: Array<{ text?: string }> }).contents[0]?.text || '{}';
      try {
        metricsSnapshotText = JSON.stringify(JSON.parse(rawText));
      } catch {
        metricsSnapshotText = rawText;
      }
    }

    // Grounded MCP prefetch for 1-2 explicit order references to avoid wasting Turn 1 just fetching order details
    const prefetchedOrders: Record<string, unknown>[] = [];
    for (const orderId of entities.orderIds.slice(0, 2)) {
      toolsExecutedCount += 1;
      const prefetchRes = await callMcpTool({
        toolName: 'get_order_details',
        args: { orderId },
        sessionId,
        source: 'agent_loop',
      });
      if (!prefetchRes.isError) {
        prefetchedOrders.push(summarizePrefetchedOrder(prefetchRes.parsedResult));
      } else {
        prefetchedOrders.push({ orderId, notFoundOrError: prefetchRes.parsedResult });
      }
      steps.push({
        stepNumber: steps.length + 1,
        phase: 'context',
        summary: `Pre-fetched MCP order snapshot for ${orderId}: ${prefetchRes.log.resultSummary}`,
        toolName: 'get_order_details',
        toolInput: { orderId },
        toolStatus: prefetchRes.log.status,
        durationMs: prefetchRes.durationMs,
      });
    }

    steps.push({
      stepNumber: steps.length + 1,
      phase: 'context',
      summary: `Extracted entities (Orders: ${entities.orderIds.join(', ') || 'none'}, Exceptions: ${entities.exceptionIds.join(', ') || 'none'}, SKUs: ${entities.skus.join(', ') || 'none'}) and loaded MCP operational KPIs & approval thresholds ($${settings.requireApprovalAboveAmount}, stuck>${settings.stuckOrderThresholdHours}h).`,
      durationMs: Date.now() - tCtx,
    });

    // Stage 2: Dynamic MCP Tool Discovery over Streamable HTTP (5-min TTL cached)
    const tDisc = Date.now();
    const caps = await discoverMcpCapabilities({ forceRefresh: false });
    toolsDiscoveredCount = caps.tools.length;
    const discoveredToolNames = new Set(caps.tools.map((t) => t.name));

    steps.push({
      stepNumber: steps.length + 1,
      phase: 'tool_discovery',
      summary: `${caps.cached ? 'Reused cached' : 'Connected to'} ${caps.serverVersion?.name || 'orderpilot-mcp-server'} (${caps.transport}) capabilities: ${caps.tools.length} tools, ${caps.resources.length} resources, ${caps.prompts.length} prompts.`,
      durationMs: Date.now() - tDisc,
    });

    const functionDeclarations: FunctionDeclaration[] = caps.tools.map((t) => ({
      name: t.name,
      description: t.description || t.name,
      parametersJsonSchema: sanitizeJsonSchema(t.inputSchema),
    }));

    let generateFn: GenerateContentFn;
    if (params.generateContentFn) {
      generateFn = params.generateContentFn;
    } else {
      const ai = new GoogleGenAI({
        apiKey: ENV.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
      generateFn = ai.models.generateContent.bind(ai.models);
    }

    const promptLines = [
      `Operational Request: ${params.instruction}`,
      `Detected References: Orders=[${entities.orderIds.join(', ')}], Exceptions=[${entities.exceptionIds.join(', ')}], SKUs=[${entities.skus.join(', ')}]`,
      `Active Operational Policy: autoResolveSafeExceptions=${settings.autoResolveSafeExceptions}, requireApprovalAboveAmount=$${settings.requireApprovalAboveAmount}, stuckOrderThresholdHours=${settings.stuckOrderThresholdHours}h, maxWorkflowRetries=${settings.maxWorkflowRetries}`,
      `Live MCP Operational Metrics Snapshot: ${metricsSnapshotText}`,
    ];
    if (prefetchedOrders.length > 0) {
      promptLines.push(`Pre-fetched Order Details via MCP (do not re-call get_order_details for these): ${JSON.stringify(prefetchedOrders)}`);
    }
    const groundedUserPrompt = promptLines.join('\n');

    const contents: Content[] = [
      {
        role: 'user',
        parts: [{ text: groundedUserPrompt }],
      },
    ];

    let finalResponse = '';

    // Stages 3-6: Bounded Multi-Step Tool Selection -> Execution -> Result Analysis -> Next Action
    for (let iter = 1; iter <= MAX_ITERATIONS; iter++) {
      const response = await generateContentWithRetry(
        generateFn,
        {
          model: 'gemini-4-hydrogen',
          contents,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            tools: [{ functionDeclarations }],
            thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          },
        },
        () => {
          geminiCallsCount += 1;
        }
      );

      const candidateContent = response.candidates?.[0]?.content;
      if (candidateContent) {
        contents.push(candidateContent);
      }

      const calls = response.functionCalls;
      if (!calls || calls.length === 0) {
        finalResponse = (response.text || '').trim() || 'Completed investigation with no further actions required.';
        break;
      }

      const responseParts: Part[] = [];
      let iterSucceeded = 0;
      let iterFailed = 0;
      let iterBlocked = 0;

      for (const fc of calls) {
        const toolName = fc.name || 'unknown_tool';
        const args = (fc.args && typeof fc.args === 'object' ? fc.args : {}) as Record<string, unknown>;
        if (typeof args.orderId === 'string' && args.orderId.trim()) {
          touchedOrderIds.add(args.orderId.trim().toUpperCase());
        }

        const policy = await evaluateAgentToolPolicy({
          toolName,
          args,
          discoveredToolNames,
          seenMutatingCalls,
          totalToolCalls: toolsExecutedCount,
          maxToolCalls: MAX_TOTAL_TOOL_CALLS,
        });

        if (!policy.allowed) {
          iterBlocked += 1;
          const blockedLog = await logBlockedToolAttempt({
            sessionId,
            toolName,
            args,
            policy,
          });
          steps.push({
            stepNumber: steps.length + 1,
            phase: policy.policyCode?.includes('APPROVAL') ? 'approval_gate' : 'tool_execution',
            summary: blockedLog.resultSummary,
            toolName,
            toolInput: args,
            toolStatus: 'blocked',
            durationMs: blockedLog.durationMs,
          });
          responseParts.push({
            functionResponse: {
              id: fc.id,
              name: toolName,
              response: {
                output: {
                  blocked: true,
                  policyCode: policy.policyCode,
                  reason: policy.reason,
                  requiredNextAction: policy.requiredNextAction,
                },
              },
            },
          });
          continue;
        }

        toolsExecutedCount += 1;
        if (MUTATING_TOOLS.has(toolName)) {
          seenMutatingCalls.add(`${toolName}:${stableStringify(args)}`);
        }

        const execRes = await callMcpTool({
          toolName,
          args,
          sessionId,
          source: 'agent_loop',
        });

        if (execRes.log.status === 'succeeded') {
          iterSucceeded += 1;
        } else {
          iterFailed += 1;
        }

        if (
          toolName === 'request_action_approval' &&
          !execRes.isError &&
          typeof execRes.parsedResult === 'object' &&
          execRes.parsedResult !== null &&
          'approval' in execRes.parsedResult
        ) {
          const apr = (execRes.parsedResult as { approval?: { approvalId?: string } }).approval;
          if (apr?.approvalId) {
            createdApprovalIds.push(apr.approvalId);
          }
        }

        steps.push({
          stepNumber: steps.length + 1,
          phase: toolName === 'request_action_approval' ? 'approval_gate' : 'tool_execution',
          summary: execRes.log.resultSummary,
          toolName,
          toolInput: args,
          toolStatus: execRes.log.status,
          durationMs: execRes.durationMs,
        });

        responseParts.push({
          functionResponse: {
            id: fc.id,
            name: toolName,
            response: { output: execRes.parsedResult },
          },
        });
      }

      // Explicit Result Analysis & Next Action Trace
      steps.push({
        stepNumber: steps.length + 1,
        phase: 'analysis',
        summary: `Iteration ${iter}/${MAX_ITERATIONS} (${geminiCallsCount} Gemini call(s)): Analyzed ${calls.length} MCP tool result(s) (${iterSucceeded} succeeded, ${iterBlocked} policy-blocked, ${iterFailed} failed). ${
          iter === MAX_ITERATIONS
            ? 'Reached iteration cap; preparing final verified report.'
            : iterBlocked > 0
            ? 'Adjusting plan to satisfy backend policy guardrails.'
            : 'Continuing reasoning toward next operational action or final synthesis.'
        }`,
      });

      contents.push({
        role: 'user',
        parts: responseParts,
      });

      if (iter === MAX_ITERATIONS) {
        finalResponse =
          `Reached the bounded execution limit (${MAX_ITERATIONS} reasoning iterations, ${geminiCallsCount} Gemini calls). Review the executed MCP tool logs and Approval Centre for queued actions.`;
      }
    }

    // Stage 7: Post-Execution State Verification against Persisted Database Records
    const tVer = Date.now();
    const verifiedOrderNotes: string[] = [];
    for (const orderId of Array.from(touchedOrderIds).slice(0, 4)) {
      const ord = await getCollection<Order>('orders').findOne({ orderId });
      if (ord) {
        verifiedOrderNotes.push(
          `${ord.orderId}(status=${ord.orderStatus}, payment=${ord.paymentStatus}, inv=${ord.inventoryStatus})`
        );
      }
    }

    const verifiedApprovals: string[] = [];
    for (const aprId of createdApprovalIds) {
      const apr = await getCollection<ApprovalRequest>('approvals').findOne({ approvalId: aprId });
      if (apr) {
        verifiedApprovals.push(`${apr.approvalId}:${apr.status}`);
      }
    }

    steps.push({
      stepNumber: steps.length + 1,
      phase: 'verification',
      summary: `Verified persisted state after ${toolsExecutedCount} MCP execution(s) and ${geminiCallsCount} Gemini call(s). Orders checked: [${verifiedOrderNotes.join('; ') || 'summary query'}]. Queued approvals confirmed: [${verifiedApprovals.join(', ') || 'none'}].`,
      durationMs: Date.now() - tVer,
    });

    const sessionRecord: AgentSessionRecord = {
      sessionId,
      instruction: params.instruction,
      actor: params.actor,
      model: 'gemini-4-hydrogen',
      status: createdApprovalIds.length > 0 ? 'awaiting_approval' : 'completed',
      steps,
      toolsDiscoveredCount,
      toolsExecutedCount,
      geminiCallsCount,
      finalResponse,
      createdApprovalIds,
      totalDurationMs: Date.now() - t0,
      createdAt: new Date().toISOString(),
    };

    await getCollection<AgentSessionRecord>('agentSessions').insertOne(sessionRecord);
    await recordAuditLog({
      actor: 'OrderPilot AI Agent',
      actorRole: 'autonomous_agent',
      action: 'agent.session_completed',
      entityType: 'agent',
      entityId: sessionId,
      summary: `Completed instruction "${params.instruction.slice(0, 70)}" (${geminiCallsCount} Gemini call(s), ${toolsExecutedCount} MCP tools, ${createdApprovalIds.length} approval(s) queued)`,
      metadata: {
        geminiCallsCount,
        toolsExecutedCount,
      },
    });

    return sessionRecord;
  } catch (err) {
    const classified = classifyGeminiError(err);
    steps.push({
      stepNumber: steps.length + 1,
      phase: 'verification',
      summary: `Agent execution halted cleanly (${classified.errorCode}): ${classified.userMessage}`,
      toolStatus: 'failed',
    });

    const failedRecord: AgentSessionRecord = {
      sessionId,
      instruction: params.instruction,
      actor: params.actor,
      model: 'gemini-4-hydrogen',
      status: 'failed',
      steps,
      toolsDiscoveredCount,
      toolsExecutedCount,
      geminiCallsCount,
      finalResponse: classified.userMessage,
      createdApprovalIds,
      totalDurationMs: Date.now() - t0,
      createdAt: new Date().toISOString(),
    };

    await getCollection<AgentSessionRecord>('agentSessions').insertOne(failedRecord);
    await recordAuditLog({
      actor: 'OrderPilot AI Agent',
      actorRole: 'autonomous_agent',
      action: 'agent.session_failed',
      entityType: 'agent',
      entityId: sessionId,
      summary: `Agent session ${sessionId} failed [${classified.errorCode}] after ${geminiCallsCount} Gemini call(s): ${classified.rawSummary.slice(0, 110)}`,
      metadata: {
        errorCode: classified.errorCode,
        retryAfterSeconds: classified.retryAfterSeconds,
        geminiCallsCount,
      },
    });

    throw new GeminiAgentError({
      message: classified.userMessage,
      statusCode: classified.statusCode,
      errorCode: classified.errorCode,
      retryAfterSeconds: classified.retryAfterSeconds,
      canUseManualFallback: true,
      detectedOrderIds: entities.orderIds,
      session: failedRecord,
    });
  }
}

export async function runManualMcpInvestigation(params: {
  instruction: string;
  orderId?: string;
  actor: string;
}): Promise<ManualMcpInvestigationResult> {
  const t0 = Date.now();
  const entities = extractOperationalEntities(`${params.orderId || ''} ${params.instruction}`);
  const explicitOrderId = params.orderId?.trim().toUpperCase();
  const targetOrderIds = Array.from(
    new Set([...(explicitOrderId ? [explicitOrderId] : []), ...entities.orderIds])
  ).slice(0, 2);

  const toolsExecuted: ManualMcpInvestigationToolOutput[] = [];
  const findings: string[] = [];

  const execReadOnlyTool = async (toolName: string, args: Record<string, unknown>) => {
    const res = await callMcpTool({
      toolName,
      args,
      source: 'direct_mcp',
    });
    toolsExecuted.push({
      toolName,
      inputParams: args,
      durationMs: res.durationMs,
      isError: res.isError,
      result: res.parsedResult,
    });
    return res;
  };

  let allExceptions: OperationalException[] = [];
  try {
    const excRes = (await readMcpResource('orderpilot://exceptions')) as {
      contents?: Array<{ text?: string }>;
    };
    const raw = excRes?.contents?.[0]?.text;
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        allExceptions = parsed as OperationalException[];
      }
    }
  } catch {
    allExceptions = [];
  }

  if (targetOrderIds.length > 0) {
    for (const orderId of targetOrderIds) {
      const detailsRes = await execReadOnlyTool('get_order_details', { orderId });
      if (detailsRes.isError) {
        findings.push(`Order ${orderId}: Not found or unavailable via get_order_details.`);
        continue;
      }

      const details = detailsRes.parsedResult as {
        order?: Order;
        payments?: Array<{ paymentId: string; status: string; amount: number; mismatchDetected: boolean }>;
        shipment?: { shipmentId: string; status: string; carrier: string; trackingNumber: string; delayHours: number; failureReason?: string } | null;
      };
      const ord = details.order;
      if (ord) {
        findings.push(
          `Order ${ord.orderId} (${ord.customerName}, $${ord.totalAmount.toFixed(2)}): orderStatus=${ord.orderStatus}, paymentStatus=${ord.paymentStatus}, inventoryStatus=${ord.inventoryStatus}, fulfilmentStatus=${ord.fulfilmentStatus}, deliveryStatus=${ord.deliveryStatus}, warehouse=${ord.assignedWarehouseId || 'unassigned'}${ord.duplicateOfOrderId ? `, duplicateOf=${ord.duplicateOfOrderId}` : ''}.`
        );
      }

      const payRes = await execReadOnlyTool('verify_payment', { orderId, syncIfSafe: false });
      if (!payRes.isError && payRes.parsedResult && typeof payRes.parsedResult === 'object') {
        const pay = payRes.parsedResult as { summary?: string; recommendation?: string };
        if (pay.summary) {
          findings.push(`Payment check (${orderId}): ${pay.summary}${pay.recommendation ? ` Recommendation: ${pay.recommendation}` : ''}`);
        }
      }

      const delRes = await execReadOnlyTool('check_delivery_status', { orderId });
      if (!delRes.isError && delRes.parsedResult && typeof delRes.parsedResult === 'object') {
        const del = delRes.parsedResult as {
          isDelayed?: boolean;
          isFailed?: boolean;
          shipment?: { shipmentId?: string; status?: string; carrier?: string; trackingNumber?: string; delayHours?: number; failureReason?: string } | null;
        };
        if (del.shipment) {
          findings.push(
            `Shipment (${orderId}): ${del.shipment.shipmentId} [${del.shipment.status}] via ${del.shipment.carrier} (${del.shipment.trackingNumber})${del.isDelayed ? ` — delayed ${del.shipment.delayHours}h` : ''}${del.isFailed ? ` — failed: ${del.shipment.failureReason || 'carrier exception'}` : ''}.`
          );
        } else {
          findings.push(`Shipment (${orderId}): No shipment record dispatched yet.`);
        }
      }

      const riskRes = await execReadOnlyTool('analyze_order_risk', { orderId });
      if (!riskRes.isError && riskRes.parsedResult && typeof riskRes.parsedResult === 'object') {
        const risk = riskRes.parsedResult as { riskLevel?: string; riskFactors?: string[] };
        const factorText = risk.riskFactors && risk.riskFactors.length > 0 ? risk.riskFactors.join('; ') : 'no elevated risk factors';
        findings.push(`Risk assessment (${orderId}): ${String(risk.riskLevel || 'unknown').toUpperCase()} (${factorText}).`);
      }

      const firstSku = ord?.products?.[0]?.sku;
      const lowerInstr = params.instruction.toLowerCase();
      if (
        firstSku &&
        (ord?.inventoryStatus === 'shortage' ||
          ord?.inventoryStatus === 'unallocated' ||
          lowerInstr.includes('inventory') ||
          lowerInstr.includes('stock') ||
          lowerInstr.includes('shortage') ||
          lowerInstr.includes('hub'))
      ) {
        const invRes = await execReadOnlyTool('check_inventory', { sku: firstSku });
        if (!invRes.isError && invRes.parsedResult && typeof invRes.parsedResult === 'object') {
          const invData = invRes.parsedResult as {
            inventory?: Array<{
              product?: { sku?: string };
              warehouses?: Array<{ warehouseId: string; availableQuantity: number }>;
            }>;
          };
          const firstItem = invData.inventory?.[0];
          if (firstItem?.warehouses) {
            const stockLine = firstItem.warehouses
              .map((w) => `${w.warehouseId}:${w.availableQuantity}`)
              .join(', ');
            findings.push(`Inventory (${firstSku}): Available across hubs [${stockLine}].`);
          }
        }
      }

      const orderExceptions = allExceptions.filter((e) => e.orderId === orderId);
      if (orderExceptions.length > 0) {
        for (const exc of orderExceptions.slice(0, 4)) {
          findings.push(
            `Persisted exception ${exc.exceptionId} [${exc.status}, ${exc.severity}]: ${exc.title} — ${exc.recommendedResolution}`
          );
        }
      } else {
        findings.push(`Persisted exceptions (${orderId}): None currently recorded.`);
      }
    }
  } else {
    const metricsRes = await execReadOnlyTool('get_operational_metrics', {});
    if (!metricsRes.isError && metricsRes.parsedResult && typeof metricsRes.parsedResult === 'object') {
      const m = metricsRes.parsedResult as Record<string, unknown>;
      findings.push(
        `Live operational metrics: ${m.totalOrders ?? 0} total orders, ${m.awaitingFulfilment ?? 0} awaiting fulfilment, ${m.activeExceptions ?? 0} active exceptions, ${m.pendingApprovals ?? 0} pending approvals, ${m.inventoryShortages ?? 0} inventory shortages.`
      );
    }

    const lower = params.instruction.toLowerCase();
    const searchArgs: Record<string, unknown> = { limit: 15 };
    if (lower.includes('verified') || lower.includes('successful payment')) {
      searchArgs.paymentStatus = 'verified';
    }
    if (lower.includes('pending fulfilment') || lower.includes('pending fulfillment')) {
      searchArgs.fulfilmentStatus = 'awaiting';
    } else if (lower.includes('delayed')) {
      searchArgs.deliveryStatus = 'delayed';
    } else if (lower.includes('exception')) {
      searchArgs.orderStatus = 'exception';
    }

    const searchRes = await execReadOnlyTool('search_orders', searchArgs);
    if (!searchRes.isError && searchRes.parsedResult && typeof searchRes.parsedResult === 'object') {
      const s = searchRes.parsedResult as { count?: number; orders?: Order[] };
      const sampleIds = (s.orders || []).slice(0, 6).map((o) => `${o.orderId} (${o.orderStatus})`).join(', ');
      findings.push(
        `Order query matched ${s.count ?? 0} order(s)${sampleIds ? `: ${sampleIds}` : '.'}`
      );
    }

    if (
      lower.includes('inventory') ||
      lower.includes('stock') ||
      lower.includes('shortage') ||
      lower.includes('warehouse')
    ) {
      const invRes = await execReadOnlyTool('check_inventory', {});
      if (!invRes.isError && invRes.parsedResult && typeof invRes.parsedResult === 'object') {
        const inv = invRes.parsedResult as {
          inventory?: Array<{ product?: { sku?: string; name?: string }; lowStockWarehouses?: string[] }>;
        };
        const lowItems = (inv.inventory || []).filter((item) => (item.lowStockWarehouses || []).length > 0);
        findings.push(
          `Inventory scan: ${lowItems.length} product(s) flagged with low stock (${lowItems.map((i) => i.product?.sku).filter(Boolean).join(', ') || 'none'}).`
        );
      }
    }

    const activeExcs = allExceptions.filter((e) => e.status === 'open' || e.status === 'investigating' || e.status === 'awaiting_approval');
    findings.push(
      `Active persisted exceptions (${activeExcs.length}): ${
        activeExcs
          .slice(0, 5)
          .map((e) => `${e.exceptionId} (${e.orderId || e.productId || 'system'}: ${e.title})`)
          .join('; ') || 'none'
      }.`
    );
  }

  await recordAuditLog({
    actor: params.actor,
    actorRole: 'operator',
    action: 'mcp.manual_investigation_readonly',
    entityType: 'agent',
    entityId: targetOrderIds[0] || 'MANUAL-MCP',
    summary: `Ran Manual MCP Investigation (Read-Only, 0 Gemini calls) for "${params.instruction.slice(0, 70)}" (${toolsExecuted.length} MCP tools)`,
    metadata: {
      mode: 'manual_mcp_readonly',
      aiUsed: false,
      targetOrderIds,
      toolsCount: toolsExecuted.length,
    },
  });

  return {
    mode: 'manual_mcp_readonly',
    aiUsed: false,
    label: 'Manual MCP Investigation (Read-Only · No AI)',
    instruction: params.instruction,
    targetOrderIds,
    executedAt: new Date().toISOString(),
    totalDurationMs: Date.now() - t0,
    toolsExecuted,
    findings,
    note: 'Executed directly via OrderPilot MCP read-only tools without Gemini AI. Zero database records were modified.',
  };
}
