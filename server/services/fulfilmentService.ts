import crypto from 'crypto';
import type { DeliveryStatus, OperationalException, Order, Shipment, Warehouse } from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { createNotification, recordAuditLog } from './auditService.ts';
import { detectOrderExceptions } from './exceptionEngine.ts';

export async function createOrDispatchShipment(params: {
  orderId: string;
  warehouseId?: string;
  carrier?: string;
  actor: string;
}): Promise<{ success: boolean; shipment?: Shipment; message: string }> {
  const ordersCol = getCollection<Order>('orders');
  const shipmentsCol = getCollection<Shipment>('shipments');
  const order = await ordersCol.findOne({ orderId: params.orderId });
  if (!order) return { success: false, message: `Order ${params.orderId} not found.` };

  if (order.orderStatus === 'cancelled') {
    return { success: false, message: `Cannot dispatch ${order.orderId}: order is cancelled.` };
  }
  if (order.duplicateOfOrderId) {
    return {
      success: false,
      message: `Cannot dispatch ${order.orderId}: flagged as duplicate of ${order.duplicateOfOrderId}.`,
    };
  }
  if (order.paymentStatus !== 'verified') {
    return { success: false, message: `Cannot dispatch ${order.orderId}: payment is '${order.paymentStatus}'.` };
  }
  if (order.inventoryStatus !== 'allocated' && order.inventoryStatus !== 'reassigned') {
    return { success: false, message: `Cannot dispatch ${order.orderId}: inventory is '${order.inventoryStatus}'.` };
  }

  const existing = await shipmentsCol.findOne({ orderId: order.orderId });
  if (existing) {
    return { success: true, shipment: existing, message: `Shipment ${existing.shipmentId} already exists for ${order.orderId}.` };
  }

  const whId = params.warehouseId || order.assignedWarehouseId || 'WH-EAST';
  const wh = await getCollection<Warehouse>('warehouses').findOne({ warehouseId: whId });
  if (!wh) return { success: false, message: `Warehouse ${whId} not found.` };

  const now = new Date().toISOString();
  const eta = new Date(Date.now() + 48 * 3600 * 1000).toISOString();
  const shipment: Shipment = {
    shipmentId: `SHP-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
    orderId: order.orderId,
    warehouseId: whId,
    carrier: params.carrier || 'FedEx Priority Freight',
    trackingNumber: `OP-TRK-${Date.now().toString().slice(-6)}`,
    status: 'in_transit',
    estimatedDelivery: eta,
    delayHours: 0,
    customerNotified: true,
    lastNotificationSummary: `Simulated dispatch email sent to ${order.customerName} with tracking number`,
    createdAt: now,
    updatedAt: now,
  };

  await shipmentsCol.insertOne(shipment);
  await ordersCol.updateOne(
    { orderId: order.orderId },
    {
      $set: {
        assignedWarehouseId: whId,
        fulfilmentStatus: 'dispatched',
        deliveryStatus: 'in_transit',
        orderStatus: 'shipped',
        updatedAt: now,
      },
      $push: {
        timeline: {
          eventId: `EVT-${Date.now()}`,
          timestamp: now,
          stage: 'Shipment Dispatched',
          actor: params.actor,
          summary: `Dispatched from ${wh.name} via ${shipment.carrier} (${shipment.trackingNumber})`,
          status: 'completed',
        },
      },
    }
  );

  await recordAuditLog({
    actor: params.actor,
    actorRole: 'operator',
    action: 'shipment.created',
    entityType: 'shipment',
    entityId: shipment.shipmentId,
    summary: `Created shipment ${shipment.shipmentId} for ${order.orderId} from ${whId}`,
  });

  return { success: true, shipment, message: `Shipment ${shipment.shipmentId} dispatched from ${wh.name}.` };
}

export async function checkDeliveryStatus(orderId: string): Promise<{
  found: boolean;
  shipment?: Shipment | null;
  orderStatus?: string;
  deliveryStatus?: string;
  isDelayed: boolean;
  isFailed: boolean;
  summary: string;
}> {
  const order = await getCollection<Order>('orders').findOne({ orderId });
  if (!order) {
    return { found: false, isDelayed: false, isFailed: false, summary: `Order ${orderId} not found.` };
  }
  const shipment = await getCollection<Shipment>('shipments').findOne({ orderId });
  if (!shipment) {
    return {
      found: true,
      shipment: null,
      orderStatus: order.orderStatus,
      deliveryStatus: order.deliveryStatus,
      isDelayed: false,
      isFailed: false,
      summary: `Order ${orderId} has not been dispatched yet (fulfilmentStatus: ${order.fulfilmentStatus}).`,
    };
  }

  const isDelayed = shipment.status === 'delayed' || shipment.delayHours > 0;
  const isFailed = shipment.status === 'failed_delivery';

  return {
    found: true,
    shipment,
    orderStatus: order.orderStatus,
    deliveryStatus: shipment.status,
    isDelayed,
    isFailed,
    summary: isFailed
      ? `Delivery FAILED for ${orderId} (${shipment.shipmentId}): ${shipment.failureReason || 'Carrier exception'}`
      : isDelayed
      ? `Shipment ${shipment.shipmentId} for ${orderId} is DELAYED by ${shipment.delayHours}h (Customer notified: ${shipment.customerNotified}).`
      : `Shipment ${shipment.shipmentId} for ${orderId} is ${shipment.status} via ${shipment.carrier}.`,
  };
}

export async function sendCustomerDeliveryNotice(params: {
  orderId: string;
  message?: string;
  actor: string;
}): Promise<{ success: boolean; message: string }> {
  const shipmentsCol = getCollection<Shipment>('shipments');
  const ordersCol = getCollection<Order>('orders');
  const shipment = await shipmentsCol.findOne({ orderId: params.orderId });
  const order = await ordersCol.findOne({ orderId: params.orderId });
  if (!order) return { success: false, message: `Order ${params.orderId} not found.` };

  const noticeText =
    params.message ||
    `Simulated customer notification sent to ${order.customerName}: Proactive shipping status update for ${order.orderId}.`;
  const now = new Date().toISOString();

  if (shipment) {
    await shipmentsCol.updateOne(
      { shipmentId: shipment.shipmentId },
      {
        $set: {
          customerNotified: true,
          lastNotificationSummary: noticeText,
          updatedAt: now,
        },
      }
    );
  }

  await ordersCol.updateOne(
    { orderId: order.orderId },
    {
      $set: { updatedAt: now },
      $push: {
        timeline: {
          eventId: `EVT-${Date.now()}`,
          timestamp: now,
          stage: 'Customer Notification (Simulated)',
          actor: params.actor,
          summary: noticeText,
          status: 'completed',
        },
      },
    }
  );

  await createNotification({
    severity: 'low',
    title: `Customer Notified: ${order.orderId}`,
    message: noticeText,
    relatedOrderId: order.orderId,
  });

  await recordAuditLog({
    actor: params.actor,
    actorRole: 'system_engine',
    action: 'customer.notified_simulated',
    entityType: 'shipment',
    entityId: shipment?.shipmentId || order.orderId,
    summary: noticeText,
  });

  return { success: true, message: noticeText };
}

export async function updateShipmentStatus(params: {
  shipmentId: string;
  status: DeliveryStatus;
  delayHours?: number;
  failureReason?: string;
  actor: string;
}): Promise<{ success: boolean; shipment?: Shipment; message: string }> {
  const shipmentsCol = getCollection<Shipment>('shipments');
  const ordersCol = getCollection<Order>('orders');
  const shipment = await shipmentsCol.findOne({ shipmentId: params.shipmentId });
  if (!shipment) return { success: false, message: `Shipment ${params.shipmentId} not found.` };

  const now = new Date().toISOString();
  const patch: Record<string, unknown> = {
    status: params.status,
    updatedAt: now,
  };
  const updateDoc: Record<string, unknown> = { $set: patch };
  if (params.status === 'delivered') {
    patch.actualDelivery = now;
    patch.delayHours = 0;
    updateDoc.$unset = { failureReason: '' };
  } else if (params.status === 'delayed') {
    patch.delayHours = params.delayHours && params.delayHours > 0 ? params.delayHours : 12;
  } else if (params.status === 'failed_delivery') {
    patch.failureReason = params.failureReason || 'Carrier reported unsuccessful delivery attempt';
  }

  const updated = await shipmentsCol.findOneAndUpdate({ shipmentId: shipment.shipmentId }, updateDoc);

  const orderStatusNext =
    params.status === 'delivered'
      ? 'delivered'
      : params.status === 'failed_delivery'
      ? 'exception'
      : 'shipped';

  await ordersCol.updateOne(
    { orderId: shipment.orderId },
    {
      $set: {
        deliveryStatus: params.status,
        orderStatus: orderStatusNext,
        updatedAt: now,
      },
      $push: {
        timeline: {
          eventId: `EVT-${Date.now()}`,
          timestamp: now,
          stage: `Delivery -> ${params.status}`,
          actor: params.actor,
          summary: `Shipment ${shipment.shipmentId} updated to ${params.status}`,
          status: params.status === 'failed_delivery' ? 'error' : params.status === 'delayed' ? 'warning' : 'completed',
        },
      },
    }
  );

  if (params.status === 'delayed' || params.status === 'failed_delivery') {
    await detectOrderExceptions(shipment.orderId);
  } else if (params.status === 'delivered') {
    const excs = await getCollection<OperationalException>('exceptions').find({ orderId: shipment.orderId });
    for (const e of excs) {
      if ((e.category === 'delayed_shipment' || e.category === 'failed_delivery') && e.status !== 'resolved') {
        await getCollection<OperationalException>('exceptions').updateOne(
          { exceptionId: e.exceptionId },
          { $set: { status: 'resolved', resolvedAt: now, autoActionTaken: 'Delivery confirmed' } }
        );
      }
    }
  }

  await recordAuditLog({
    actor: params.actor,
    actorRole: 'operator',
    action: 'shipment.status_updated',
    entityType: 'shipment',
    entityId: shipment.shipmentId,
    summary: `${shipment.shipmentId} (${shipment.orderId}) -> ${params.status}`,
  });

  return {
    success: true,
    shipment: updated || undefined,
    message: `Shipment ${shipment.shipmentId} updated to ${params.status}.`,
  };
}
