import crypto from 'crypto';
import type {
  Customer,
  Order,
  OrderStatus,
  PaymentTransaction,
  Product,
  Shipment,
} from '../../shared/types.ts';
import { ORDER_TRANSITIONS } from '../config/env.ts';
import { getCollection } from '../db/connection.ts';
import { recordAuditLog } from './auditService.ts';
import { detectOrderExceptions } from './exceptionEngine.ts';
import { releaseInventoryForOrder, reserveInventoryForOrder } from './inventoryService.ts';

export async function searchOrders(filters: {
  query?: string;
  orderStatus?: string;
  paymentStatus?: string;
  fulfilmentStatus?: string;
  deliveryStatus?: string;
  limit?: number;
}): Promise<Order[]> {
  const orders = await getCollection<Order>('orders').find({}, { createdAt: -1 });
  const q = filters.query?.trim().toLowerCase();

  const filtered = orders.filter((o) => {
    if (filters.orderStatus && filters.orderStatus !== 'all' && o.orderStatus !== filters.orderStatus) {
      return false;
    }
    if (filters.paymentStatus && filters.paymentStatus !== 'all' && o.paymentStatus !== filters.paymentStatus) {
      return false;
    }
    if (filters.fulfilmentStatus && filters.fulfilmentStatus !== 'all' && o.fulfilmentStatus !== filters.fulfilmentStatus) {
      return false;
    }
    if (filters.deliveryStatus && filters.deliveryStatus !== 'all' && o.deliveryStatus !== filters.deliveryStatus) {
      return false;
    }
    if (q) {
      const hay = [
        o.orderId,
        o.customerId,
        o.customerName,
        o.orderStatus,
        o.paymentStatus,
        o.assignedWarehouseId || '',
        ...o.products.map((p) => `${p.sku} ${p.productName}`),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return filters.limit ? filtered.slice(0, filters.limit) : filtered;
}

export async function getOrderDetails(orderId: string): Promise<{
  order: Order;
  customer: Customer | null;
  payments: PaymentTransaction[];
  shipment: Shipment | null;
} | null> {
  const order = await getCollection<Order>('orders').findOne({ orderId });
  if (!order) return null;

  const [customer, payments, shipment] = await Promise.all([
    getCollection<Customer>('customers').findOne({ customerId: order.customerId }),
    getCollection<PaymentTransaction>('payments').find({ orderId: order.orderId }),
    getCollection<Shipment>('shipments').findOne({ orderId: order.orderId }),
  ]);

  return { order, customer, payments, shipment };
}

export async function createOrder(params: {
  customerId: string;
  items: Array<{ productId: string; quantity: number }>;
  warehouseId?: string;
  idempotencyKey?: string;
  paymentBehavior?: 'succeeded' | 'pending' | 'failed';
  notes?: string;
  actor: string;
}): Promise<{
  order: Order;
  duplicateDetected: boolean;
  duplicateOfOrderId?: string;
  idempotentReplay: boolean;
}> {
  const ordersCol = getCollection<Order>('orders');

  if (params.idempotencyKey) {
    const existingIdemp = await ordersCol.findOne({ idempotencyKey: params.idempotencyKey });
    if (existingIdemp) {
      return {
        order: existingIdemp,
        duplicateDetected: Boolean(existingIdemp.duplicateOfOrderId),
        duplicateOfOrderId: existingIdemp.duplicateOfOrderId,
        idempotentReplay: true,
      };
    }
  }

  const customer = await getCollection<Customer>('customers').findOne({ customerId: params.customerId });
  if (!customer) {
    throw new Error(`Customer ${params.customerId} not found.`);
  }

  const products = await getCollection<Product>('products').find({});
  const prodMap = new Map(products.map((p) => [p.productId, p]));

  const lineItems = params.items.map((it) => {
    const prod = prodMap.get(it.productId);
    if (!prod) throw new Error(`Product ${it.productId} not found.`);
    if (!Number.isInteger(it.quantity) || it.quantity <= 0) {
      throw new Error(`Invalid quantity ${it.quantity} for ${prod.sku}.`);
    }
    return {
      productId: prod.productId,
      sku: prod.sku,
      productName: prod.name,
      quantity: it.quantity,
      unitPrice: prod.unitPrice,
    };
  });

  const totalAmount = lineItems.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);

  // Duplicate detection: check if same customer submitted identical product+quantity signature in last 2 hours
  const signature = lineItems
    .map((l) => `${l.productId}:${l.quantity}`)
    .sort()
    .join('|');
  const twoHoursAgo = Date.now() - 2 * 3600 * 1000;
  const recentCustomerOrders = await ordersCol.find({ customerId: customer.customerId });
  const matchingOriginal = recentCustomerOrders.find((o) => {
    if (o.orderStatus === 'cancelled' || o.duplicateOfOrderId) return false;
    const createdMs = new Date(o.createdAt).getTime();
    if (createdMs < twoHoursAgo) return false;
    const oSig = o.products
      .map((l) => `${l.productId}:${l.quantity}`)
      .sort()
      .join('|');
    return oSig === signature;
  });

  const allOrders = await ordersCol.find({});
  const maxOrdSeq = allOrders.reduce((max, o) => {
    const n = Number(o.orderId.replace(/^ORD/i, ''));
    return Number.isFinite(n) && n > max ? n : max;
  }, 1000);
  const orderId = `ORD${maxOrdSeq + 1}`;
  const now = new Date().toISOString();
  const paymentMode = params.paymentBehavior || 'succeeded';

  const isDuplicate = Boolean(matchingOriginal);

  const newOrder: Order = {
    orderId,
    customerId: customer.customerId,
    customerName: customer.name,
    products: lineItems,
    quantities: lineItems.map((l) => l.quantity),
    totalAmount,
    paymentStatus: isDuplicate
      ? 'duplicate_detected'
      : paymentMode === 'succeeded'
      ? 'verified'
      : paymentMode === 'failed'
      ? 'failed'
      : 'pending',
    inventoryStatus: 'unallocated',
    fulfilmentStatus: isDuplicate || paymentMode === 'failed' ? 'halted' : 'awaiting',
    deliveryStatus: 'not_dispatched',
    orderStatus: isDuplicate || paymentMode === 'failed' ? 'exception' : paymentMode === 'succeeded' ? 'validated' : 'pending',
    assignedWarehouseId: params.warehouseId || 'WH-EAST',
    idempotencyKey: params.idempotencyKey || `IDEMP-${orderId}`,
    duplicateOfOrderId: matchingOriginal?.orderId,
    isDemoRecord: true,
    notes: isDuplicate
      ? `Flagged as duplicate of ${matchingOriginal?.orderId} by Order Intake Guard`
      : params.notes,
    timeline: [
      {
        eventId: `EVT-${Date.now()}-1`,
        timestamp: now,
        stage: 'Order Intake',
        actor: params.actor,
        summary: isDuplicate
          ? `Order ${orderId} flagged as duplicate of ${matchingOriginal?.orderId} and halted`
          : `Order ${orderId} created for ${customer.name} ($${totalAmount.toLocaleString()})`,
        status: isDuplicate ? 'warning' : 'completed',
      },
    ],
    createdAt: now,
    updatedAt: now,
  };

  await ordersCol.insertOne(newOrder);

  const existingPayments = await getCollection<PaymentTransaction>('payments').find({});
  const maxPaySeq = existingPayments.reduce((max, p) => {
    const n = Number(p.paymentId.replace(/^PAY-/i, ''));
    return Number.isFinite(n) && n > max ? n : max;
  }, 2100);
  const paymentRecord: PaymentTransaction = {
    paymentId: `PAY-${maxPaySeq + 1}`,
    orderId,
    customerId: customer.customerId,
    amount: totalAmount,
    orderTotalSnapshot: totalAmount,
    currency: 'USD',
    method: 'corporate_card',
    status: isDuplicate ? 'pending' : paymentMode === 'succeeded' ? 'succeeded' : paymentMode === 'failed' ? 'failed' : 'pending',
    verified: !isDuplicate && paymentMode === 'succeeded',
    mismatchDetected: false,
    duplicateOfPaymentId: isDuplicate ? `DUP-OF-${matchingOriginal?.orderId}` : undefined,
    isDemoTransaction: true,
    gatewayRef: `DEMO-GW-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    failureReason: paymentMode === 'failed' ? 'Simulated authorization decline' : undefined,
    createdAt: now,
    updatedAt: now,
  };
  await getCollection<PaymentTransaction>('payments').insertOne(paymentRecord);

  await recordAuditLog({
    actor: params.actor,
    actorRole: 'operator',
    action: isDuplicate ? 'order.duplicate_blocked' : 'order.created',
    entityType: 'order',
    entityId: orderId,
    summary: isDuplicate
      ? `Detected duplicate submission ${orderId} matching ${matchingOriginal?.orderId}`
      : `Created order ${orderId} ($${totalAmount})`,
    idempotencyKey: newOrder.idempotencyKey,
  });

  // Interconnect lifecycle: auto-reserve stock when payment is verified and not duplicate, or detect exceptions
  if (!isDuplicate && paymentMode === 'succeeded') {
    const alloc = await reserveInventoryForOrder({
      orderId: newOrder.orderId,
      warehouseId: newOrder.assignedWarehouseId,
      actor: 'OrderPilot Intake Engine',
    });
    if (!alloc.success) {
      await ordersCol.updateOne(
        { orderId: newOrder.orderId },
        { $set: { orderStatus: 'exception', fulfilmentStatus: 'halted', updatedAt: new Date().toISOString() } }
      );
      await detectOrderExceptions(newOrder.orderId);
    }
  } else if (isDuplicate || paymentMode === 'failed') {
    await detectOrderExceptions(newOrder.orderId);
  }

  const latestOrder = (await ordersCol.findOne({ orderId: newOrder.orderId })) || newOrder;

  return {
    order: latestOrder,
    duplicateDetected: isDuplicate,
    duplicateOfOrderId: matchingOriginal?.orderId,
    idempotentReplay: false,
  };
}

export async function transitionOrderStatus(params: {
  orderId: string;
  targetStatus: OrderStatus;
  actor: string;
  reason?: string;
}): Promise<{ success: boolean; order?: Order; message: string }> {
  const ordersCol = getCollection<Order>('orders');
  const order = await ordersCol.findOne({ orderId: params.orderId });
  if (!order) {
    return { success: false, message: `Order ${params.orderId} not found.` };
  }

  const allowed = ORDER_TRANSITIONS[order.orderStatus] || [];
  if (!allowed.includes(params.targetStatus)) {
    return {
      success: false,
      message: `Invalid state transition from '${order.orderStatus}' to '${params.targetStatus}'. Permitted next states: ${
        allowed.length > 0 ? allowed.join(', ') : 'none (terminal state)'
      }.`,
    };
  }

  // Enforce business rule: never allow moving into processing/packed/shipped without verified payment
  if (
    ['validated', 'processing', 'packed', 'shipped', 'delivered'].includes(params.targetStatus) &&
    order.paymentStatus !== 'verified'
  ) {
    return {
      success: false,
      message: `Cannot transition ${order.orderId} to '${params.targetStatus}' while paymentStatus is '${order.paymentStatus}'. Verify payment transaction first.`,
    };
  }

  const now = new Date().toISOString();
  const nextFulfilment =
    params.targetStatus === 'packed'
      ? 'packed'
      : params.targetStatus === 'shipped'
      ? 'dispatched'
      : params.targetStatus === 'cancelled'
      ? 'halted'
      : order.fulfilmentStatus;

  const nextDelivery =
    params.targetStatus === 'delivered'
      ? 'delivered'
      : params.targetStatus === 'shipped' && order.deliveryStatus === 'not_dispatched'
      ? 'in_transit'
      : order.deliveryStatus;

  const updated = await ordersCol.findOneAndUpdate(
    { orderId: order.orderId },
    {
      $set: {
        orderStatus: params.targetStatus,
        fulfilmentStatus: nextFulfilment,
        deliveryStatus: nextDelivery,
        updatedAt: now,
      },
      $push: {
        timeline: {
          eventId: `EVT-${Date.now()}`,
          timestamp: now,
          stage: `Status -> ${params.targetStatus}`,
          actor: params.actor,
          summary: params.reason || `Transitioned order from ${order.orderStatus} to ${params.targetStatus}`,
          status: params.targetStatus === 'exception' ? 'warning' : 'completed',
        },
      },
    }
  );

  await recordAuditLog({
    actor: params.actor,
    actorRole: 'operator',
    action: 'order.status_transition',
    entityType: 'order',
    entityId: order.orderId,
    summary: `${order.orderId}: ${order.orderStatus} -> ${params.targetStatus}${params.reason ? ` (${params.reason})` : ''}`,
  });

  return {
    success: true,
    order: updated || undefined,
    message: `Order ${order.orderId} transitioned to '${params.targetStatus}'.`,
  };
}

export async function updateOrderDetails(params: {
  orderId: string;
  notes?: string;
  assignedWarehouseId?: string;
  actor: string;
}): Promise<{ success: boolean; order?: Order; message: string }> {
  const ordersCol = getCollection<Order>('orders');
  const existing = await ordersCol.findOne({ orderId: params.orderId });
  if (!existing) return { success: false, message: `Order ${params.orderId} not found.` };

  const patch: Record<string, unknown> = { updatedAt: new Date().toISOString() };
  if (typeof params.notes === 'string') patch.notes = params.notes;
  if (typeof params.assignedWarehouseId === 'string' && existing.inventoryStatus !== 'allocated') {
    patch.assignedWarehouseId = params.assignedWarehouseId;
  }

  const updated = await ordersCol.findOneAndUpdate({ orderId: params.orderId }, { $set: patch });
  await recordAuditLog({
    actor: params.actor,
    actorRole: 'operator',
    action: 'order.updated',
    entityType: 'order',
    entityId: params.orderId,
    summary: `Updated metadata for ${params.orderId}`,
  });
  return { success: true, order: updated || undefined, message: `Updated ${params.orderId}.` };
}

export async function cancelAndReleaseOrder(params: {
  orderId: string;
  reason?: string;
  actor: string;
}): Promise<{ success: boolean; order?: Order; message: string }> {
  const ordersCol = getCollection<Order>('orders');
  const order = await ordersCol.findOne({ orderId: params.orderId });
  if (!order) return { success: false, message: `Order ${params.orderId} not found.` };
  if (order.orderStatus === 'delivered') {
    return { success: false, message: `Delivered order ${order.orderId} cannot be cancelled.` };
  }

  await releaseInventoryForOrder({ orderId: order.orderId, actor: params.actor });
  const now = new Date().toISOString();
  const updated = await ordersCol.findOneAndUpdate(
    { orderId: order.orderId },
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
          stage: 'Order Cancelled',
          actor: params.actor,
          summary: params.reason || 'Order cancelled and reserved inventory released',
          status: 'warning',
        },
      },
    }
  );
  await recordAuditLog({
    actor: params.actor,
    actorRole: 'admin',
    action: 'order.cancelled',
    entityType: 'order',
    entityId: order.orderId,
    summary: `Cancelled ${order.orderId}${params.reason ? `: ${params.reason}` : ''}`,
  });
  return { success: true, order: updated || undefined, message: `Cancelled ${order.orderId} and released stock.` };
}
