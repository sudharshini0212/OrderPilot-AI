import crypto from 'crypto';
import type {
  ApprovalActionType,
  ApprovalRequest,
  InventoryRecord,
  OperationalException,
  Order,
  PaymentTransaction,
  RiskSeverity,
  Warehouse,
  WorkflowExecution,
} from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { createNotification, recordAuditLog } from './auditService.ts';
import { releaseInventoryForOrder, reserveInventoryForOrder } from './inventoryService.ts';
import { executeApprovedRefund } from './paymentService.ts';

export async function createApprovalRequest(params: {
  orderId: string;
  exceptionId?: string;
  proposedAction: ApprovalActionType;
  actionLabel: string;
  actionParams: Record<string, unknown>;
  aiRecommendation: string;
  evidence: string[];
  riskLevel: RiskSeverity;
  requestedBy: string;
}): Promise<{ approval: ApprovalRequest; deduplicated: boolean }> {
  const order = await getCollection<Order>('orders').findOne({ orderId: params.orderId });
  if (!order) {
    throw new Error(`Validation failed: Order ${params.orderId} does not exist.`);
  }

  const normalizedParams: Record<string, unknown> = { ...params.actionParams, orderId: order.orderId };

  if (params.proposedAction === 'issue_refund') {
    const payments = await getCollection<PaymentTransaction>('payments').find({ orderId: order.orderId });
    const succeeded = payments.filter((p) => p.status === 'succeeded');
    if (succeeded.length === 0) {
      throw new Error(`Validation failed: Order ${order.orderId} has no succeeded payment transaction to refund.`);
    }
    const totalCaptured = succeeded.reduce((s, p) => s + p.amount, 0);
    const refundAmount = Number(normalizedParams.refundAmount);
    if (!Number.isFinite(refundAmount) || refundAmount <= 0 || refundAmount > totalCaptured) {
      throw new Error(
        `Validation failed: refundAmount ($${refundAmount}) must be > 0 and <= total captured ($${totalCaptured}).`
      );
    }
    const requestedPid = normalizedParams.paymentId ? String(normalizedParams.paymentId) : '';
    const matchedPayment = requestedPid
      ? succeeded.find((p) => p.paymentId === requestedPid)
      : succeeded.find((p) => Boolean(p.duplicateOfPaymentId)) || succeeded[succeeded.length - 1];
    if (!matchedPayment) {
      throw new Error(`Validation failed: Payment ${requestedPid} is not a valid refundable capture on ${order.orderId}.`);
    }
    normalizedParams.paymentId = matchedPayment.paymentId;
    normalizedParams.refundAmount = refundAmount;
  } else if (params.proposedAction === 'reassign_inventory') {
    const targetWh = String(normalizedParams.toWarehouseId || '');
    const wh = targetWh ? await getCollection<Warehouse>('warehouses').findOne({ warehouseId: targetWh }) : null;
    if (!wh) {
      throw new Error(`Validation failed: Target warehouse '${targetWh || '(missing)'}' does not exist.`);
    }
    const invAtTarget = await getCollection<InventoryRecord>('inventory').find({ warehouseId: targetWh });
    const shortItems = order.products.filter((item) => {
      const rec = invAtTarget.find((r) => r.productId === item.productId);
      return !rec || rec.availableQuantity < item.quantity;
    });
    if (shortItems.length > 0) {
      throw new Error(
        `Validation failed: Warehouse ${targetWh} lacks available stock for ${shortItems.map((s) => s.sku).join(', ')}.`
      );
    }
  } else if (params.proposedAction === 'cancel_order') {
    if (order.orderStatus === 'cancelled' || order.orderStatus === 'delivered') {
      throw new Error(`Validation failed: Order ${order.orderId} is already '${order.orderStatus}' and cannot be cancelled.`);
    }
  } else if (params.proposedAction === 'customer_compensation') {
    const credit = Number(normalizedParams.creditAmount ?? 25);
    const maxAllowed = Math.max(order.totalAmount, 500);
    if (!Number.isFinite(credit) || credit <= 0 || credit > maxAllowed) {
      throw new Error(`Validation failed: creditAmount ($${credit}) must be between $1 and $${maxAllowed}.`);
    }
    normalizedParams.creditAmount = credit;
  }

  const approvalsCol = getCollection<ApprovalRequest>('approvals');
  const existingPending = await approvalsCol.findOne({
    orderId: params.orderId,
    proposedAction: params.proposedAction,
    status: 'pending',
  });

  if (existingPending) {
    return { approval: existingPending, deduplicated: true };
  }

  const approval: ApprovalRequest = {
    approvalId: `APR-${crypto.randomBytes(2).toString('hex').toUpperCase()}${Date.now().toString().slice(-3)}`,
    orderId: params.orderId,
    exceptionId: params.exceptionId,
    proposedAction: params.proposedAction,
    actionLabel: params.actionLabel,
    actionParams: normalizedParams,
    aiRecommendation: params.aiRecommendation,
    evidence: params.evidence,
    riskLevel: params.riskLevel,
    requestedBy: params.requestedBy,
    requestedAt: new Date().toISOString(),
    status: 'pending',
  };

  await approvalsCol.insertOne(approval);

  if (params.exceptionId) {
    await getCollection<OperationalException>('exceptions').updateOne(
      { exceptionId: params.exceptionId },
      { $set: { approvalId: approval.approvalId, status: 'awaiting_approval' } }
    );
  }

  await createNotification({
    severity: params.riskLevel,
    title: `Approval Required: ${approval.approvalId}`,
    message: `${approval.actionLabel} for ${approval.orderId}`,
    relatedOrderId: approval.orderId,
  });

  await recordAuditLog({
    actor: params.requestedBy,
    actorRole: 'autonomous_agent',
    action: 'approval.requested',
    entityType: 'approval',
    entityId: approval.approvalId,
    summary: `Queued approval ${approval.approvalId}: ${approval.actionLabel}`,
    metadata: { proposedAction: params.proposedAction, actionParams: params.actionParams },
  });

  return { approval, deduplicated: false };
}

