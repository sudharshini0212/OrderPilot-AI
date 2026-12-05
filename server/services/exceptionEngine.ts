import type {
  InventoryRecord,
  OperationalException,
  Order,
  PaymentTransaction,
  Product,
  Shipment,
} from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { createApprovalRequest } from './approvalService.ts';
import { createNotification, getOperationalSettings, recordAuditLog } from './auditService.ts';
import { sendCustomerDeliveryNotice } from './fulfilmentService.ts';
import { reserveInventoryForOrder } from './inventoryService.ts';
import { verifyPaymentForOrder } from './paymentService.ts';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runWithBoundedRetry<T>(
  operation: () => Promise<T>,
  maxRetries = 3,
  baseDelayMs = 40
): Promise<{ result: T; attempts: number }> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const result = await operation();
      return { result, attempts: attempt };
    } catch (err) {
      lastError = err;
      if (attempt < maxRetries) {
        const backoff = baseDelayMs * Math.pow(2, attempt - 1);
        await sleep(backoff);
      }
    }
  }
  throw lastError;
}

export async function detectOrderExceptions(orderId?: string): Promise<{
  scannedOrders: number;
  detectedCount: number;
  exceptions: OperationalException[];
}> {
  const settings = await getOperationalSettings();
  const ordersCol = getCollection<Order>('orders');
  const exceptionsCol = getCollection<OperationalException>('exceptions');
  const paymentsCol = getCollection<PaymentTransaction>('payments');
  const shipmentsCol = getCollection<Shipment>('shipments');
  const inventoryCol = getCollection<InventoryRecord>('inventory');
  const productsCol = getCollection<Product>('products');

  const orders = orderId ? await ordersCol.find({ orderId }) : await ordersCol.find({});
  const allPayments = await paymentsCol.find({});
  const allShipments = await shipmentsCol.find({});
  const allInv = await inventoryCol.find({});
  const allProducts = await productsCol.find({});
  const existingExceptions = await exceptionsCol.find({});
  const existingKeys = new Set(existingExceptions.map((e) => e.idempotencyKey));

  const newlyCreated: OperationalException[] = [];
  const now = new Date().toISOString();

  async function registerException(
    exc: Omit<OperationalException, 'exceptionId' | 'detectedAt' | 'retryCount' | 'maxRetries'>
  ): Promise<void> {
    if (existingKeys.has(exc.idempotencyKey)) return;
    existingKeys.add(exc.idempotencyKey);
    const maxExcSeq = existingExceptions.reduce((max, e) => {
      const n = Number(e.exceptionId.replace(/^EXC-/i, ''));
      return Number.isFinite(n) && n > max ? n : max;
    }, 5000);
    const full: OperationalException = {
      ...exc,
      exceptionId: `EXC-${maxExcSeq + newlyCreated.length + 1}`,
      retryCount: 0,
      maxRetries: settings.maxWorkflowRetries,
      detectedAt: now,
    };
    await exceptionsCol.insertOne(full);
    newlyCreated.push(full);
    await createNotification({
      severity: full.severity,
      title: `Exception Detected (${full.scenarioCode}): ${full.title}`,
      message: full.description,
      relatedOrderId: full.orderId,
    });
    await recordAuditLog({
      actor: 'OrderPilot Exception Engine',
      actorRole: 'system_engine',
      action: 'exception.detected',
      entityType: 'exception',
      entityId: full.exceptionId,
      summary: `[Scenario ${full.scenarioCode}] ${full.title}`,
      idempotencyKey: full.idempotencyKey,
    });
  }

  for (const ord of orders) {
    if (ord.orderStatus === 'cancelled' || ord.orderStatus === 'delivered') continue;

    const ordPayments = allPayments.filter((p) => p.orderId === ord.orderId);
    const ordShipments = allShipments.filter((s) => s.orderId === ord.orderId);

    // Scenario A: Payment successful/mismatched vs order status
    const succeededPayments = ordPayments.filter((p) => p.status === 'succeeded');
    const totalCaptured = succeededPayments.reduce((sum, p) => sum + p.amount, 0);
    const hasDuplicateCapture = succeededPayments.length > 1 || totalCaptured > ord.totalAmount;
    const succeededPay = succeededPayments.find((p) => p.amount === ord.totalAmount);

    if (hasDuplicateCapture && !ord.duplicateOfOrderId) {
      await registerException({
        scenarioCode: 'A',
        orderId: ord.orderId,
        category: 'payment_order_mismatch',
        severity: 'high',
        title: `Overcharge / Duplicate Gateway Capture on ${ord.orderId}`,
        description: `Order ${ord.orderId} captured $${totalCaptured} across ${succeededPayments.length} transaction(s) vs order total $${ord.totalAmount}.`,
        evidence: {
          capturedAmount: totalCaptured,
          orderTotal: ord.totalAmount,
          excessAmount: totalCaptured - ord.totalAmount,
          paymentIds: succeededPayments.map((p) => p.paymentId),
        },
        recommendedResolution: `Queue refund approval for excess capture of $${totalCaptured - ord.totalAmount}.`,
        requiresHumanApproval: true,
        status: 'open',
        idempotencyKey: `EXC-KEY-${ord.orderId}-A`,
      });
    } else if (succeededPay && ord.orderStatus === 'pending') {
      await registerException({
        scenarioCode: 'A',
        orderId: ord.orderId,
        category: 'payment_order_mismatch',
        severity: 'high',
        title: `Payment Succeeded (${succeededPay.paymentId}) but Order Pending`,
        description: `Order ${ord.orderId} remains pending despite verified demo payment of $${succeededPay.amount}.`,
        evidence: { paymentId: succeededPay.paymentId, orderStatus: ord.orderStatus, amount: succeededPay.amount },
        recommendedResolution: 'Verify payment transaction, transition order to validated, and allocate stock.',
        requiresHumanApproval: false,
        status: 'open',
        idempotencyKey: `EXC-KEY-${ord.orderId}-A`,
      });
    }

    // Scenario B: Insufficient inventory after order placement
    if (ord.inventoryStatus === 'shortage') {
      const firstItem = ord.products[0];
      const wh = ord.assignedWarehouseId || 'WH-EAST';
      const primaryRec = allInv.find((i) => i.productId === firstItem?.productId && i.warehouseId === wh);
      const altRec = allInv.find(
        (i) => i.productId === firstItem?.productId && i.warehouseId !== wh && i.availableQuantity >= (firstItem?.quantity || 1)
      );
      await registerException({
        scenarioCode: 'B',
        orderId: ord.orderId,
        productId: firstItem?.productId,
        category: 'insufficient_inventory',
        severity: 'high',
        title: `Insufficient Inventory at ${wh} for ${firstItem?.sku || 'SKU'}`,
        description: `Order ${ord.orderId} requires ${firstItem?.quantity}x ${firstItem?.sku}; ${wh} has ${primaryRec?.availableQuantity ?? 0} available.`,
        evidence: {
          primaryWarehouse: wh,
          primaryAvailable: primaryRec?.availableQuantity ?? 0,
          alternateWarehouse: altRec?.warehouseId || null,
          alternateAvailable: altRec?.availableQuantity ?? 0,
        },
        recommendedResolution: altRec
          ? `Reassign warehouse to ${altRec.warehouseId} (${altRec.availableQuantity} available).`
          : 'Await vendor replenishment and notify customer.',
        requiresHumanApproval: true,
        status: 'open',
        idempotencyKey: `EXC-KEY-${ord.orderId}-B`,
      });
    }

    // Scenario C: Duplicate order submission
    if (ord.duplicateOfOrderId || ord.paymentStatus === 'duplicate_detected') {
      await registerException({
        scenarioCode: 'C',
        orderId: ord.orderId,
        category: 'duplicate_order',
        severity: 'medium',
        title: `Duplicate Order Submission (${ord.orderId})`,
        description: `Order ${ord.orderId} duplicates ${ord.duplicateOfOrderId || 'an existing recent order'}.`,
        evidence: { duplicateOfOrderId: ord.duplicateOfOrderId, customerId: ord.customerId, totalAmount: ord.totalAmount },
        recommendedResolution: 'Cancel duplicate order via Approval Centre and prevent stock allocation.',
        requiresHumanApproval: true,
        status: 'open',
        idempotencyKey: `EXC-KEY-${ord.orderId}-C`,
      });
    }

    // Scenario D: Payment failure
    if (ord.paymentStatus === 'failed' || ordPayments.some((p) => p.status === 'failed')) {
      await registerException({
        scenarioCode: 'D',
        orderId: ord.orderId,
        category: 'payment_failure',
        severity: 'medium',
        title: `Payment Failure on ${ord.orderId}`,
        description: `Demo payment authorization failed for ${ord.orderId}.`,
        evidence: { paymentStatus: ord.paymentStatus, orderTotal: ord.totalAmount },
        recommendedResolution: 'Hold fulfilment and request alternative payment method.',
        requiresHumanApproval: false,
        status: 'open',
        idempotencyKey: `EXC-KEY-${ord.orderId}-D`,
      });
    }

    // Scenario E: Delayed shipment
    const delayedShp = ordShipments.find((s) => s.status === 'delayed' || s.delayHours > 0);
    if (delayedShp) {
      await registerException({
        scenarioCode: 'E',
        orderId: ord.orderId,
        category: 'delayed_shipment',
        severity: 'high',
        title: `Delayed Shipment ${delayedShp.shipmentId} (+${delayedShp.delayHours}h)`,
        description: `Shipment for ${ord.orderId} is delayed by ${delayedShp.delayHours} hours.`,
        evidence: { shipmentId: delayedShp.shipmentId, carrier: delayedShp.carrier, delayHours: delayedShp.delayHours },
        recommendedResolution: 'Send proactive simulated customer delay notice and monitor carrier SLA.',
        requiresHumanApproval: false,
        status: 'open',
        idempotencyKey: `EXC-KEY-${ord.orderId}-E`,
      });
    }

    // Scenario F: Failed delivery
    const failedShp = ordShipments.find((s) => s.status === 'failed_delivery');
    if (failedShp) {
      await registerException({
        scenarioCode: 'F',
        orderId: ord.orderId,
        category: 'failed_delivery',
        severity: 'critical',
        title: `Failed Delivery for ${ord.orderId}`,
        description: `Carrier failed delivery for ${failedShp.shipmentId}: ${failedShp.failureReason || 'Unknown reason'}.`,
        evidence: { shipmentId: failedShp.shipmentId, reason: failedShp.failureReason },
        recommendedResolution: 'Escalate redelivery scheduling or refund/compensation approval.',
        requiresHumanApproval: true,
        status: 'open',
        idempotencyKey: `EXC-KEY-${ord.orderId}-F`,
      });
    }

    // Scenario H: Stuck order beyond threshold (pre-dispatch stages only; shipped orders follow Scenario E delay SLA)
    const hoursInState = (Date.now() - new Date(ord.updatedAt).getTime()) / 3600000;
    if (
      ['pending', 'validated', 'processing', 'packed'].includes(ord.orderStatus) &&
      hoursInState > settings.stuckOrderThresholdHours
    ) {
      await registerException({
        scenarioCode: 'H',
        orderId: ord.orderId,
        category: 'stuck_order',
        severity: 'medium',
        title: `Order Stuck in '${ord.orderStatus}' (${Math.round(hoursInState)}h)`,
        description: `${ord.orderId} exceeded the ${settings.stuckOrderThresholdHours}h SLA threshold without progress.`,
        evidence: { orderStatus: ord.orderStatus, hoursInState: Math.round(hoursInState), thresholdHours: settings.stuckOrderThresholdHours },
        recommendedResolution: 'Escalate warehouse lane check and advance fulfilment batch.',
        requiresHumanApproval: false,
        status: 'open',
        idempotencyKey: `EXC-KEY-${ord.orderId}-H`,
      });
    }
  }

  // Scenario G: Inventory below reorder threshold
  if (!orderId) {
    for (const prod of allProducts) {
      const prodInv = allInv.filter((i) => i.productId === prod.productId);
      const lowWhs = prodInv.filter((i) => i.availableQuantity < prod.reorderThreshold);
      if (lowWhs.length >= 2) {
        await registerException({
          scenarioCode: 'G',
          productId: prod.productId,
          category: 'low_stock_threshold',
          severity: 'medium',
          title: `Low Stock Threshold: ${prod.name}`,
          description: `${prod.sku} fell below reorder threshold (${prod.reorderThreshold}) at ${lowWhs.length} warehouses.`,
          evidence: {
            sku: prod.sku,
            warehousesBelow: lowWhs.map((w) => ({ warehouseId: w.warehouseId, available: w.availableQuantity })),
          },
          recommendedResolution: `Issue reorder purchase recommendation for ${prod.reorderQuantity} units per hub.`,
          requiresHumanApproval: false,
          status: 'open',
          idempotencyKey: `EXC-KEY-${prod.productId}-G`,
        });
      }
    }
  }

  const allExceptions = await exceptionsCol.find({}, { detectedAt: -1 });
  return {
    scannedOrders: orders.length,
    detectedCount: newlyCreated.length,
    exceptions: orderId ? allExceptions.filter((e) => e.orderId === orderId) : allExceptions,
  };
}

