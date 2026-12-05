import crypto from 'crypto';
import { GoogleGenAI, type Content, type FunctionDeclaration, type Part } from '@google/genai';
import type {
  AgentSessionRecord,
  AgentStepTrace,
  ApprovalRequest,
  Order,
  ToolExecutionLog,
  WorkflowTemplate,
} from '../../shared/types.ts';
import { ENV } from '../config/env.ts';
import { getCollection } from '../db/connection.ts';
import { callMcpTool, discoverMcpCapabilities, readMcpResource } from '../mcp/mcpClient.ts';
import { getOperationalSettings, recordAuditLog } from '../services/auditService.ts';

const MAX_ITERATIONS = 8;
const MAX_TOTAL_TOOL_CALLS = 16;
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
1. NEVER invent or guess order IDs, payment records, inventory counts, tracking statuses, or tool results. Always query MCP tools first.
2. NEVER claim an action succeeded unless the MCP tool returned confirmation.
3. NEVER bypass human approval for sensitive actions (refunds, order cancellations, cross-warehouse inventory reassignments, or customer compensation). Always use 'request_action_approval' for those and clearly explain that the action is queued in the Approval Centre.
4. For safe non-destructive actions (such as syncing a verified payment to a pending order via verify_payment with syncIfSafe=true, checking inventory, detecting exceptions, or sending a simulated customer delay notice via recommend_resolution with executeSafeAction=true), you may execute them and verify the updated state.
5. If a server-side policy guardrail blocks an action, respect the guardrail and pivot to the required compliant tool (for example 'request_action_approval').
6. Keep your final explanation concise, factual, and grounded strictly in the tool outputs observed during this session.`;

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

function isTransientGeminiError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('429') ||
    msg.includes('503') ||
    msg.includes('502') ||
    msg.includes('rate limit') ||
    msg.includes('timeout') ||
    msg.includes('econnreset') ||
    msg.includes('unavailable')
  );
}

async function generateContentWithRetry(
  ai: GoogleGenAI,
  request: Parameters<GoogleGenAI['models']['generateContent']>[0]
) {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await ai.models.generateContent(request);
    } catch (err) {
      lastErr = err;
      if (attempt < 3 && isTransientGeminiError(err)) {
        await new Promise((r) => setTimeout(r, 350 * Math.pow(2, attempt - 1)));
        continue;
      }
      throw err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Gemini API request failed');
}

export async function runOrderPilotAgent(params: {
  instruction: string;
  actor: string;
}): Promise<AgentSessionRecord> {
  const t0 = Date.now();
  const sessionId = `SES-${crypto.randomBytes(2).toString('hex').toUpperCase()}${Date.now().toString().slice(-4)}`;
  const steps: AgentStepTrace[] = [];
  const createdApprovalIds: string[] = [];
  const touchedOrderIds = new Set<string>();
  const seenMutatingCalls = new Set<string>();
  let toolsDiscoveredCount = 0;
  let toolsExecutedCount = 0;

  if (!ENV.GEMINI_API_KEY || ENV.GEMINI_API_KEY === 'MY_GEMINI_API_KEY') {
    throw new Error('GEMINI_API_KEY is not configured in server secrets. Add it in Settings > Secrets to run the Gemini AI Agent.');
  }

  try {
    // Stage 1: Context Understanding (grounded via MCP metrics resource + operational policies + entity extraction)
    const tCtx = Date.now();
    const entities = extractOperationalEntities(params.instruction);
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
      metricsSnapshotText =
        (metricsRes as { contents: Array<{ text?: string }> }).contents[0]?.text || '{}';
    }

    steps.push({
      stepNumber: steps.length + 1,
      phase: 'context',
      summary: `Extracted entities (Orders: ${entities.orderIds.join(', ') || 'none'}, Exceptions: ${entities.exceptionIds.join(', ') || 'none'}, SKUs: ${entities.skus.join(', ') || 'none'}) and loaded MCP operational KPIs & approval thresholds ($${settings.requireApprovalAboveAmount}, stuck>${settings.stuckOrderThresholdHours}h).`,
      durationMs: Date.now() - tCtx,
    });

    // Stage 2: Dynamic MCP Tool Discovery over Streamable HTTP
    const tDisc = Date.now();
    const caps = await discoverMcpCapabilities();
    toolsDiscoveredCount = caps.tools.length;
    const discoveredToolNames = new Set(caps.tools.map((t) => t.name));

    steps.push({
      stepNumber: steps.length + 1,
      phase: 'tool_discovery',
      summary: `Connected to ${caps.serverVersion?.name || 'orderpilot-mcp-server'} (${caps.transport}) and discovered ${caps.tools.length} tools, ${caps.resources.length} resources, and ${caps.prompts.length} prompts.`,
      durationMs: Date.now() - tDisc,
    });

    const functionDeclarations: FunctionDeclaration[] = caps.tools.map((t) => ({
      name: t.name,
      description: t.description || t.name,
      parametersJsonSchema: sanitizeJsonSchema(t.inputSchema),
    }));

    const ai = new GoogleGenAI({
      apiKey: ENV.GEMINI_API_KEY,
      httpOptions: {
        headers: {
          'User-Agent': 'aistudio-build',
        },
      },
    });

    const groundedUserPrompt = [
      `Operational Request: ${params.instruction}`,
      `Detected References: Orders=[${entities.orderIds.join(', ')}], Exceptions=[${entities.exceptionIds.join(', ')}], SKUs=[${entities.skus.join(', ')}]`,
      `Active Operational Policy: autoResolveSafeExceptions=${settings.autoResolveSafeExceptions}, requireApprovalAboveAmount=$${settings.requireApprovalAboveAmount}, stuckOrderThresholdHours=${settings.stuckOrderThresholdHours}h, maxWorkflowRetries=${settings.maxWorkflowRetries}`,
      `Live MCP Operational Metrics Snapshot: ${metricsSnapshotText}`,
    ].join('\n');

    const contents: Content[] = [
      {
        role: 'user',
        parts: [{ text: groundedUserPrompt }],
      },
    ];

    let finalResponse = '';

    // Stages 3-6: Bounded Multi-Step Tool Selection -> Execution -> Result Analysis -> Next Action
    for (let iter = 1; iter <= MAX_ITERATIONS; iter++) {
      const response = await generateContentWithRetry(ai, {
        model: 'gemini-4-hydrogen',
        contents,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          tools: [{ functionDeclarations }],
        },
      });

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
        summary: `Iteration ${iter}/${MAX_ITERATIONS}: Analyzed ${calls.length} MCP tool result(s) (${iterSucceeded} succeeded, ${iterBlocked} policy-blocked, ${iterFailed} failed). ${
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
          'Reached the bounded execution limit (8 reasoning iterations). Review the executed MCP tool logs and Approval Centre for queued actions.';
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
      summary: `Verified persisted state after ${toolsExecutedCount} MCP execution(s). Orders checked: [${verifiedOrderNotes.join('; ') || 'summary query'}]. Queued approvals confirmed: [${verifiedApprovals.join(', ') || 'none'}].`,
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
      summary: `Completed instruction "${params.instruction.slice(0, 70)}" (${toolsExecutedCount} MCP tools executed, ${createdApprovalIds.length} approval(s) queued)`,
    });

    return sessionRecord;
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Agent runtime execution failed';
    steps.push({
      stepNumber: steps.length + 1,
      phase: 'verification',
      summary: `Agent execution halted cleanly due to error: ${errMsg}`,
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
      finalResponse: `Execution stopped safely: ${errMsg}`,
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
      summary: `Agent session ${sessionId} failed: ${errMsg.slice(0, 110)}`,
    });

    throw new Error(errMsg);
  }
}