export async function decideApprovalRequest(params: {
  approvalId: string;
  decision: 'approved' | 'rejected';
  decidedBy: string;
  comments?: string;
}): Promise<{ success: boolean; approval?: ApprovalRequest; message: string }> {
  const approvalsCol = getCollection<ApprovalRequest>('approvals');
  const approval = await approvalsCol.findOne({ approvalId: params.approvalId });
  if (!approval) {
    return { success: false, message: `Approval request ${params.approvalId} not found.` };
  }

  if (approval.status !== 'pending') {
    return {
      success: false,
      message: `Approval ${approval.approvalId} is already '${approval.status}' and cannot be modified.`,
    };
  }

  const now = new Date().toISOString();

  if (params.decision === 'rejected') {
    const updated = await approvalsCol.findOneAndUpdate(
      { approvalId: approval.approvalId },
      {
        $set: {
          status: 'rejected',
          decidedBy: params.decidedBy,
          decidedAt: now,
          comments: params.comments || 'Rejected by administrator',
        },
      }
    );

    if (approval.exceptionId) {
      await getCollection<OperationalException>('exceptions').updateOne(
        { exceptionId: approval.exceptionId },
        { $set: { status: 'escalated' } }
      );
    } else {
      const linkedExcs = await getCollection<OperationalException>('exceptions').find({
        orderId: approval.orderId,
        approvalId: approval.approvalId,
      });
      for (const ex of linkedExcs) {
        await getCollection<OperationalException>('exceptions').updateOne(
          { exceptionId: ex.exceptionId },
          { $set: { status: 'escalated' } }
        );
      }
    }

    const wfCol = getCollection<WorkflowExecution>('workflowExecutions');
    const pendingWfs = await wfCol.find({ orderId: approval.orderId, status: 'awaiting_approval' });
    for (const wf of pendingWfs) {
      await wfCol.updateOne(
        { executionId: wf.executionId },
        {
          $set: {
            status: 'escalated',
            lastExecutedAt: now,
            finalOutcome: `Workflow halted: approval ${approval.approvalId} rejected (${params.comments || 'Rejected by administrator'}).`,
          },
        }
      );
      await recordAuditLog({
        actor: params.decidedBy,
        actorRole: 'admin',
        action: 'workflow.halted_approval_rejected',
        entityType: 'workflow',
        entityId: wf.executionId,
        summary: `Halted workflow ${wf.executionId} after approval ${approval.approvalId} was rejected.`,
      });
    }

    await recordAuditLog({
      actor: params.decidedBy,
      actorRole: 'admin',
      action: 'approval.rejected',
      entityType: 'approval',
      entityId: approval.approvalId,
      summary: `Rejected ${approval.approvalId} (${approval.actionLabel}): ${params.comments || 'No comment'}`,
    });

    return {
      success: true,
      approval: updated || undefined,
      message: `Approval ${approval.approvalId} rejected.`,
    };
  }

  // Execute ONLY the exact bound action and parameters proposed in the approval record
  let executionResult = '';
  const p = approval.actionParams;

  if (approval.proposedAction === 'issue_refund') {
    const res = await executeApprovedRefund({
      orderId: String(p.orderId || approval.orderId),
      paymentId: String(p.paymentId || ''),
      refundAmount: Number(p.refundAmount || 0),
      approvalId: approval.approvalId,
      approvedBy: params.decidedBy,
    });
    if (!res.success) {
      return { success: false, message: res.message };
    }
    executionResult = res.message;
  } else if (approval.proposedAction === 'reassign_inventory') {
    const targetWh = String(p.toWarehouseId || 'WH-WEST');
    const res = await reserveInventoryForOrder({
      orderId: approval.orderId,
      warehouseId: targetWh,
      actor: `${params.decidedBy} (Approval ${approval.approvalId})`,
    });
    if (!res.success) {
      return { success: false, message: res.message };
    }
    await getCollection<Order>('orders').updateOne(
      { orderId: approval.orderId },
      { $set: { inventoryStatus: 'reassigned', assignedWarehouseId: targetWh, orderStatus: 'processing', updatedAt: now } }
    );
    const excs = await getCollection<OperationalException>('exceptions').find({ orderId: approval.orderId });
    for (const ex of excs) {
      if (ex.category === 'insufficient_inventory' && ex.status !== 'resolved') {
        await getCollection<OperationalException>('exceptions').updateOne(
          { exceptionId: ex.exceptionId },
          { $set: { status: 'resolved', resolvedAt: now, autoActionTaken: `Reassigned to ${targetWh} via ${approval.approvalId}` } }
        );
      }
    }
    executionResult = `Reassigned fulfilment to ${targetWh} and atomically reserved inventory.`;
  } else if (approval.proposedAction === 'cancel_order') {
    await releaseInventoryForOrder({
      orderId: approval.orderId,
      actor: `${params.decidedBy} (Approval ${approval.approvalId})`,
    });
    await getCollection<Order>('orders').updateOne(
      { orderId: approval.orderId },
      {
        $set: {
          orderStatus: 'cancelled',
          fulfilmentStatus: 'halted',
          updatedAt: now,
        },
        $push: {
          timeline: {
            eventId: `EVT-${Date.now()}`,
            timestamp: now,
            stage: 'Order Cancelled (Approved)',
            actor: params.decidedBy,
            summary: `Cancelled under approval ${approval.approvalId}: ${params.comments || 'Duplicate / approved cancellation'}`,
            status: 'completed',
          },
        },
      }
    );
    const dupExcs = await getCollection<OperationalException>('exceptions').find({ orderId: approval.orderId });
    for (const ex of dupExcs) {
      if (ex.category === 'duplicate_order' && ex.status !== 'resolved') {
        await getCollection<OperationalException>('exceptions').updateOne(
          { exceptionId: ex.exceptionId },
          { $set: { status: 'resolved', resolvedAt: now, autoActionTaken: `Order cancelled via ${approval.approvalId}` } }
        );
      }
    }
    executionResult = `Order ${approval.orderId} cancelled cleanly and any reserved stock released.`;
  } else if (approval.proposedAction === 'customer_compensation') {
    const credit = Number(p.creditAmount || 25);
    await getCollection<Order>('orders').updateOne(
      { orderId: approval.orderId },
      {
        $set: { updatedAt: now },
        $push: {
          timeline: {
            eventId: `EVT-${Date.now()}`,
            timestamp: now,
            stage: 'Compensation Credit Issued',
            actor: params.decidedBy,
            summary: `Issued simulated customer credit memo of $${credit} under approval ${approval.approvalId}`,
            status: 'completed',
          },
        },
      }
    );
    executionResult = `Issued simulated customer compensation credit of $${credit}.`;
  } else {
    executionResult = `Approved action '${approval.proposedAction}' executed for ${approval.orderId}.`;
  }

  const updated = await approvalsCol.findOneAndUpdate(
    { approvalId: approval.approvalId },
    {
      $set: {
        status: 'executed',
        decidedBy: params.decidedBy,
        decidedAt: now,
        comments: params.comments || 'Approved and executed',
        executionResult,
      },
    }
  );

  if (approval.exceptionId) {
    await getCollection<OperationalException>('exceptions').updateOne(
      { exceptionId: approval.exceptionId },
      { $set: { status: 'resolved', resolvedAt: now, autoActionTaken: executionResult } }
    );
  } else if (approval.proposedAction === 'issue_refund' || approval.proposedAction === 'customer_compensation') {
    const targetCategory = approval.proposedAction === 'issue_refund' ? 'payment_order_mismatch' : 'failed_delivery';
    const matchingExcs = await getCollection<OperationalException>('exceptions').find({ orderId: approval.orderId });
    for (const ex of matchingExcs) {
      if (ex.category === targetCategory && ex.status !== 'resolved' && ex.status !== 'auto_resolved') {
        await getCollection<OperationalException>('exceptions').updateOne(
          { exceptionId: ex.exceptionId },
          { $set: { status: 'resolved', resolvedAt: now, autoActionTaken: executionResult } }
        );
      }
    }
  }

  // Resume any awaiting-approval or escalated workflows for this order
  const wfCol = getCollection<WorkflowExecution>('workflowExecutions');
  const orderWfs = await wfCol.find({ orderId: approval.orderId });
  for (const wf of orderWfs) {
    const shouldResume =
      wf.status === 'awaiting_approval' ||
      (wf.status === 'escalated' && wf.workflowId === 'WF-06' && approval.proposedAction === 'customer_compensation');
    if (shouldResume) {
      const resumedSteps = wf.steps.map((s) =>
        s.status === 'skipped' || s.status === 'failed'
          ? {
              ...s,
              status: 'completed' as const,
              completedAt: now,
              message: `Resumed & completed via approval ${approval.approvalId}`,
            }
          : s
      );
      await wfCol.updateOne(
        { executionId: wf.executionId },
        {
          $set: {
            status: 'recovered',
            steps: resumedSteps,
            lastExecutedAt: now,
            completedAt: now,
            finalOutcome: `Resumed and recovered after approval ${approval.approvalId}: ${executionResult}`,
          },
          $unset: { failureReason: '' },
        }
      );
      await recordAuditLog({
        actor: params.decidedBy,
        actorRole: 'admin',
        action: 'workflow.resumed_after_approval',
        entityType: 'workflow',
        entityId: wf.executionId,
        summary: `Resumed workflow ${wf.executionId} (${wf.workflowId}) after approval ${approval.approvalId}`,
      });
    }
  }

  await recordAuditLog({
    actor: params.decidedBy,
    actorRole: 'admin',
    action: 'approval.executed',
    entityType: 'approval',
    entityId: approval.approvalId,
    summary: `Approved & executed ${approval.approvalId}: ${executionResult}`,
    idempotencyKey: `APR-EXEC-${approval.approvalId}`,
  });

  return {
    success: true,
    approval: updated || undefined,
    message: executionResult,
  };
}
