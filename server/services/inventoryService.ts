import type { InventoryRecord, Order, Product, Warehouse } from '../../shared/types.ts';
import { getCollection } from '../db/connection.ts';
import { recordAuditLog } from './auditService.ts';

let reservationLock: Promise<void> = Promise.resolve();

function withReservationLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = reservationLock.then(fn, fn);
  reservationLock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

export interface InventoryCheckResult {
  product: Product;
  totalAcrossWarehouses: number;
  reservedAcrossWarehouses: number;
  availableAcrossWarehouses: number;
  belowReorderThreshold: boolean;
  recommendedReorderQty: number;
  warehouses: Array<{
    warehouseId: string;
    warehouseName: string;
    region: string;
    totalQuantity: number;
    reservedQuantity: number;
    availableQuantity: number;
    belowThreshold: boolean;
  }>;
}

export async function getInventoryOverview(): Promise<{
  products: Product[];
  warehouses: Warehouse[];
  records: InventoryRecord[];
  summary: InventoryCheckResult[];
}> {
  const [products, warehouses, records] = await Promise.all([
    getCollection<Product>('products').find({}, { productId: 1 }),
    getCollection<Warehouse>('warehouses').find({}, { warehouseId: 1 }),
    getCollection<InventoryRecord>('inventory').find({}, { productId: 1, warehouseId: 1 }),
  ]);

  const whMap = new Map(warehouses.map((w) => [w.warehouseId, w]));
  const summary: InventoryCheckResult[] = products.map((product) => {
    const prodInv = records.filter((r) => r.productId === product.productId);
    const totalAcrossWarehouses = prodInv.reduce((s, r) => s + r.totalQuantity, 0);
    const reservedAcrossWarehouses = prodInv.reduce((s, r) => s + r.reservedQuantity, 0);
    const availableAcrossWarehouses = prodInv.reduce((s, r) => s + r.availableQuantity, 0);
    const anyBelow = prodInv.some((r) => r.availableQuantity < product.reorderThreshold);
    return {
      product,
      totalAcrossWarehouses,
      reservedAcrossWarehouses,
      availableAcrossWarehouses,
      belowReorderThreshold: anyBelow,
      recommendedReorderQty: anyBelow ? product.reorderQuantity : 0,
      warehouses: prodInv.map((r) => {
        const wh = whMap.get(r.warehouseId);
        return {
          warehouseId: r.warehouseId,
          warehouseName: wh?.name || r.warehouseId,
          region: wh?.region || 'US',
          totalQuantity: r.totalQuantity,
          reservedQuantity: r.reservedQuantity,
          availableQuantity: r.availableQuantity,
          belowThreshold: r.availableQuantity < r.reorderThreshold,
        };
      }),
    };
  });

  return { products, warehouses, records, summary };
}

export async function checkInventoryAvailability(params: {
  productId?: string;
  sku?: string;
  warehouseId?: string;
}): Promise<InventoryCheckResult[]> {
  const { summary } = await getInventoryOverview();
  return summary.filter((item) => {
    if (params.productId && item.product.productId !== params.productId) return false;
    if (params.sku && item.product.sku.toLowerCase() !== params.sku.toLowerCase()) return false;
    if (params.warehouseId) {
      return item.warehouses.some((w) => w.warehouseId === params.warehouseId);
    }
    return true;
  });
}

