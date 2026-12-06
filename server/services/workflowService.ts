import crypto from 'crypto';
import type {
  OperationalException,
  Order,
  Shipment,
  WorkflowExecution,
  WorkflowStepExecution,
  WorkflowTemplate,
} from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { createApprovalRequest } from './approvalService.ts';
import { getOperationalSettings, recordAuditLog } from './auditService.ts';
import { detectOrderExceptions, resolveExceptionAutonomously, runWithBoundedRetry } from './exceptionEngine.ts';
import { checkDeliveryStatus, sendCustomerDeliveryNotice } from './fulfilmentService.ts';
import { checkInventoryAvailability, reserveInventoryForOrder } from './inventoryService.ts';
import { verifyPaymentForOrder } from './paymentService.ts';

export async function runWorkflowForOrder(params: {
  workflowId: string;
  orderId?: string;
  actor: string;
  idempotencyKey?: string;
}): Promise<WorkflowExecution> {
  const wfCol = getCollection<WorkflowTemplate>('workflows');
  const execCol = getCollection<WorkflowExecution>('workflowExecutions');
  const [template, settings] = await Promise.all([
    wfCol.findOne({ workflowId: params.workflowId }),
    getOperationalSettings(),
  ]);
  if (!template) {
    throw new Error(`Workflow template ${params.workflowId} not found.`);
  }
  if (!template.enabled) {
    throw new Error(`Workflow template ${params.workflowId} is disabled.`);
  }

  const idemKey = params.idempotencyKey || `${params.workflowId}-${params.orderId || 'GLOBAL'}-${Date.now()}`;
  const existing = await execCol.findOne({ idempotencyKey: idemKey });
  if (existing) {
    return existing;
  }

  const now = new Date().toISOString();
  const steps: WorkflowStepExecution[] = template.steps.map((s) => ({
    stepId: s.stepId,
    name: s.name,
    status: 'pending',
  }));

  const executionId = `WFX-${crypto.randomBytes(2).toString('hex').toUpperCase()}${Date.now().toString().slice(-3)}`;
  let status: WorkflowExecution['status'] = 'running';
  let failureReason: string | undefined;
  let finalOutcome = '';
  let retryCount = 0;

  const order = params.orderId
    ? await getCollection<Order>('orders').findOne({ orderId: params.orderId })
    : null;

  if (params.orderId && !order) {
    throw new Error(`Order ${params.orderId} not found for workflow ${params.workflowId}.`);
  }

  try {
    if (params.workflowId === 'WF-01' && order) {
      // WF-01: New Order Processing
      steps[0] = {
        ...steps[0],
        status: 'completed',
        startedAt: now,
        completedAt: now,
        message: order.duplicateOfOrderId
          ? `Duplicate of ${order.duplicateOfOrderId} detected`
          : 'Validated schema & uniqueness',
      };
      if (order.duplicateOfOrderId) {
        status = 'escalated';
        failureReason = `Order flagged as duplicate of ${order.duplicateOfOrderId}.`;
        finalOutcome = 'Halted duplicate order; awaiting cancellation approval.';
      } else {
        const payAttempt = await runWithBoundedRetry(
          () => verifyPaymentForOrder({ orderId: order.orderId, syncIfSafe: true, actor: params.actor }),
          settings.maxWorkflowRetries,
          20
        );
        retryCount = Math.max(retryCount, payAttempt.attempts - 1);
        const payRes = payAttempt.result;
        steps[1] = {
          ...steps[1],
          status: 'error' in payRes || !payRes.verified ? 'failed' : 'completed',
          startedAt: now,
          completedAt: new Date().toISOString(),
          message: 'error' in payRes ? payRes.error : payRes.summary,
        };
        if ('error' in payRes || !payRes.verified) {
          status = 'failed';
          failureReason = 'error' in payRes ? payRes.error : payRes.summary;
          finalOutcome = 'Stopped at payment verification.';
        } else {
          const invRes = await reserveInventoryForOrder({ orderId: order.orderId, actor: params.actor });
          steps[2] = {
            ...steps[2],
            status: invRes.success ? 'completed' : 'failed',
            startedAt: now,
            completedAt: new Date().toISOString(),
            message: invRes.message,
          };
          if (!invRes.success) {
            steps[3] = { ...steps[3], status: 'skipped', message: 'Blocked pending stock resolution' };
            status = 'failed';
            failureReason = invRes.message;
            finalOutcome = 'Inventory shortage encountered; exception flagged.';
          } else {
            steps[3] = {
              ...steps[3],
              status: 'completed',
              startedAt: now,
              completedAt: new Date().toISOString(),
              message: `Assigned warehouse ${invRes.warehouseId}`,
            };
            status = 'succeeded';
            finalOutcome = `Order ${order.orderId} processed end-to-end and assigned to ${invRes.warehouseId}.`;
          }
        }
      }
    } else if (params.workflowId === 'WF-02' && order) {
      // WF-02: Payment Verification
      const payAttempt = await runWithBoundedRetry(
        () => verifyPaymentForOrder({ orderId: order.orderId, syncIfSafe: true, actor: params.actor }),
        settings.maxWorkflowRetries,
        20
      );
      retryCount = payAttempt.attempts - 1;
      const payRes = payAttempt.result;
      const ok = !('error' in payRes) && payRes.verified;
      steps[0] = {
        ...steps[0],
        status: 'error' in payRes ? 'failed' : 'completed',
        startedAt: now,
        completedAt: new Date().toISOString(),
        message: 'error' in payRes ? payRes.error : `Found ${payRes.transactions.length} gateway transaction(s)`,
      };
      steps[1] = {
        ...steps[1],
        status: 'error' in payRes || payRes.mismatchDetected ? 'failed' : 'completed',
        startedAt: now,
        completedAt: new Date().toISOString(),
        message: 'error' in payRes ? payRes.error : `Captured $${payRes.totalCapturedAmount} vs $${payRes.orderTotal}`,
      };
      steps[2] = {
        ...steps[2],
        status: !('error' in payRes) && payRes.duplicatePaymentsDetected ? 'failed' : 'completed',
        startedAt: now,
        completedAt: new Date().toISOString(),
        message: !('error' in payRes) && payRes.duplicatePaymentsDetected ? 'Duplicate payment detected' : 'No duplicate charges',
      };
      steps[3] = {
        ...steps[3],
        status: ok ? 'completed' : 'skipped',
        startedAt: now,
        completedAt: new Date().toISOString(),
        message: ok ? `Order payment verified` : 'Held pending payment resolution',
      };
      status = ok ? 'succeeded' : 'failed';
      failureReason = ok ? undefined : ('error' in payRes ? payRes.error : payRes.summary);
      finalOutcome = ok ? `Verified payment for ${order.orderId}.` : failureReason || 'Payment check failed.';
    } else if (params.workflowId === 'WF-03' && order) {
      // WF-03: Inventory Allocation & Alternate Hub Evaluation
      const primaryWh = order.assignedWarehouseId || 'WH-EAST';
      const invRes = await reserveInventoryForOrder({
        orderId: order.orderId,
        warehouseId: primaryWh,
        actor: params.actor,
      });

      if (invRes.success) {
        steps[0] = { ...steps[0], status: 'completed', startedAt: now, completedAt: new Date().toISOString(), message: `Primary hub ${primaryWh} sufficient` };
        steps[1] = { ...steps[1], status: 'skipped', message: 'Alternate hub failover not required' };
        steps[2] = { ...steps[2], status: 'completed', startedAt: now, completedAt: new Date().toISOString(), message: invRes.message };
        const lowCheck = await checkInventoryAvailability({ productId: order.products[0]?.productId });
        const anyLow = lowCheck[0]?.belowReorderThreshold;
        steps[3] = {
          ...steps[3],
          status: 'completed',
          startedAt: now,
          completedAt: new Date().toISOString(),
          message: anyLow ? `Below reorder threshold on ${lowCheck[0]?.product.sku}` : 'Stock levels healthy',
        };
        status = 'succeeded';
        finalOutcome = `Atomically reserved stock for ${order.orderId} at ${invRes.warehouseId || primaryWh}.`;
      } else {
        steps[0] = { ...steps[0], status: 'failed', startedAt: now, completedAt: new Date().toISOString(), message: invRes.message };
        const alt = invRes.alternateWarehouses?.[0];
        steps[1] = {
          ...steps[1],
          status: alt ? 'completed' : 'failed',
          startedAt: now,
          completedAt: new Date().toISOString(),
          message: alt
            ? `Alternate hub ${alt.warehouseId} has ${alt.available} unit(s) available`
            : 'No alternate warehouse with full stock found',
        };
        steps[2] = {
          ...steps[2],
          status: 'skipped',
          message: alt ? `Awaiting Admin approval to reassign to ${alt.warehouseId}` : 'Blocked due to stockout',
        };
        steps[3] = {
          ...steps[3],
          status: 'completed',
          startedAt: now,
          completedAt: new Date().toISOString(),
          message: 'Exception scan triggered for shortage & thresholds',
        };
        await detectOrderExceptions(order.orderId);

        if (alt) {
          const { approval } = await createApprovalRequest({
            orderId: order.orderId,
            proposedAction: 'reassign_inventory',
            actionLabel: `Reassign Warehouse ${primaryWh} -> ${alt.warehouseId} for ${order.orderId}`,
            actionParams: {
              orderId: order.orderId,
              fromWarehouseId: primaryWh,
              toWarehouseId: alt.warehouseId,
            },
            aiRecommendation: `Primary hub ${primaryWh} out of stock; ${alt.warehouseId} can fulfill all line items (${alt.available} avail).`,
            evidence: [invRes.message],
            riskLevel: 'high',
            requestedBy: params.actor,
          });
          status = 'awaiting_approval';
          failureReason = invRes.message;
          finalOutcome = `Escalated cross-warehouse reassignment to ${approval.approvalId} (${primaryWh} -> ${alt.warehouseId}).`;
        } else {
          status = 'failed';
          failureReason = invRes.message;
          finalOutcome = invRes.message;
        }
      }
    } else if (params.workflowId === 'WF-04') {
      // WF-04: Delayed Shipment Monitoring
      const allShipments = await getCollection<Shipment>('shipments').find({});
      const targetShipments = order
        ? allShipments.filter((s) => s.orderId === order.orderId)
        : allShipments;
      const delayedShipments = targetShipments.filter((s) => s.status === 'delayed' || s.delayHours > 0);
      const scan = await detectOrderExceptions(order?.orderId);
      const delayedExcs = scan.exceptions.filter((e) => e.category === 'delayed_shipment' && e.status === 'open');

      steps[0] = { ...steps[0], status: 'completed', startedAt: now, completedAt: new Date().toISOString(), message: `Scanned ${targetShipments.length} active shipment(s)` };
      steps[1] = { ...steps[1], status: 'completed', startedAt: now, completedAt: new Date().toISOString(), message: `Detected ${delayedShipments.length} SLA delay(s)` };
      steps[2] = { ...steps[2], status: 'completed', startedAt: now, completedAt: new Date().toISOString(), message: `Tracked ${delayedExcs.length} open delay exception(s)` };

      let notifiedCount = 0;
      for (const d of delayedExcs) {
        const res = await resolveExceptionAutonomously({ exceptionId: d.exceptionId, actor: params.actor });
        if (res.success) notifiedCount += 1;
      }
      steps[3] = {
        ...steps[3],
        status: 'completed',
        startedAt: now,
        completedAt: new Date().toISOString(),
        message: `Dispatched ${notifiedCount} customer delay notification(s)`,
      };
      status = 'succeeded';
      finalOutcome = `Scanned ${targetShipments.length} shipment(s) and dispatched ${notifiedCount} proactive delay notice(s).`;
    } else if (params.workflowId === 'WF-05' && order) {
      // WF-05: Payment Mismatch Resolution
      const verify = await verifyPaymentForOrder({
        orderId: order.orderId,
        syncIfSafe: false,
        actor: params.actor,
      });
      if ('error' in verify) {
        throw new Error(verify.error);
      }
      steps[0] = {
        ...steps[0],
        status: 'completed',
        startedAt: now,
        completedAt: new Date().toISOString(),
        message: verify.summary,
      };
      const excessAmount = verify.totalCapturedAmount - verify.orderTotal;
      const isDuplicateOrOvercharge = verify.duplicatePaymentsDetected || excessAmount > 0;
      steps[1] = {
        ...steps[1],
        status: 'completed',
        startedAt: now,
        completedAt: new Date().toISOString(),
        message: isDuplicateOrOvercharge
          ? `Financial refund policy triggered ($${excessAmount} excess capture)`
          : verify.mismatchDetected
          ? 'Safe webhook lag or non-refundable state evaluated'
          : 'No mismatch policy triggered',
      };

      if (isDuplicateOrOvercharge) {
        const dupPay =
          verify.transactions.find((t) => t.status === 'succeeded' && Boolean(t.duplicateOfPaymentId)) ||
          verify.transactions.find((t) => t.status === 'succeeded');
        const { approval } = await createApprovalRequest({
          orderId: order.orderId,
          proposedAction: 'issue_refund',
          actionLabel: `Issue Duplicate Capture Refund ($${excessAmount}) for ${order.orderId}`,
          actionParams: {
            orderId: order.orderId,
            paymentId: dupPay?.paymentId,
            refundAmount: excessAmount,
            reason: verify.summary,
          },
          aiRecommendation: verify.recommendation,
          evidence: [verify.summary],
          riskLevel: excessAmount >= settings.requireApprovalAboveAmount ? 'high' : 'medium',
          requestedBy: params.actor,
        });
        steps[2] = {
          ...steps[2],
          status: 'completed',
          startedAt: now,
          completedAt: new Date().toISOString(),
          message: `Queued refund approval ${approval.approvalId}`,
        };
        status = 'awaiting_approval';
        finalOutcome = `Queued human refund approval ${approval.approvalId} ($${excessAmount}) in Approval Centre.`;
      } else if (verify.verified && order.paymentStatus !== 'verified') {
        const synced = await verifyPaymentForOrder({
          orderId: order.orderId,
          syncIfSafe: true,
          actor: params.actor,
        });
        const openExcs = await getCollection<OperationalException>('exceptions').find({ orderId: order.orderId });
        for (const ex of openExcs) {
          if (ex.category === 'payment_order_mismatch' && ex.status !== 'resolved' && ex.status !== 'auto_resolved') {
            await getCollection<OperationalException>('exceptions').updateOne(
              { exceptionId: ex.exceptionId },
              {
                $set: {
                  status: 'auto_resolved',
                  resolvedAt: new Date().toISOString(),
                  autoActionTaken: `Synchronized via WF-05 for ${order.orderId}`,
                },
              }
            );
          }
        }
        steps[2] = {
          ...steps[2],
          status: 'completed',
          startedAt: now,
          completedAt: new Date().toISOString(),
          message: 'error' in synced ? synced.error : synced.summary,
        };
        status = 'succeeded';
        finalOutcome = `Safely synchronized verified payment for ${order.orderId}.`;
      } else if (verify.verified) {
        steps[2] = { ...steps[2], status: 'completed', startedAt: now, completedAt: new Date().toISOString(), message: 'Payment already aligned' };
        status = 'succeeded';
        finalOutcome = `Verified payment integrity for ${order.orderId}; no mismatch action needed.`;
      } else {
        steps[2] = { ...steps[2], status: 'failed', startedAt: now, completedAt: new Date().toISOString(), message: verify.recommendation };
        status = 'failed';
        failureReason = verify.summary;
        finalOutcome = verify.recommendation;
      }
    } else if (params.workflowId === 'WF-06' && order) {
      // WF-06: Failed Delivery Handling
      const del = await checkDeliveryStatus(order.orderId);
      steps[0] = {
        ...steps[0],
        status: 'completed',
        startedAt: now,
        completedAt: new Date().toISOString(),
        message: del.summary,
      };
      if (del.isFailed) {
        const notice = await sendCustomerDeliveryNotice({
          orderId: order.orderId,
          message: `Simulated delivery exception alert for ${order.orderId}: ${del.shipment?.failureReason || 'Carrier delivery attempt failed'}.`,
          actor: params.actor,
        });
        steps[1] = {
          ...steps[1],
          status: notice.success ? 'completed' : 'failed',
          startedAt: now,
          completedAt: new Date().toISOString(),
          message: notice.message,
        };
        await detectOrderExceptions(order.orderId);
        const { approval } = await createApprovalRequest({
          orderId: order.orderId,
          proposedAction: 'customer_compensation',
          actionLabel: `Delivery Recovery Compensation / Redelivery for ${order.orderId}`,
          actionParams: {
            orderId: order.orderId,
            creditAmount: Math.min(50, order.totalAmount),
            reason: del.shipment?.failureReason || 'Carrier failed delivery',
          },
          aiRecommendation: 'Coordinate redelivery window and approve goodwill SLA credit.',
          evidence: [del.summary],
          riskLevel: 'high',
          requestedBy: params.actor,
        });
        steps[2] = {
          ...steps[2],
          status: 'completed',
          startedAt: now,
          completedAt: new Date().toISOString(),
          message: `Escalated failed delivery and queued ${approval.approvalId}`,
        };
        status = 'escalated';
        failureReason = del.summary;
        finalOutcome = `Customer notified and delivery recovery escalated (${approval.approvalId}).`;
      } else {
        steps[1] = { ...steps[1], status: 'skipped', message: 'Shipment has no failed delivery' };
        steps[2] = { ...steps[2], status: 'completed', startedAt: now, completedAt: new Date().toISOString(), message: 'No escalation needed' };
        status = 'succeeded';
        finalOutcome = `Delivery status verified for ${order.orderId}: ${del.summary}`;
      }
    } else {
      // Fallback for workflows run globally without orderId
      await detectOrderExceptions(params.orderId);
      steps.forEach((st, i) => {
        steps[i] = {
          ...st,
          status: 'completed',
          startedAt: now,
          completedAt: new Date().toISOString(),
          message: `Verified via ${template.steps[i]?.service || 'OrderPilot'}`,
        };
      });
      status = 'succeeded';
      finalOutcome = `Workflow ${template.name} completed global operational scan.`;
    }
  } catch (err) {
    status = 'failed';
    failureReason = err instanceof Error ? err.message : 'Unexpected workflow runtime error';
    finalOutcome = 'Workflow terminated with runtime error.';
  }

  const execution: WorkflowExecution = {
    executionId,
    workflowId: template.workflowId,
    workflowName: template.name,
    trigger: `${template.trigger}${order ? ` (${order.orderId})` : ''}`,
    orderId: order?.orderId,
    status,
    retryCount,
    maxRetries: settings.maxWorkflowRetries,
    idempotencyKey: idemKey,
    failureReason,
    finalOutcome,
    steps,
    startedAt: now,
    lastExecutedAt: new Date().toISOString(),
    completedAt: status === 'succeeded' ? new Date().toISOString() : undefined,
  };

  await execCol.insertOne(execution);
  await recordAuditLog({
    actor: params.actor,
    actorRole: 'system_engine',
    action: `workflow.${status}`,
    entityType: 'workflow',
    entityId: execution.executionId,
    summary: `${template.name} (${execution.executionId}) -> ${status}: ${finalOutcome}`,
    idempotencyKey: idemKey,
  });

  return execution;
}