export async function resolveExceptionAutonomously(params: {
  exceptionId: string;
  actor: string;
}): Promise<{
  success: boolean;
  exception?: OperationalException;
  actionTaken: string;
  approvalCreatedId?: string;
}> {
  const exceptionsCol = getCollection<OperationalException>('exceptions');
  const exc = await exceptionsCol.findOne({ exceptionId: params.exceptionId });
  if (!exc) {
    return { success: false, actionTaken: `Exception ${params.exceptionId} not found.` };
  }

  if (exc.status === 'auto_resolved' || exc.status === 'resolved') {
    return {
      success: true,
      exception: exc,
      actionTaken: `Idempotent check: ${exc.exceptionId} was already resolved (${exc.autoActionTaken || 'completed'}).`,
    };
  }

  const settings = await getOperationalSettings();
  const now = new Date().toISOString();

  if (!settings.autoResolveSafeExceptions && !exc.requiresHumanApproval) {
    const updated = await exceptionsCol.findOneAndUpdate(
      { exceptionId: exc.exceptionId },
      { $set: { status: 'escalated', autoActionTaken: 'Autonomous auto-resolution disabled by operational settings.' } }
    );
    await recordAuditLog({
      actor: params.actor,
      actorRole: 'system_engine',
      action: 'exception.escalated_policy',
      entityType: 'exception',
      entityId: exc.exceptionId,
      summary: `Skipped autonomous fix for ${exc.exceptionId} because autoResolveSafeExceptions=false`,
    });
    return {
      success: true,
      exception: updated || undefined,
      actionTaken: 'Autonomous resolution disabled in Settings; escalated to manual operations queue.',
    };
  }

  // Safe automated resolutions vs gated human approvals
  if (exc.category === 'payment_order_mismatch' && exc.orderId) {
    const { result, attempts } = await runWithBoundedRetry(async () => {
      const verify = await verifyPaymentForOrder({
        orderId: exc.orderId!,
        syncIfSafe: true,
        actor: params.actor,
      });
      if ('error' in verify) throw new Error(verify.error);
      if (verify.duplicatePaymentsDetected) {
        return { kind: 'approval_needed' as const, verify };
      }
      const alloc = await reserveInventoryForOrder({
        orderId: exc.orderId!,
        actor: params.actor,
      });
      return { kind: 'synced' as const, verify, alloc };
    });

    if (result.kind === 'approval_needed') {
      const { approval } = await createApprovalRequest({
        orderId: exc.orderId,
        exceptionId: exc.exceptionId,
        proposedAction: 'issue_refund',
        actionLabel: `Refund Excess Duplicate Payment on ${exc.orderId}`,
        actionParams: { orderId: exc.orderId, refundAmount: result.verify.totalCapturedAmount - result.verify.orderTotal },
        aiRecommendation: result.verify.recommendation,
        evidence: [result.verify.summary],
        riskLevel: 'high',
        requestedBy: params.actor,
      });
      const updated = await exceptionsCol.findOneAndUpdate(
        { exceptionId: exc.exceptionId },
        { $set: { status: 'awaiting_approval', approvalId: approval.approvalId, retryCount: attempts - 1 } }
      );
      return {
        success: true,
        exception: updated || undefined,
        approvalCreatedId: approval.approvalId,
        actionTaken: `Duplicate payment detected; escalated to Approval Centre (${approval.approvalId}).`,
      };
    }

    const msg = `Payment verified & synced on ${exc.orderId}; inventory step: ${result.alloc.message}`;
    const updated = await exceptionsCol.findOneAndUpdate(
      { exceptionId: exc.exceptionId },
      {
        $set: {
          status: 'auto_resolved',
          autoActionTaken: msg,
          retryCount: attempts - 1,
          resolvedAt: now,
        },
      }
    );
    await recordAuditLog({
      actor: params.actor,
      actorRole: 'autonomous_agent',
      action: 'exception.auto_resolved',
      entityType: 'exception',
      entityId: exc.exceptionId,
      summary: msg,
      idempotencyKey: exc.idempotencyKey,
    });
    return { success: true, exception: updated || undefined, actionTaken: msg };
  }

  if (exc.category === 'delayed_shipment' && exc.orderId) {
    const notice = await sendCustomerDeliveryNotice({
      orderId: exc.orderId,
      message: `Simulated proactive carrier delay notice sent for ${exc.orderId}: New delivery window communicated to customer.`,
      actor: params.actor,
    });
    const updated = await exceptionsCol.findOneAndUpdate(
      { exceptionId: exc.exceptionId },
      {
        $set: {
          status: 'auto_resolved',
          autoActionTaken: notice.message,
          resolvedAt: now,
        },
      }
    );
    await recordAuditLog({
      actor: params.actor,
      actorRole: 'autonomous_agent',
      action: 'exception.auto_resolved',
      entityType: 'exception',
      entityId: exc.exceptionId,
      summary: `Resolved delayed shipment notice for ${exc.orderId}`,
      idempotencyKey: exc.idempotencyKey,
    });
    return { success: true, exception: updated || undefined, actionTaken: notice.message };
  }

  if (exc.category === 'low_stock_threshold') {
    const msg = `Logged procurement reorder recommendation and notified supply planning team.`;
    const updated = await exceptionsCol.findOneAndUpdate(
      { exceptionId: exc.exceptionId },
      { $set: { status: 'auto_resolved', autoActionTaken: msg, resolvedAt: now } }
    );
    await recordAuditLog({
      actor: params.actor,
      actorRole: 'autonomous_agent',
      action: 'exception.auto_resolved',
      entityType: 'exception',
      entityId: exc.exceptionId,
      summary: `${exc.title}: ${msg}`,
      idempotencyKey: exc.idempotencyKey,
    });
    return { success: true, exception: updated || undefined, actionTaken: msg };
  }

  if (exc.category === 'stuck_order' && exc.orderId) {
    const ordersCol = getCollection<Order>('orders');
    const ord = await ordersCol.findOne({ orderId: exc.orderId });
    if (ord && ord.orderStatus === 'processing' && ord.paymentStatus === 'verified' && ord.inventoryStatus === 'allocated') {
      await ordersCol.updateOne(
        { orderId: ord.orderId },
        {
          $set: { orderStatus: 'packed', fulfilmentStatus: 'packed', updatedAt: now },
          $push: {
            timeline: {
              eventId: `EVT-${Date.now()}`,
              timestamp: now,
              stage: 'Stuck Batch Reprioritized',
              actor: params.actor,
              summary: `Cleared stalled picking queue at ${ord.assignedWarehouseId} and advanced ${ord.orderId} to packed.`,
              status: 'completed',
            },
          },
        }
      );
      const msg = `Cleared stalled queue at ${ord.assignedWarehouseId} and advanced ${ord.orderId} to packed.`;
      const updated = await exceptionsCol.findOneAndUpdate(
        { exceptionId: exc.exceptionId },
        { $set: { status: 'auto_resolved', autoActionTaken: msg, resolvedAt: now } }
      );
      await recordAuditLog({
        actor: params.actor,
        actorRole: 'autonomous_agent',
        action: 'exception.auto_resolved',
        entityType: 'exception',
        entityId: exc.exceptionId,
        summary: msg,
        idempotencyKey: exc.idempotencyKey,
      });
      return { success: true, exception: updated || undefined, actionTaken: msg };
    }
  }

  // Sensitive actions require human approval
  if (exc.requiresHumanApproval && exc.orderId) {
    const proposedAction =
      exc.category === 'insufficient_inventory'
        ? 'reassign_inventory'
        : exc.category === 'duplicate_order'
        ? 'cancel_order'
        : 'customer_compensation';

    const { approval } = await createApprovalRequest({
      orderId: exc.orderId,
      exceptionId: exc.exceptionId,
      proposedAction,
      actionLabel: `${exc.title} — ${exc.recommendedResolution.slice(0, 64)}`,
      actionParams: {
        orderId: exc.orderId,
        ...(exc.evidence || {}),
        toWarehouseId: (exc.evidence?.alternateWarehouse as string) || 'WH-WEST',
      },
      aiRecommendation: exc.recommendedResolution,
      evidence: [exc.description, JSON.stringify(exc.evidence)],
      riskLevel: exc.severity,
      requestedBy: params.actor,
    });

    const updated = await exceptionsCol.findOneAndUpdate(
      { exceptionId: exc.exceptionId },
      { $set: { status: 'awaiting_approval', approvalId: approval.approvalId } }
    );
    await recordAuditLog({
      actor: params.actor,
      actorRole: 'autonomous_agent',
      action: 'exception.escalated_for_approval',
      entityType: 'exception',
      entityId: exc.exceptionId,
      summary: `Escalated ${exc.exceptionId} to Approval Centre (${approval.approvalId})`,
      idempotencyKey: exc.idempotencyKey,
    });
    return {
      success: true,
      exception: updated || undefined,
      approvalCreatedId: approval.approvalId,
      actionTaken: `Sensitive operation gated: created approval request ${approval.approvalId} for Administrator review.`,
    };
  }

  // Fallback for payment_failure or others -> send customer notification & mark investigating/escalated
  if (exc.orderId) {
    await sendCustomerDeliveryNotice({
      orderId: exc.orderId,
      message: `Simulated customer outreach sent for ${exc.orderId}: ${exc.recommendedResolution}`,
      actor: params.actor,
    });
  }
  const updated = await exceptionsCol.findOneAndUpdate(
    { exceptionId: exc.exceptionId },
    { $set: { status: 'escalated', autoActionTaken: 'Customer notified; escalated to Operations queue.' } }
  );
  return {
    success: true,
    exception: updated || undefined,
    actionTaken: 'Customer outreach dispatched; exception escalated for manual follow-up.',
  };
}
