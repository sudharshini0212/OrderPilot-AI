import type { Order, PaymentTransaction } from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { recordAuditLog } from './auditService.ts';

export interface PaymentVerificationResult {
  orderId: string;
  orderTotal: number;
  orderPaymentStatus: string;
  transactions: PaymentTransaction[];
  verified: boolean;
  mismatchDetected: boolean;
  duplicatePaymentsDetected: boolean;
  totalCapturedAmount: number;
  summary: string;
  recommendation: string;
}

export async function verifyPaymentForOrder(params: {
  orderId: string;
  syncIfSafe?: boolean;
  actor: string;
}): Promise<PaymentVerificationResult | { error: string }> {
  const ordersCol = getCollection<Order>('orders');
  const paymentsCol = getCollection<PaymentTransaction>('payments');

  const order = await ordersCol.findOne({ orderId: params.orderId });
  if (!order) return { error: `Order ${params.orderId} not found.` };

  const txns = await paymentsCol.find({ orderId: params.orderId }, { createdAt: -1 });
  if (txns.length === 0) {
    return {
      orderId: order.orderId,
      orderTotal: order.totalAmount,
      orderPaymentStatus: order.paymentStatus,
      transactions: [],
      verified: false,
      mismatchDetected: true,
      duplicatePaymentsDetected: false,
      totalCapturedAmount: 0,
      summary: `No demo payment transaction exists for ${order.orderId}.`,
      recommendation: 'Hold order from fulfilment and notify customer for payment.',
    };
  }

  const succeededTxns = txns.filter((t) => t.status === 'succeeded');
  const totalCaptured = succeededTxns.reduce((s, t) => s + t.amount, 0);
  const duplicatePaymentsDetected = succeededTxns.length > 1;
  const amountMatches = succeededTxns.length === 1 && succeededTxns[0].amount === order.totalAmount;
  const orderOutOfSync = succeededTxns.length === 1 && amountMatches && order.paymentStatus !== 'verified';
  const mismatchDetected = duplicatePaymentsDetected || (succeededTxns.length > 0 && !amountMatches) || orderOutOfSync;

  let summary = '';
  let recommendation = 'No action required; payment matches order total.';

  if (duplicatePaymentsDetected) {
    summary = `Duplicate demo payment capture detected on ${order.orderId}: ${succeededTxns.length} succeeded transactions totaling $${totalCaptured} vs order total $${order.totalAmount}.`;
    recommendation = `Submit refund approval request for excess amount $${totalCaptured - order.totalAmount}.`;
  } else if (succeededTxns.length === 1 && amountMatches && orderOutOfSync) {
    summary = `Payment ${succeededTxns[0].paymentId} succeeded ($${succeededTxns[0].amount}) on demo gateway, but ${order.orderId} is still marked '${order.paymentStatus}' / '${order.orderStatus}'.`;
    recommendation = 'Safe synchronization: verify payment on order and advance order to validated.';
    if (params.syncIfSafe) {
      const now = new Date().toISOString();
      await paymentsCol.updateOne(
        { paymentId: succeededTxns[0].paymentId },
        { $set: { verified: true, mismatchDetected: false, updatedAt: now } }
      );
      await ordersCol.updateOne(
        { orderId: order.orderId },
        {
          $set: {
            paymentStatus: 'verified',
            orderStatus: order.orderStatus === 'pending' ? 'validated' : order.orderStatus,
            updatedAt: now,
          },
          $push: {
            timeline: {
              eventId: `EVT-${Date.now()}`,
              timestamp: now,
              stage: 'Payment Synchronized',
              actor: params.actor,
              summary: `Verified demo transaction ${succeededTxns[0].paymentId} ($${succeededTxns[0].amount}) and updated order status`,
              status: 'completed',
            },
          },
        }
      );
      await recordAuditLog({
        actor: params.actor,
        actorRole: 'system_engine',
        action: 'payment.synced',
        entityType: 'payment',
        entityId: succeededTxns[0].paymentId,
        summary: `Synced verified payment ${succeededTxns[0].paymentId} to ${order.orderId}`,
      });
    }
  } else if (txns.some((t) => t.status === 'failed')) {
    summary = `Demo payment failed for ${order.orderId}: ${txns.find((t) => t.status === 'failed')?.failureReason || 'Declined'}.`;
    recommendation = 'Keep order halted and request updated payment method from customer.';
  } else if (txns.every((t) => t.status === 'pending')) {
    summary = `Demo payment is still pending clearing for ${order.orderId}.`;
    recommendation = 'Await demo clearing webhook before allocating inventory.';
  } else {
    summary = `Payment ${succeededTxns[0]?.paymentId} verified ($${totalCaptured}) and aligned with ${order.orderId}.`;
  }

  return {
    orderId: order.orderId,
    orderTotal: order.totalAmount,
    orderPaymentStatus: params.syncIfSafe && orderOutOfSync ? 'verified' : order.paymentStatus,
    transactions: txns,
    verified: succeededTxns.length === 1 && amountMatches,
    mismatchDetected,
    duplicatePaymentsDetected,
    totalCapturedAmount: totalCaptured,
    summary,
    recommendation,
  };
}