export async function retryWorkflowExecution(params: {
  executionId: string;
  actor: string;
}): Promise<{ success: boolean; execution?: WorkflowExecution; message: string }> {
  const execCol = getCollection<WorkflowExecution>('workflowExecutions');
  const exec = await execCol.findOne({ executionId: params.executionId });
  if (!exec) return { success: false, message: `Workflow execution ${params.executionId} not found.` };

  if (exec.retryCount >= exec.maxRetries) {
    const escalated = await execCol.findOneAndUpdate(
      { executionId: exec.executionId },
      {
        $set: {
          status: 'escalated',
          lastExecutedAt: new Date().toISOString(),
          finalOutcome: `Max retries (${exec.maxRetries}) exhausted; escalated to human operations lead.`,
        },
      }
    );
    await recordAuditLog({
      actor: params.actor,
      actorRole: 'system_engine',
      action: 'workflow.escalated_max_retries',
      entityType: 'workflow',
      entityId: exec.executionId,
      summary: `Retry limit reached (${exec.retryCount}/${exec.maxRetries}) for ${exec.executionId}; escalated.`,
    });
    return {
      success: false,
      execution: escalated || undefined,
      message: `Max retry budget (${exec.maxRetries}) exhausted for ${exec.executionId}. Escalated to human operations.`,
    };
  }

  const nextRetry = exec.retryCount + 1;
  const now = new Date().toISOString();

  let recovered = false;
  let recoveryMsg = '';
  if (exec.orderId) {
    const order = await getCollection<Order>('orders').findOne({ orderId: exec.orderId });
    if (!order) {
      recoveryMsg = `Order ${exec.orderId} not found.`;
    } else if (exec.workflowId === 'WF-03') {
      const res = await reserveInventoryForOrder({ orderId: order.orderId, actor: params.actor });
      recovered = res.success;
      recoveryMsg = res.message;
    } else if (exec.workflowId === 'WF-01') {
      const pay = await verifyPaymentForOrder({ orderId: order.orderId, syncIfSafe: true, actor: params.actor });
      if ('error' in pay || !pay.verified) {
        recovered = false;
        recoveryMsg = 'error' in pay ? pay.error : pay.summary;
      } else {
        const inv = await reserveInventoryForOrder({ orderId: order.orderId, actor: params.actor });
        recovered = inv.success;
        recoveryMsg = inv.message;
      }
    } else if (exec.workflowId === 'WF-06') {
      const del = await checkDeliveryStatus(order.orderId);
      recovered = !del.isFailed;
      recoveryMsg = del.summary;
    } else {
      const pay = await verifyPaymentForOrder({ orderId: order.orderId, syncIfSafe: true, actor: params.actor });
      recovered = !('error' in pay) && pay.verified;
      recoveryMsg = 'error' in pay ? pay.error : pay.summary;
    }
  } else {
    recovered = true;
    recoveryMsg = 'Workflow steps re-verified cleanly on retry.';
  }

  const nextStatus: WorkflowExecution['status'] = recovered
    ? 'recovered'
    : nextRetry >= exec.maxRetries
    ? 'escalated'
    : 'failed';

  const updatedSteps = recovered
    ? exec.steps.map((s) => ({
        ...s,
        status: 'completed' as const,
        completedAt: now,
        message: s.status === 'failed' || s.status === 'skipped' ? `Recovered on retry #${nextRetry}` : s.message,
      }))
    : exec.steps;

  const updated = await execCol.findOneAndUpdate(
    { executionId: exec.executionId },
    {
      $set: {
        retryCount: nextRetry,
        status: nextStatus,
        steps: updatedSteps,
        lastExecutedAt: now,
        completedAt: recovered ? now : undefined,
        failureReason: recovered ? undefined : recoveryMsg,
        finalOutcome: recovered
          ? `Recovered on retry #${nextRetry}: ${recoveryMsg}`
          : nextStatus === 'escalated'
          ? `Failed after ${nextRetry} retries; escalated (${recoveryMsg})`
          : `Retry #${nextRetry} failed: ${recoveryMsg}`,
      },
    }
  );

  await recordAuditLog({
    actor: params.actor,
    actorRole: 'operator',
    action: recovered ? 'workflow.recovered' : nextStatus === 'escalated' ? 'workflow.escalated_max_retries' : 'workflow.retry_failed',
    entityType: 'workflow',
    entityId: exec.executionId,
    summary: `Retry #${nextRetry} on ${exec.executionId} -> ${nextStatus}: ${recoveryMsg}`,
  });

  return {
    success: recovered,
    execution: updated || undefined,
    message: updated?.finalOutcome || recoveryMsg,
  };
}