export async function reserveInventoryForOrder(params: {
  orderId: string;
  warehouseId?: string;
  actor: string;
}): Promise<{
  success: boolean;
  warehouseId?: string;
  alternateWarehouses?: Array<{ warehouseId: string; available: number }>;
  message: string;
}> {
  return withReservationLock(async () => {
    const ordersCol = getCollection<Order>('orders');
    const invCol = getCollection<InventoryRecord>('inventory');
    const order = await ordersCol.findOne({ orderId: params.orderId });
    if (!order) {
      return { success: false, message: `Order ${params.orderId} not found.` };
    }

    if (order.orderStatus === 'cancelled') {
      return {
        success: false,
        message: `Blocked: Order ${order.orderId} is cancelled and cannot reserve inventory.`,
      };
    }

    if (order.duplicateOfOrderId) {
      return {
        success: false,
        message: `Blocked: Order ${order.orderId} is flagged as duplicate of ${order.duplicateOfOrderId}. Cancel or resolve duplicate before allocating stock.`,
      };
    }

    if (order.paymentStatus !== 'verified') {
      return {
        success: false,
        message: `Blocked: Payment for ${order.orderId} is '${order.paymentStatus}'. Verify payment before reserving inventory.`,
      };
    }

    if (order.inventoryStatus === 'allocated') {
      return {
        success: true,
        warehouseId: order.assignedWarehouseId,
        message: `Inventory already allocated for ${order.orderId} at ${order.assignedWarehouseId}.`,
      };
    }

    const targetWarehouse = params.warehouseId || order.assignedWarehouseId || 'WH-EAST';
    const invRecords = await invCol.find({ warehouseId: targetWarehouse });
    const invByProduct = new Map(invRecords.map((r) => [r.productId, r]));

    // Check every line item atomically before reserving any item
    const shortages: Array<{ productId: string; sku: string; needed: number; available: number }> = [];
    for (const item of order.products) {
      const rec = invByProduct.get(item.productId);
      const avail = rec ? rec.availableQuantity : 0;
      if (avail < item.quantity) {
        shortages.push({
          productId: item.productId,
          sku: item.sku,
          needed: item.quantity,
          available: avail,
        });
      }
    }

    if (shortages.length > 0) {
      // Find alternative warehouses that can fulfill all items
      const allInv = await invCol.find({});
      const whIds = ['WH-EAST', 'WH-CENTRAL', 'WH-WEST'].filter((w) => w !== targetWarehouse);
      const alternates: Array<{ warehouseId: string; available: number }> = [];
      for (const altWh of whIds) {
        const canFulfillAll = order.products.every((item) => {
          const rec = allInv.find((r) => r.warehouseId === altWh && r.productId === item.productId);
          return rec && rec.availableQuantity >= item.quantity;
        });
        if (canFulfillAll) {
          const minAvail = Math.min(
            ...order.products.map((item) => {
              const rec = allInv.find((r) => r.warehouseId === altWh && r.productId === item.productId);
              return rec ? rec.availableQuantity : 0;
            })
          );
          alternates.push({ warehouseId: altWh, available: minAvail });
        }
      }

      await ordersCol.updateOne(
        { orderId: order.orderId },
        {
          $set: {
            inventoryStatus: 'shortage',
            updatedAt: new Date().toISOString(),
          },
          $push: {
            timeline: {
              eventId: `EVT-${Date.now()}`,
              timestamp: new Date().toISOString(),
              stage: 'Inventory Check',
              actor: params.actor,
              summary: `Insufficient stock at ${targetWarehouse} for ${shortages.map((s) => `${s.sku} (need ${s.needed}, avail ${s.available})`).join(', ')}`,
              status: 'warning',
            },
          },
        }
      );

      return {
        success: false,
        alternateWarehouses: alternates,
        message: `Insufficient inventory in ${targetWarehouse} for ${shortages.map((s) => s.sku).join(', ')}. ${
          alternates.length > 0
            ? `Alternate warehouse(s) with full stock: ${alternates.map((a) => `${a.warehouseId} (${a.available} avail)`).join(', ')}.`
            : 'No single alternate warehouse can fulfill all items.'
        }`,
      };
    }

    // Perform atomic compare-and-reserve per line item
    const reservedItems: Array<{ productId: string; quantity: number }> = [];
    for (const item of order.products) {
      const updated = await invCol.findOneAndUpdate(
        {
          productId: item.productId,
          warehouseId: targetWarehouse,
          availableQuantity: { $gte: item.quantity },
        },
        {
          $inc: {
            reservedQuantity: item.quantity,
            availableQuantity: -item.quantity,
          },
          $set: {
            updatedAt: new Date().toISOString(),
          },
        }
      );

      if (!updated) {
        // Rollback already reserved items in this transaction
        for (const prev of reservedItems) {
          await invCol.updateOne(
            { productId: prev.productId, warehouseId: targetWarehouse },
            {
              $inc: {
                reservedQuantity: -prev.quantity,
                availableQuantity: prev.quantity,
              },
              $set: { updatedAt: new Date().toISOString() },
            }
          );
        }
        return {
          success: false,
          message: `Concurrent stock contention detected for ${item.sku} at ${targetWarehouse}. Reservation rolled back safely.`,
        };
      }
      reservedItems.push({ productId: item.productId, quantity: item.quantity });
    }

    const now = new Date().toISOString();
    await ordersCol.updateOne(
      { orderId: order.orderId },
      {
        $set: {
          inventoryStatus: 'allocated',
          assignedWarehouseId: targetWarehouse,
          fulfilmentStatus: order.fulfilmentStatus === 'awaiting' || order.fulfilmentStatus === 'halted' ? 'assigned' : order.fulfilmentStatus,
          orderStatus: ['pending', 'validated', 'exception'].includes(order.orderStatus) ? 'processing' : order.orderStatus,
          updatedAt: now,
        },
        $push: {
          timeline: {
            eventId: `EVT-${Date.now()}`,
            timestamp: now,
            stage: 'Inventory Reserved',
            actor: params.actor,
            summary: `Atomically reserved ${order.products.map((p) => `${p.quantity}x ${p.sku}`).join(', ')} at ${targetWarehouse}`,
            status: 'completed',
          },
        },
      }
    );

    await recordAuditLog({
      actor: params.actor,
      actorRole: 'system_engine',
      action: 'inventory.reserved',
      entityType: 'inventory',
      entityId: order.orderId,
      summary: `Reserved inventory at ${targetWarehouse} for ${order.orderId}`,
      metadata: { warehouseId: targetWarehouse, items: reservedItems },
    });

    return {
      success: true,
      warehouseId: targetWarehouse,
      message: `Successfully reserved stock for ${order.orderId} at ${targetWarehouse}.`,
    };
  });
}