export async function executeApprovedRefund(params: {
  orderId: string;
  paymentId: string;
  refundAmount: number;
  approvalId: string;
  approvedBy: string;
}): Promise<{ success: boolean; message: string }> {
  const paymentsCol = getCollection<PaymentTransaction>('payments');
  const ordersCol = getCollection<Order>('orders');
  const payment = await paymentsCol.findOne({ paymentId: params.paymentId, orderId: params.orderId });
  if (!payment) {
    return { success: false, message: `Payment ${params.paymentId} for order ${params.orderId} not found.` };
  }

  const now = new Date().toISOString();
  await paymentsCol.updateOne(
    { paymentId: payment.paymentId },
    {
      $set: {
        status: 'refunded',
        verified: false,
        mismatchDetected: false,
        updatedAt: now,
      },
    }
  );

  const remainingPayments = await paymentsCol.find({ orderId: params.orderId });
  const remainingSucceeded = remainingPayments.filter((p) => p.status === 'succeeded');
  const remainingCaptured = remainingSucceeded.reduce((sum, p) => sum + p.amount, 0);
  const order = await ordersCol.findOne({ orderId: params.orderId });
  const fullyReconciled = Boolean(order && remainingSucceeded.length === 1 && remainingCaptured === order.totalAmount);

  if (fullyReconciled && remainingSucceeded[0]) {
    await paymentsCol.updateOne(
      { paymentId: remainingSucceeded[0].paymentId },
      { $set: { verified: true, mismatchDetected: false, updatedAt: now } }
    );
  }

  await ordersCol.updateOne(
    { orderId: params.orderId },
    {
      $set: {
        paymentStatus: remainingCaptured === 0 ? 'refunded' : fullyReconciled ? 'verified' : 'mismatched',
        orderStatus: remainingCaptured === 0 ? 'cancelled' : fullyReconciled ? 'validated' : 'exception',
        fulfilmentStatus: remainingCaptured === 0 ? 'halted' : fullyReconciled ? 'assigned' : 'halted',
        updatedAt: now,
      },
      $push: {
        timeline: {
          eventId: `EVT-${Date.now()}`,
          timestamp: now,
          stage: 'Approved Demo Refund Executed',
          actor: params.approvedBy,
          summary: `Refunded $${params.refundAmount} on demo transaction ${payment.paymentId} under approval ${params.approvalId}`,
          status: 'completed',
        },
      },
    }
  );

  await recordAuditLog({
    actor: params.approvedBy,
    actorRole: 'admin',
    action: 'payment.refund_executed',
    entityType: 'payment',
    entityId: payment.paymentId,
    summary: `Executed approved demo refund of $${params.refundAmount} for ${params.orderId} (Approval: ${params.approvalId})`,
  });

  return {
    success: true,
    message: `Demo refund of $${params.refundAmount} executed on ${payment.paymentId} for ${params.orderId}.`,
  };
}

export async function recordDemoPayment(params: {
  orderId: string;
  method: PaymentTransaction['method'];
  status: 'succeeded' | 'failed';
  actor: string;
}): Promise<{ success: boolean; payment?: PaymentTransaction; message: string }> {
  const ordersCol = getCollection<Order>('orders');
  const paymentsCol = getCollection<PaymentTransaction>('payments');
  const order = await ordersCol.findOne({ orderId: params.orderId });
  if (!order) {
    return { success: false, message: `Order ${params.orderId} not found.` };
  }

  const allPayments = await paymentsCol.find({});
  const maxPaySeq = allPayments.reduce((max, p) => {
    const n = Number(p.paymentId.replace(/^PAY-/i, ''));
    return Number.isFinite(n) && n > max ? n : max;
  }, 2100);
  const now = new Date().toISOString();
  const payment: PaymentTransaction = {
    paymentId: `PAY-${maxPaySeq + 1}`,
    orderId: order.orderId,
    customerId: order.customerId,
    amount: order.totalAmount,
    orderTotalSnapshot: order.totalAmount,
    currency: 'USD',
    method: params.method,
    status: params.status,
    verified: params.status === 'succeeded',
    mismatchDetected: false,
    isDemoTransaction: true,
    gatewayRef: `DEMO-GW-RETRY-${Date.now().toString().slice(-5)}`,
    failureReason: params.status === 'failed' ? 'Simulated retry authorization declined' : undefined,
    createdAt: now,
    updatedAt: now,
  };
  await paymentsCol.insertOne(payment);

  if (params.status === 'succeeded') {
    await ordersCol.updateOne(
      { orderId: order.orderId },
      {
        $set: {
          paymentStatus: 'verified',
          orderStatus: order.orderStatus === 'pending' || order.orderStatus === 'exception' ? 'validated' : order.orderStatus,
          fulfilmentStatus: order.fulfilmentStatus === 'halted' ? 'awaiting' : order.fulfilmentStatus,
          updatedAt: now,
        },
        $push: {
          timeline: {
            eventId: `EVT-${Date.now()}`,
            timestamp: now,
            stage: 'Demo Payment Captured',
            actor: params.actor,
            summary: `Captured demo payment ${payment.paymentId} ($${payment.amount}) and validated order`,
            status: 'completed',
          },
        },
      }
    );
  }

  await recordAuditLog({
    actor: params.actor,
    actorRole: 'operator',
    action: params.status === 'succeeded' ? 'payment.demo_captured' : 'payment.demo_failed',
    entityType: 'payment',
    entityId: payment.paymentId,
    summary: `Recorded demo ${params.status} transaction ${payment.paymentId} ($${payment.amount}) for ${order.orderId}`,
  });

  return {
    success: params.status === 'succeeded',
    payment,
    message:
      params.status === 'succeeded'
        ? `Demo payment ${payment.paymentId} succeeded and ${order.orderId} is now validated.`
        : `Demo payment ${payment.paymentId} failed for ${order.orderId}.`,
  };
}