export async function restockInventory(params: {
  productId: string;
  warehouseId: string;
  quantity: number;
  actor: string;
}): Promise<{ success: boolean; record?: InventoryRecord; message: string }> {
  if (params.quantity <= 0 || params.quantity > 10000) {
    return { success: false, message: 'Restock quantity must be between 1 and 10,000.' };
  }
  const updated = await getCollection<InventoryRecord>('inventory').findOneAndUpdate(
    { productId: params.productId, warehouseId: params.warehouseId },
    {
      $inc: {
        totalQuantity: params.quantity,
        availableQuantity: params.quantity,
      },
      $set: { updatedAt: new Date().toISOString() },
    }
  );
  if (!updated) {
    return { success: false, message: 'Inventory record not found for specified product and warehouse.' };
  }
  await recordAuditLog({
    actor: params.actor,
    actorRole: 'admin',
    action: 'inventory.restocked',
    entityType: 'inventory',
    entityId: updated.inventoryId,
    summary: `Added +${params.quantity} units of ${updated.sku} to ${updated.warehouseId}`,
  });
  return { success: true, record: updated, message: `Restocked +${params.quantity} units at ${params.warehouseId}.` };
}

export async function releaseInventoryForOrder(params: {
  orderId: string;
  actor: string;
}): Promise<{ success: boolean; message: string }> {
  return withReservationLock(async () => {
    const ordersCol = getCollection<Order>('orders');
    const invCol = getCollection<InventoryRecord>('inventory');
    const order = await ordersCol.findOne({ orderId: params.orderId });
    if (!order) return { success: false, message: `Order ${params.orderId} not found.` };
    if (order.inventoryStatus !== 'allocated' && order.inventoryStatus !== 'reassigned') {
      return { success: true, message: `No allocated stock to release for ${order.orderId}.` };
    }
    const targetWh = order.assignedWarehouseId || 'WH-EAST';
    for (const item of order.products) {
      await invCol.findOneAndUpdate(
        { productId: item.productId, warehouseId: targetWh, reservedQuantity: { $gte: item.quantity } },
        {
          $inc: { reservedQuantity: -item.quantity, availableQuantity: item.quantity },
          $set: { updatedAt: new Date().toISOString() },
        }
      );
    }
    const now = new Date().toISOString();
    await ordersCol.updateOne(
      { orderId: order.orderId },
      {
        $set: { inventoryStatus: 'released', updatedAt: now },
        $push: {
          timeline: {
            eventId: `EVT-${Date.now()}`,
            timestamp: now,
            stage: 'Inventory Released',
            actor: params.actor,
            summary: `Released reserved inventory back to ${targetWh}`,
            status: 'completed',
          },
        },
      }
    );
    await recordAuditLog({
      actor: params.actor,
      actorRole: 'system_engine',
      action: 'inventory.released',
      entityType: 'inventory',
      entityId: order.orderId,
      summary: `Released reserved stock for ${order.orderId} back to ${targetWh}`,
    });
    return { success: true, message: `Released stock for ${order.orderId} at ${targetWh}.` };
  });
}

export async function createProductWithInventory(params: {
  sku: string;
  name: string;
  category: string;
  unitPrice: number;
  reorderThreshold: number;
  reorderQuantity: number;
  weightKg: number;
  initialStockPerWarehouse: number;
  actor: string;
}): Promise<{ product: Product; records: InventoryRecord[] }> {
  const prodCol = getCollection<Product>('products');
  const invCol = getCollection<InventoryRecord>('inventory');
  const existingSku = await prodCol.findOne({ sku: params.sku });
  if (existingSku) {
    throw new Error(`SKU ${params.sku} already exists.`);
  }
  const allProds = await prodCol.find({});
  const maxProdSeq = allProds.reduce((max, p) => {
    const n = Number(p.productId.replace(/^PRD-/i, ''));
    return Number.isFinite(n) && n > max ? n : max;
  }, 0);
  const productId = `PRD-${String(maxProdSeq + 1).padStart(2, '0')}`;
  const now = new Date().toISOString();

  const product: Product = {
    productId,
    sku: params.sku,
    name: params.name,
    category: params.category,
    unitPrice: params.unitPrice,
    reorderThreshold: params.reorderThreshold,
    reorderQuantity: params.reorderQuantity,
    weightKg: params.weightKg,
    status: 'active',
    createdAt: now,
  };
  await prodCol.insertOne(product);

  const warehouses = await getCollection<Warehouse>('warehouses').find({});
  const records: InventoryRecord[] = warehouses.map((w) => ({
    inventoryId: `INV-${productId}-${w.warehouseId}`,
    productId,
    sku: product.sku,
    warehouseId: w.warehouseId,
    totalQuantity: params.initialStockPerWarehouse,
    reservedQuantity: 0,
    availableQuantity: params.initialStockPerWarehouse,
    reorderThreshold: params.reorderThreshold,
    updatedAt: now,
  }));
  await invCol.insertMany(records);

  await recordAuditLog({
    actor: params.actor,
    actorRole: 'admin',
    action: 'product.created',
    entityType: 'inventory',
    entityId: productId,
    summary: `Created product ${product.sku} (${product.name}) with ${params.initialStockPerWarehouse} units/hub`,
  });

  return { product, records };
}

export async function updateProduct(params: {
  productId: string;
  unitPrice?: number;
  reorderThreshold?: number;
  reorderQuantity?: number;
  status?: 'active' | 'discontinued';
  actor: string;
}): Promise<Product | null> {
  const patch: Record<string, unknown> = {};
  if (typeof params.unitPrice === 'number') patch.unitPrice = params.unitPrice;
  if (typeof params.reorderThreshold === 'number') patch.reorderThreshold = params.reorderThreshold;
  if (typeof params.reorderQuantity === 'number') patch.reorderQuantity = params.reorderQuantity;
  if (params.status) patch.status = params.status;

  const updated = await getCollection<Product>('products').findOneAndUpdate(
    { productId: params.productId },
    { $set: patch }
  );
  if (updated && typeof params.reorderThreshold === 'number') {
    const invCol = getCollection<InventoryRecord>('inventory');
    const recs = await invCol.find({ productId: params.productId });
    for (const r of recs) {
      await invCol.updateOne(
        { inventoryId: r.inventoryId },
        { $set: { reorderThreshold: params.reorderThreshold, updatedAt: new Date().toISOString() } }
      );
    }
  }
  if (updated) {
    await recordAuditLog({
      actor: params.actor,
      actorRole: 'admin',
      action: 'product.updated',
      entityType: 'inventory',
      entityId: params.productId,
      summary: `Updated product ${updated.sku} configuration`,
    });
  }
  return updated;
}
