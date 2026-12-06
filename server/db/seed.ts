import {
  type AgentSessionRecord,
  type AppNotification,
  type ApprovalRequest,
  type AuditLogEntry,
  type Customer,
  type InventoryRecord,
  type OperationalException,
  type OperationalSettings,
  type Order,
  type PaymentTransaction,
  type Product,
  type Shipment,
  type ToolExecutionLog,
  type UserProfile,
  type Warehouse,
  type WorkflowExecution,
  type WorkflowTemplate,
} from '../../shared/types.ts';
import { ALL_COLLECTIONS, getCollection } from './connection.ts';

function hoursAgo(h: number): string {
  return new Date(Date.now() - h * 3600 * 1000).toISOString();
}

function hoursFromNow(h: number): string {
  return new Date(Date.now() + h * 3600 * 1000).toISOString();
}

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  {
    workflowId: 'WF-01',
    name: 'New Order Processing',
    trigger: 'order.created',
    description: 'Validates order payload, verifies payment, reserves stock, and assigns fulfilment warehouse.',
    enabled: true,
    steps: [
      { stepId: 'step-1', name: 'Order Schema & Duplicate Check', service: 'orderService' },
      { stepId: 'step-2', name: 'Payment Verification', service: 'paymentService' },
      { stepId: 'step-3', name: 'Atomic Inventory Allocation', service: 'inventoryService' },
      { stepId: 'step-4', name: 'Warehouse Assignment', service: 'fulfilmentService' },
    ],
  },
  {
    workflowId: 'WF-02',
    name: 'Payment Verification',
    trigger: 'payment.received',
    description: 'Verifies demo transaction integrity, detects amount mismatches, and advances order status.',
    enabled: true,
    steps: [
      { stepId: 'step-1', name: 'Gateway Transaction Lookup', service: 'paymentService' },
      { stepId: 'step-2', name: 'Order Total Reconciliation', service: 'paymentService' },
      { stepId: 'step-3', name: 'Duplicate Charge Guard', service: 'paymentService' },
      { stepId: 'step-4', name: 'Update Order Payment State', service: 'orderService' },
    ],
  },
  {
    workflowId: 'WF-03',
    name: 'Inventory Allocation',
    trigger: 'order.validated',
    description: 'Performs atomic stock reservation with multi-warehouse failover evaluation.',
    enabled: true,
    steps: [
      { stepId: 'step-1', name: 'Check Primary Warehouse Stock', service: 'inventoryService' },
      { stepId: 'step-2', name: 'Evaluate Alternate Warehouses', service: 'inventoryService' },
      { stepId: 'step-3', name: 'Atomic Stock Lock', service: 'inventoryService' },
      { stepId: 'step-4', name: 'Check Reorder Thresholds', service: 'inventoryService' },
    ],
  },
  {
    workflowId: 'WF-04',
    name: 'Delayed Shipment Monitoring',
    trigger: 'scheduler.shipment_sla_check',
    description: 'Detects shipments past ETA or carrier SLA cutoff and triggers customer notification.',
    enabled: true,
    steps: [
      { stepId: 'step-1', name: 'Scan Active Shipments', service: 'fulfilmentService' },
      { stepId: 'step-2', name: 'Compute Carrier Delay Delta', service: 'fulfilmentService' },
      { stepId: 'step-3', name: 'Create Delayed Shipment Exception', service: 'exceptionEngine' },
      { stepId: 'step-4', name: 'Dispatch Customer Delay Notice', service: 'fulfilmentService' },
    ],
  },
  {
    workflowId: 'WF-05',
    name: 'Payment Mismatch Resolution',
    trigger: 'exception.payment_mismatch',
    description: 'Investigates discrepancies between payment records and order state, routing refunds to approval.',
    enabled: true,
    steps: [
      { stepId: 'step-1', name: 'Gather Payment & Order Evidence', service: 'paymentService' },
      { stepId: 'step-2', name: 'Validate Risk Policy', service: 'exceptionEngine' },
      { stepId: 'step-3', name: 'Route Safe Fix or Human Approval', service: 'approvalService' },
    ],
  },
  {
    workflowId: 'WF-06',
    name: 'Failed Delivery Handling',
    trigger: 'shipment.delivery_failed',
    description: 'Handles failed carrier delivery attempts, notifies customer, and escalates reshipment or refund.',
    enabled: true,
    steps: [
      { stepId: 'step-1', name: 'Parse Carrier Failure Reason', service: 'fulfilmentService' },
      { stepId: 'step-2', name: 'Notify Customer (Simulated)', service: 'fulfilmentService' },
      { stepId: 'step-3', name: 'Create Recovery Ticket & Escalation', service: 'approvalService' },
    ],
  },
];

export function getDemoUserProfiles(): UserProfile[] {
  const createdAt = hoursAgo(24);
  return [
    {
      userId: 'USR-DEMO-ADMIN-01',
      name: 'Hackathon Judge (Demo Admin)',
      email: 'demo-admin@orderpilot.io',
      role: 'admin',
      department: 'Hackathon Demo — Full Approval Access',
      isDemoAccount: true,
      createdAt,
    },
    {
      userId: 'USR-DEMO-OPS-01',
      name: 'Hackathon Judge (Demo Operator)',
      email: 'demo-operator@orderpilot.io',
      role: 'operator',
      department: 'Hackathon Demo — Operations Execution',
      isDemoAccount: true,
      createdAt,
    },
  ];
}

export async function ensureDemoUsers(): Promise<void> {
  const usersCol = getCollection<UserProfile>('users');
  for (const demoUser of getDemoUserProfiles()) {
    const existing = await usersCol.findOne({ userId: demoUser.userId });
    if (!existing) {
      await usersCol.insertOne(demoUser);
    }
  }
}

export async function seedDatabase(forceReset = false): Promise<{ seeded: boolean; counts: Record<string, number> }> {
  const ordersCol = getCollection<Order>('orders');
  const existingOrders = await ordersCol.countDocuments();

  if (!forceReset && existingOrders > 0) {
    await ensureDemoUsers();
    return {
      seeded: false,
      counts: { orders: existingOrders },
    };
  }

  for (const col of ALL_COLLECTIONS) {
    await getCollection(col).deleteMany({});
  }

  const users: UserProfile[] = [
    {
      userId: 'USR-ADMIN-01',
      name: 'Elena Vance',
      email: 'elena.vance@orderpilot.io',
      role: 'admin',
      department: 'VP Order Operations',
      avatarUrl: '/src/assets/images/avatar_ops_director_1796492025944.jpg',
      isDemoAccount: false,
      createdAt: hoursAgo(720),
    },
    {
      userId: 'USR-OPS-01',
      name: 'Marcus Chen',
      email: 'marcus.chen@orderpilot.io',
      role: 'operator',
      department: 'Fulfilment Operations Specialist',
      isDemoAccount: false,
      createdAt: hoursAgo(480),
    },
    ...getDemoUserProfiles(),
  ];

  const warehouses: Warehouse[] = [
    {
      warehouseId: 'WH-EAST',
      code: 'EWR-01',
      name: 'Northeast Distribution Hub',
      region: 'US-East',
      city: 'Newark',
      state: 'NJ',
      capacityUnits: 25000,
      carrierCutoffHour: 17,
      status: 'operational',
    },
    {
      warehouseId: 'WH-CENTRAL',
      code: 'DFW-02',
      name: 'Central Logistics Center',
      region: 'US-Central',
      city: 'Dallas',
      state: 'TX',
      capacityUnits: 32000,
      carrierCutoffHour: 18,
      status: 'operational',
    },
    {
      warehouseId: 'WH-WEST',
      code: 'RNO-03',
      name: 'Pacific Fulfillment Facility',
      region: 'US-West',
      city: 'Reno',
      state: 'NV',
      capacityUnits: 28000,
      carrierCutoffHour: 16,
      status: 'operational',
    },
  ];

  const products: Product[] = [
    { productId: 'PRD-01', sku: 'SKU-PRO-4KMON', name: 'UltraView 32" 4K Studio Monitor', category: 'Displays', unitPrice: 649, reorderThreshold: 15, reorderQuantity: 40, weightKg: 7.4, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-02', sku: 'SKU-DOCK-TB4', name: 'ThunderDock Pro TB4 Workstation Hub', category: 'Peripherals', unitPrice: 289, reorderThreshold: 20, reorderQuantity: 50, weightKg: 0.9, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-03', sku: 'SKU-KB-MECH75', name: 'TactilePro 75% Aluminum Keyboard', category: 'Input Devices', unitPrice: 179, reorderThreshold: 25, reorderQuantity: 60, weightKg: 1.2, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-04', sku: 'SKU-CHAIR-ERG', name: 'AeroMesh Ergonomic Task Chair', category: 'Furniture', unitPrice: 540, reorderThreshold: 10, reorderQuantity: 25, weightKg: 18.5, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-05', sku: 'SKU-DESK-STAND', name: 'Apex Dual-Motor Standing Desk Frame', category: 'Furniture', unitPrice: 480, reorderThreshold: 12, reorderQuantity: 30, weightKg: 26.0, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-06', sku: 'SKU-CAM-4KAI', name: 'ClearFrame 4K Conference Webcam', category: 'Video & Audio', unitPrice: 215, reorderThreshold: 18, reorderQuantity: 45, weightKg: 0.4, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-07', sku: 'SKU-ANC-HEAD', name: 'StudioSilence ANC Wireless Headset', category: 'Video & Audio', unitPrice: 310, reorderThreshold: 20, reorderQuantity: 50, weightKg: 0.35, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-08', sku: 'SKU-NVME-4TB', name: 'VaultDrive NVMe 4TB Enterprise SSD', category: 'Storage', unitPrice: 395, reorderThreshold: 15, reorderQuantity: 40, weightKg: 0.2, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-09', sku: 'SKU-NAS-8BAY', name: 'CoreRack 8-Bay Rackmount NAS', category: 'Networking', unitPrice: 1290, reorderThreshold: 6, reorderQuantity: 15, weightKg: 9.8, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-10', sku: 'SKU-SW-24POE', name: 'NetPulse 24-Port PoE+ Managed Switch', category: 'Networking', unitPrice: 460, reorderThreshold: 10, reorderQuantity: 25, weightKg: 3.4, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-11', sku: 'SKU-UPS-1500', name: 'VoltGuard 1500VA Smart UPS', category: 'Power', unitPrice: 275, reorderThreshold: 12, reorderQuantity: 30, weightKg: 12.6, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-12', sku: 'SKU-BAR-LIGHT', name: 'LumenArc Asymmetric Monitor Light Bar', category: 'Accessories', unitPrice: 115, reorderThreshold: 30, reorderQuantity: 80, weightKg: 0.6, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-13', sku: 'SKU-ARM-DUAL', name: 'FlexMount Dual Gas-Spring Monitor Arm', category: 'Accessories', unitPrice: 165, reorderThreshold: 22, reorderQuantity: 50, weightKg: 4.8, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-14', sku: 'SKU-ROUTER-6E', name: 'MeshWave Wi-Fi 6E Enterprise Access Point', category: 'Networking', unitPrice: 340, reorderThreshold: 14, reorderQuantity: 35, weightKg: 1.1, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-15', sku: 'SKU-MIC-USB', name: 'VocalCast Broadcast Condenser Mic', category: 'Video & Audio', unitPrice: 149, reorderThreshold: 20, reorderQuantity: 45, weightKg: 0.7, status: 'active', createdAt: hoursAgo(900) },
    { productId: 'PRD-16', sku: 'SKU-SCAN-DOC', name: 'RapidSheet Duplex Document Scanner', category: 'Peripherals', unitPrice: 420, reorderThreshold: 8, reorderQuantity: 20, weightKg: 3.2, status: 'active', createdAt: hoursAgo(900) },
  ];

  // Construct warehouse-level inventory with realistic quantities AND deliberate Scenario B & G setups:
  // PRD-02 (SKU-DOCK-TB4) has 0 available in WH-EAST (for ORD1026), 4 in WH-CENTRAL, 42 available in WH-WEST!
  // PRD-09 (SKU-NAS-8BAY) is below reorder threshold across hubs (Scenario G)!
  // PRD-16 (SKU-SCAN-DOC) is critically low across WH-EAST and WH-CENTRAL!
  const inventory: InventoryRecord[] = [];
  const stockMatrix: Record<string, [number, number, number]> = {
    'PRD-01': [48, 34, 52],
    'PRD-02': [2, 6, 46], // WH-EAST has 2 total, 2 reserved => 0 available! WH-WEST has 46 available!
    'PRD-03': [85, 62, 70],
    'PRD-04': [18, 24, 16],
    'PRD-05': [22, 19, 25],
    'PRD-06': [40, 31, 44],
    'PRD-07': [55, 42, 38],
    'PRD-08': [32, 28, 35],
    'PRD-09': [3, 2, 4], // Below reorderThreshold (6) in all warehouses (Scenario G)
    'PRD-10': [26, 21, 18],
    'PRD-11': [19, 24, 22],
    'PRD-12': [90, 75, 82],
    'PRD-13': [44, 39, 41],
    'PRD-14': [28, 33, 27],
    'PRD-15': [52, 40, 48],
    'PRD-16': [4, 5, 19], // Low stock in East & Central
  };

  const reservedMatrix: Record<string, [number, number, number]> = {
    'PRD-02': [2, 2, 4],
    'PRD-09': [1, 0, 1],
    'PRD-16': [2, 1, 2],
  };

  const whIds = ['WH-EAST', 'WH-CENTRAL', 'WH-WEST'];
  for (const prod of products) {
    const totals = stockMatrix[prod.productId] || [30, 30, 30];
    const reserveds = reservedMatrix[prod.productId] || [2, 2, 2];
    whIds.forEach((whId, idx) => {
      const totalQuantity = totals[idx];
      const reservedQuantity = Math.min(totalQuantity, reserveds[idx]);
      inventory.push({
        inventoryId: `INV-${prod.productId}-${whId}`,
        productId: prod.productId,
        sku: prod.sku,
        warehouseId: whId,
        totalQuantity,
        reservedQuantity,
        availableQuantity: totalQuantity - reservedQuantity,
        reorderThreshold: prod.reorderThreshold,
        updatedAt: hoursAgo(2),
      });
    });
  }

  const customers: Customer[] = [
    { customerId: 'CUST-101', name: 'Meridian Architecture Group', email: 'procurement@meridianarch.com', phone: '+1-212-555-0142', tier: 'enterprise', shippingAddress: { street: '450 Lexington Ave, Suite 1400', city: 'New York', state: 'NY', postalCode: '10017', country: 'US' }, createdAt: hoursAgo(800) },
    { customerId: 'CUST-102', name: 'Northstar FinTech Labs', email: 'ops@northstarfintech.io', phone: '+1-415-555-0193', tier: 'enterprise', shippingAddress: { street: '600 Montgomery St', city: 'San Francisco', state: 'CA', postalCode: '94111', country: 'US' }, createdAt: hoursAgo(750) },
    { customerId: 'CUST-103', name: 'Hannah Lindqvist', email: 'hannah.l@studioforma.co', phone: '+1-512-555-0174', tier: 'vip', shippingAddress: { street: '301 Congress Ave', city: 'Austin', state: 'TX', postalCode: '78701', country: 'US' }, createdAt: hoursAgo(620) },
    { customerId: 'CUST-104', name: 'Cobalt Robotics Inc.', email: 'supply@cobaltrobotics.ai', phone: '+1-617-555-0128', tier: 'enterprise', shippingAddress: { street: '125 High St', city: 'Boston', state: 'MA', postalCode: '02110', country: 'US' }, createdAt: hoursAgo(580) },
    { customerId: 'CUST-105', name: 'David Kowalski', email: 'dkowalski@bluepeak.net', phone: '+1-312-555-0166', tier: 'standard', shippingAddress: { street: '233 S Wacker Dr', city: 'Chicago', state: 'IL', postalCode: '60606', country: 'US' }, createdAt: hoursAgo(500) },
    { customerId: 'CUST-106', name: 'Solstice Media Collective', email: 'it@solsticemedia.com', phone: '+1-310-555-0115', tier: 'vip', shippingAddress: { street: '1901 Avenue of the Stars', city: 'Los Angeles', state: 'CA', postalCode: '90067', country: 'US' }, createdAt: hoursAgo(450) },
    { customerId: 'CUST-107', name: 'Evergreen Health Partners', email: 'purchasing@evergreenhealth.org', phone: '+1-206-555-0181', tier: 'enterprise', shippingAddress: { street: '1201 Third Ave', city: 'Seattle', state: 'WA', postalCode: '98101', country: 'US' }, createdAt: hoursAgo(420) },
    { customerId: 'CUST-108', name: 'Priya Nair', email: 'priya.nair@quantumpulse.dev', phone: '+1-404-555-0159', tier: 'standard', shippingAddress: { street: '191 Peachtree St NE', city: 'Atlanta', state: 'GA', postalCode: '30303', country: 'US' }, createdAt: hoursAgo(380) },
    { customerId: 'CUST-109', name: 'Atlas Freight Analytics', email: 'hardware@atlasfreight.io', phone: '+1-303-555-0137', tier: 'enterprise', shippingAddress: { street: '1801 California St', city: 'Denver', state: 'CO', postalCode: '80202', country: 'US' }, createdAt: hoursAgo(340) },
    { customerId: 'CUST-110', name: 'Samuel Osei', email: 'sosei@brightpathstudio.com', phone: '+1-646-555-0190', tier: 'standard', shippingAddress: { street: '85 Broad St', city: 'New York', state: 'NY', postalCode: '10004', country: 'US' }, createdAt: hoursAgo(300) },
    { customerId: 'CUST-111', name: 'Beacon Legal Associates', email: 'admin@beaconlegal.com', phone: '+1-202-555-0148', tier: 'vip', shippingAddress: { street: '1401 Pennsylvania Ave NW', city: 'Washington', state: 'DC', postalCode: '20004', country: 'US' }, createdAt: hoursAgo(260) },
    { customerId: 'CUST-112', name: 'Cascade Engineering Co.', email: 'orders@cascadeeng.com', phone: '+1-503-555-0177', tier: 'enterprise', shippingAddress: { street: '1120 NW Couch St', city: 'Portland', state: 'OR', postalCode: '97209', country: 'US' }, createdAt: hoursAgo(210) },
  ];

  const prodMap = new Map(products.map((p) => [p.productId, p]));
  const custMap = new Map(customers.map((c) => [c.customerId, c]));

  function buildOrder(params: {
    orderId: string;
    customerId: string;
    items: Array<{ productId: string; qty: number }>;
    paymentStatus: Order['paymentStatus'];
    inventoryStatus: Order['inventoryStatus'];
    fulfilmentStatus: Order['fulfilmentStatus'];
    deliveryStatus: Order['deliveryStatus'];
    orderStatus: Order['orderStatus'];
    warehouseId?: string;
    hoursOld: number;
    updatedHoursOld?: number;
    idempotencyKey?: string;
    duplicateOfOrderId?: string;
    notes?: string;
  }): Order {
    const cust = custMap.get(params.customerId)!;
    const lineItems = params.items.map((it) => {
      const p = prodMap.get(it.productId)!;
      return {
        productId: p.productId,
        sku: p.sku,
        productName: p.name,
        quantity: it.qty,
        unitPrice: p.unitPrice,
      };
    });
    const totalAmount = lineItems.reduce((sum, li) => sum + li.unitPrice * li.quantity, 0);
    const createdAt = hoursAgo(params.hoursOld);
    const updatedAt = hoursAgo(params.updatedHoursOld ?? Math.max(0.5, params.hoursOld - 1));
    return {
      orderId: params.orderId,
      customerId: cust.customerId,
      customerName: cust.name,
      products: lineItems,
      quantities: lineItems.map((l) => l.quantity),
      totalAmount,
      paymentStatus: params.paymentStatus,
      inventoryStatus: params.inventoryStatus,
      fulfilmentStatus: params.fulfilmentStatus,
      deliveryStatus: params.deliveryStatus,
      orderStatus: params.orderStatus,
      assignedWarehouseId: params.warehouseId,
      idempotencyKey: params.idempotencyKey,
      duplicateOfOrderId: params.duplicateOfOrderId,
      isDemoRecord: true,
      notes: params.notes,
      timeline: [
        {
          eventId: `EVT-${params.orderId}-1`,
          timestamp: createdAt,
          stage: 'Order Intake',
          actor: 'Order Intake Gateway',
          summary: `Order ${params.orderId} submitted for $${totalAmount.toLocaleString()}`,
          status: 'completed',
        },
        {
          eventId: `EVT-${params.orderId}-2`,
          timestamp: updatedAt,
          stage: 'Current State',
          actor: 'OrderPilot Operations',
          summary: `Order status: ${params.orderStatus} · Payment: ${params.paymentStatus} · Fulfilment: ${params.fulfilmentStatus}`,
          status: params.orderStatus === 'exception' ? 'warning' : params.orderStatus === 'delivered' ? 'completed' : 'pending',
        },
      ],
      createdAt,
      updatedAt,
    };
  }

  const orders: Order[] = [
    // Delivered healthy orders (ORD1001 - ORD1012)
    buildOrder({ orderId: 'ORD1001', customerId: 'CUST-101', items: [{ productId: 'PRD-01', qty: 2 }, { productId: 'PRD-13', qty: 2 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-EAST', hoursOld: 140 }),
    buildOrder({ orderId: 'ORD1002', customerId: 'CUST-102', items: [{ productId: 'PRD-08', qty: 4 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-WEST', hoursOld: 132 }),
    buildOrder({ orderId: 'ORD1003', customerId: 'CUST-103', items: [{ productId: 'PRD-04', qty: 2 }, { productId: 'PRD-05', qty: 2 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-CENTRAL', hoursOld: 120 }),
    buildOrder({ orderId: 'ORD1004', customerId: 'CUST-104', items: [{ productId: 'PRD-10', qty: 3 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-EAST', hoursOld: 112 }),
    buildOrder({ orderId: 'ORD1005', customerId: 'CUST-105', items: [{ productId: 'PRD-03', qty: 5 }, { productId: 'PRD-12', qty: 5 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-CENTRAL', hoursOld: 98 }),
    buildOrder({ orderId: 'ORD1006', customerId: 'CUST-106', items: [{ productId: 'PRD-06', qty: 4 }, { productId: 'PRD-15', qty: 4 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-WEST', hoursOld: 90 }),
    buildOrder({ orderId: 'ORD1007', customerId: 'CUST-107', items: [{ productId: 'PRD-11', qty: 6 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-WEST', hoursOld: 84 }),
    buildOrder({ orderId: 'ORD1008', customerId: 'CUST-108', items: [{ productId: 'PRD-07', qty: 3 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-EAST', hoursOld: 76 }),
    buildOrder({ orderId: 'ORD1009', customerId: 'CUST-109', items: [{ productId: 'PRD-14', qty: 5 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-CENTRAL', hoursOld: 68 }),
    buildOrder({ orderId: 'ORD1010', customerId: 'CUST-110', items: [{ productId: 'PRD-01', qty: 1 }, { productId: 'PRD-03', qty: 1 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-EAST', hoursOld: 60 }),
    buildOrder({ orderId: 'ORD1011', customerId: 'CUST-111', items: [{ productId: 'PRD-16', qty: 2 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-EAST', hoursOld: 54 }),
    buildOrder({ orderId: 'ORD1012', customerId: 'CUST-112', items: [{ productId: 'PRD-08', qty: 2 }, { productId: 'PRD-12', qty: 6 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delivered', orderStatus: 'delivered', warehouseId: 'WH-WEST', hoursOld: 48 }),

    // In-progress healthy orders (ORD1013 - ORD1018)
    buildOrder({ orderId: 'ORD1013', customerId: 'CUST-101', items: [{ productId: 'PRD-05', qty: 3 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'in_transit', orderStatus: 'shipped', warehouseId: 'WH-EAST', hoursOld: 26 }),
    // ORD1014: Stuck in processing > 24h (Scenario H)
    buildOrder({ orderId: 'ORD1014', customerId: 'CUST-102', items: [{ productId: 'PRD-07', qty: 4 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'picking', deliveryStatus: 'not_dispatched', orderStatus: 'processing', warehouseId: 'WH-WEST', hoursOld: 34, updatedHoursOld: 32, notes: 'Picking batch stalled at RNO-03 packing lane' }),
    buildOrder({ orderId: 'ORD1015', customerId: 'CUST-104', items: [{ productId: 'PRD-10', qty: 2 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'packed', deliveryStatus: 'not_dispatched', orderStatus: 'packed', warehouseId: 'WH-EAST', hoursOld: 14 }),
    buildOrder({ orderId: 'ORD1016', customerId: 'CUST-105', items: [{ productId: 'PRD-06', qty: 3 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'in_transit', orderStatus: 'shipped', warehouseId: 'WH-CENTRAL', hoursOld: 22 }),
    buildOrder({ orderId: 'ORD1017', customerId: 'CUST-108', items: [{ productId: 'PRD-13', qty: 4 }], paymentStatus: 'pending', inventoryStatus: 'unallocated', fulfilmentStatus: 'awaiting', deliveryStatus: 'not_dispatched', orderStatus: 'pending', warehouseId: 'WH-EAST', hoursOld: 4, notes: 'Awaiting ACH demo clearing' }),
    buildOrder({ orderId: 'ORD1018', customerId: 'CUST-110', items: [{ productId: 'PRD-15', qty: 2 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'assigned', deliveryStatus: 'not_dispatched', orderStatus: 'validated', warehouseId: 'WH-EAST', hoursOld: 6 }),

    // Scenario F: Failed delivery (ORD1019)
    buildOrder({ orderId: 'ORD1019', customerId: 'CUST-106', items: [{ productId: 'PRD-01', qty: 2 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'failed_delivery', orderStatus: 'exception', warehouseId: 'WH-WEST', hoursOld: 52, notes: 'Carrier could not access loading dock after 2 attempts' }),

    // Scenario D: Payment failure (ORD1020)
    buildOrder({ orderId: 'ORD1020', customerId: 'CUST-109', items: [{ productId: 'PRD-14', qty: 3 }], paymentStatus: 'failed', inventoryStatus: 'unallocated', fulfilmentStatus: 'halted', deliveryStatus: 'not_dispatched', orderStatus: 'exception', warehouseId: 'WH-CENTRAL', hoursOld: 18, notes: 'Demo corporate card declined (insufficient credit limit)' }),

    // Auto-resolved earlier example for dashboard proof (ORD1021)
    buildOrder({ orderId: 'ORD1021', customerId: 'CUST-103', items: [{ productId: 'PRD-11', qty: 2 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'packed', deliveryStatus: 'not_dispatched', orderStatus: 'packed', warehouseId: 'WH-CENTRAL', hoursOld: 20, notes: 'Payment sync auto-recovered by OrderPilot Engine' }),

    // Scenario 5 / Refund request candidate (ORD1022): duplicate payment / overcharge refund approval pending
    buildOrder({ orderId: 'ORD1022', customerId: 'CUST-111', items: [{ productId: 'PRD-04', qty: 2 }], paymentStatus: 'mismatched', inventoryStatus: 'allocated', fulfilmentStatus: 'halted', deliveryStatus: 'not_dispatched', orderStatus: 'exception', warehouseId: 'WH-EAST', hoursOld: 16, notes: 'Customer requested partial refund due to duplicate demo gateway charge' }),

    // Another healthy shipped & awaiting fulfilment orders (ORD1023, ORD1024)
    buildOrder({ orderId: 'ORD1023', customerId: 'CUST-107', items: [{ productId: 'PRD-08', qty: 3 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'in_transit', orderStatus: 'shipped', warehouseId: 'WH-WEST', hoursOld: 19 }),
    buildOrder({ orderId: 'ORD1024', customerId: 'CUST-112', items: [{ productId: 'PRD-03', qty: 6 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'assigned', deliveryStatus: 'not_dispatched', orderStatus: 'processing', warehouseId: 'WH-WEST', hoursOld: 10 }),

    // SCENARIO 1 (A): Payment successful in payments collection, but ORD1025 still stuck in pending!
    buildOrder({ orderId: 'ORD1025', customerId: 'CUST-101', items: [{ productId: 'PRD-01', qty: 2 }, { productId: 'PRD-03', qty: 2 }], paymentStatus: 'pending', inventoryStatus: 'unallocated', fulfilmentStatus: 'awaiting', deliveryStatus: 'not_dispatched', orderStatus: 'pending', warehouseId: 'WH-EAST', hoursOld: 12, updatedHoursOld: 12, idempotencyKey: 'IDEMP-ORD1025', notes: 'Webhook missed: payment succeeded on demo gateway but order still pending' }),

    // SCENARIO 2 (B): Insufficient inventory in WH-EAST for PRD-02 (0 available), stock available in WH-WEST (42 available)
    buildOrder({ orderId: 'ORD1026', customerId: 'CUST-104', items: [{ productId: 'PRD-02', qty: 5 }], paymentStatus: 'verified', inventoryStatus: 'shortage', fulfilmentStatus: 'halted', deliveryStatus: 'not_dispatched', orderStatus: 'exception', warehouseId: 'WH-EAST', hoursOld: 9, idempotencyKey: 'IDEMP-ORD1026', notes: 'Primary WH-EAST out of available stock for SKU-DOCK-TB4; check alternate hubs' }),

    // SCENARIO 3 (E): Delayed shipment for ORD1027
    buildOrder({ orderId: 'ORD1027', customerId: 'CUST-105', items: [{ productId: 'PRD-05', qty: 2 }], paymentStatus: 'verified', inventoryStatus: 'allocated', fulfilmentStatus: 'dispatched', deliveryStatus: 'delayed', orderStatus: 'shipped', warehouseId: 'WH-CENTRAL', hoursOld: 64, idempotencyKey: 'IDEMP-ORD1027', notes: 'Carrier hub weather delay exceeded 18h SLA' }),

    // SCENARIO 4 (C): Duplicate order submission ORD1028 (duplicate of ORD1024)
    buildOrder({ orderId: 'ORD1028', customerId: 'CUST-112', items: [{ productId: 'PRD-03', qty: 6 }], paymentStatus: 'duplicate_detected', inventoryStatus: 'unallocated', fulfilmentStatus: 'halted', deliveryStatus: 'not_dispatched', orderStatus: 'exception', warehouseId: 'WH-WEST', hoursOld: 9.8, duplicateOfOrderId: 'ORD1024', notes: 'Submitted 12 minutes after ORD1024 with identical customer & SKU quantities' }),
  ];

  const payments: PaymentTransaction[] = orders.map((ord, idx) => {
    const num = idx + 1;
    const isPending = ord.orderId === 'ORD1017';
    const isFailed = ord.orderId === 'ORD1020';
    const isMismatch1025 = ord.orderId === 'ORD1025';
    const isMismatch1022 = ord.orderId === 'ORD1022';
    const isDuplicate1028 = ord.orderId === 'ORD1028';

    return {
      paymentId: `PAY-${2000 + num}`,
      orderId: ord.orderId,
      customerId: ord.customerId,
      amount: ord.totalAmount,
      orderTotalSnapshot: ord.totalAmount,
      currency: 'USD',
      method: idx % 3 === 0 ? 'corporate_card' : idx % 3 === 1 ? 'ach_transfer' : 'wire_demo',
      status: isFailed ? 'failed' : isPending ? 'pending' : 'succeeded',
      verified: !isPending && !isFailed && !isDuplicate1028,
      mismatchDetected: isMismatch1025 || isMismatch1022,
      duplicateOfPaymentId: isDuplicate1028 ? 'PAY-2024' : undefined,
      isDemoTransaction: true,
      gatewayRef: `DEMO-GW-${10000 + num}`,
      failureReason: isFailed ? 'Card authorization declined by simulated issuer (code: 51)' : undefined,
      createdAt: ord.createdAt,
      updatedAt: ord.updatedAt,
    };
  });

  // Add a duplicate payment record for ORD1022 to substantiate refund evidence
  payments.push({
    paymentId: 'PAY-2099',
    orderId: 'ORD1022',
    customerId: 'CUST-111',
    amount: 1080,
    orderTotalSnapshot: 1080,
    currency: 'USD',
    method: 'corporate_card',
    status: 'succeeded',
    verified: false,
    mismatchDetected: true,
    duplicateOfPaymentId: 'PAY-2022',
    isDemoTransaction: true,
    gatewayRef: 'DEMO-GW-10099-DUP',
    createdAt: hoursAgo(15.8),
    updatedAt: hoursAgo(15.8),
  });

  const shipments: Shipment[] = orders
    .filter((o) => o.fulfilmentStatus === 'dispatched')
    .map((o, idx) => {
      const isDelayed = o.orderId === 'ORD1027';
      const isFailed = o.orderId === 'ORD1019';
      const isDelivered = o.deliveryStatus === 'delivered';
      return {
        shipmentId: `SHP-${3000 + idx + 1}`,
        orderId: o.orderId,
        warehouseId: o.assignedWarehouseId || 'WH-EAST',
        carrier: idx % 2 === 0 ? 'FedEx Priority Freight' : 'UPS Supply Chain',
        trackingNumber: `OP-TRK-${880010 + idx}`,
        status: o.deliveryStatus,
        estimatedDelivery: isDelayed ? hoursAgo(18) : isDelivered ? hoursAgo(12) : hoursFromNow(24),
        actualDelivery: isDelivered ? hoursAgo(10) : undefined,
        delayHours: isDelayed ? 18 : 0,
        failureReason: isFailed ? 'Recipient facility closed; loading dock inaccessible' : undefined,
        customerNotified: isDelivered || isFailed,
        lastNotificationSummary: isFailed
          ? 'Simulated SMS/Email sent to IT team at Solstice Media Collective regarding dock access'
          : isDelivered
          ? 'Delivery confirmation sent'
          : undefined,
        createdAt: o.createdAt,
        updatedAt: o.updatedAt,
      };
    });

  const exceptions: OperationalException[] = [
    {
      exceptionId: 'EXC-5001',
      scenarioCode: 'A',
      orderId: 'ORD1025',
      category: 'payment_order_mismatch',
      severity: 'high',
      title: 'Payment Verified on Gateway but Order Pending',
      description: 'Order ORD1025 remains in pending state despite succeeded demo payment PAY-2025 ($1,656).',
      evidence: { paymentId: 'PAY-2025', paymentStatus: 'succeeded', orderStatus: 'pending', amount: 1656 },
      recommendedResolution: 'Sync payment verification to ORD1025, validate order, and trigger stock allocation.',
      requiresHumanApproval: false,
      status: 'open',
      retryCount: 0,
      maxRetries: 3,
      idempotencyKey: 'EXC-KEY-ORD1025-A',
      detectedAt: hoursAgo(11),
    },
    {
      exceptionId: 'EXC-5002',
      scenarioCode: 'B',
      orderId: 'ORD1026',
      productId: 'PRD-02',
      category: 'insufficient_inventory',
      severity: 'high',
      title: 'Primary Warehouse Stockout for SKU-DOCK-TB4',
      description: 'ORD1026 requires 5 units of ThunderDock Pro TB4 Workstation Hub; WH-EAST has 0 available.',
      evidence: { sku: 'SKU-DOCK-TB4', requestedQty: 5, primaryWarehouse: 'WH-EAST', primaryAvailable: 0, alternateWarehouse: 'WH-WEST', alternateAvailable: 42 },
      recommendedResolution: 'Reassign fulfilment warehouse to WH-WEST (42 available) via Approval Centre or split shipment.',
      requiresHumanApproval: true,
      approvalId: 'APR-7002',
      status: 'awaiting_approval',
      retryCount: 1,
      maxRetries: 3,
      idempotencyKey: 'EXC-KEY-ORD1026-B',
      detectedAt: hoursAgo(8.5),
    },
    {
      exceptionId: 'EXC-5003',
      scenarioCode: 'C',
      orderId: 'ORD1028',
      category: 'duplicate_order',
      severity: 'medium',
      title: 'Duplicate Order Submission Blocked',
      description: 'ORD1028 matches ORD1024 (Cascade Engineering Co., 6x SKU-KB-MECH75) submitted within duplicate window.',
      evidence: { duplicateOf: 'ORD1024', customerId: 'CUST-112', totalAmount: 1074, timeDeltaMinutes: 12 },
      recommendedResolution: 'Hold ORD1028 from inventory allocation and request admin cancellation approval.',
      requiresHumanApproval: true,
      approvalId: 'APR-7003',
      status: 'awaiting_approval',
      retryCount: 0,
      maxRetries: 3,
      idempotencyKey: 'EXC-KEY-ORD1028-C',
      detectedAt: hoursAgo(9.5),
    },
    {
      exceptionId: 'EXC-5004',
      scenarioCode: 'D',
      orderId: 'ORD1020',
      category: 'payment_failure',
      severity: 'medium',
      title: 'Demo Payment Authorization Failed',
      description: 'Payment PAY-2020 for ORD1020 failed due to simulated corporate card limit.',
      evidence: { paymentId: 'PAY-2020', gatewayRef: 'DEMO-GW-10020', reason: 'Insufficient credit limit (code 51)' },
      recommendedResolution: 'Notify customer to update payment method; keep stock unallocated.',
      requiresHumanApproval: false,
      status: 'open',
      retryCount: 1,
      maxRetries: 3,
      idempotencyKey: 'EXC-KEY-ORD1020-D',
      detectedAt: hoursAgo(17),
    },
    {
      exceptionId: 'EXC-5005',
      scenarioCode: 'E',
      orderId: 'ORD1027',
      category: 'delayed_shipment',
      severity: 'high',
      title: 'Shipment SHP-3019 Delayed Beyond SLA (+18h)',
      description: 'Shipment for ORD1027 exceeded estimated delivery window by 18 hours without customer notice.',
      evidence: { shipmentId: 'SHP-3019', carrier: 'FedEx Priority Freight', delayHours: 18, customerNotified: false },
      recommendedResolution: 'Dispatch simulated proactive delay notice to customer and flag carrier SLA breach.',
      requiresHumanApproval: false,
      status: 'open',
      retryCount: 0,
      maxRetries: 3,
      idempotencyKey: 'EXC-KEY-ORD1027-E',
      detectedAt: hoursAgo(6),
    },
    {
      exceptionId: 'EXC-5006',
      scenarioCode: 'F',
      orderId: 'ORD1019',
      category: 'failed_delivery',
      severity: 'critical',
      title: 'Failed Delivery After 2 Carrier Attempts',
      description: 'Shipment SHP-3015 for ORD1019 failed delivery at Los Angeles loading dock.',
      evidence: { shipmentId: 'SHP-3015', carrier: 'UPS Supply Chain', failureReason: 'Loading dock inaccessible' },
      recommendedResolution: 'Coordinate redelivery window or escalate compensation/refund if cancelled.',
      requiresHumanApproval: true,
      status: 'escalated',
      retryCount: 2,
      maxRetries: 3,
      idempotencyKey: 'EXC-KEY-ORD1019-F',
      detectedAt: hoursAgo(14),
    },
    {
      exceptionId: 'EXC-5007',
      scenarioCode: 'G',
      productId: 'PRD-09',
      category: 'low_stock_threshold',
      severity: 'medium',
      title: 'Network-Wide Low Stock: CoreRack 8-Bay NAS',
      description: 'SKU-NAS-8BAY available inventory dropped below reorder threshold (6) across all 3 warehouses.',
      evidence: { sku: 'SKU-NAS-8BAY', totalAvailable: 7, thresholdPerHub: 6, warehousesBelow: ['WH-EAST', 'WH-CENTRAL', 'WH-WEST'] },
      recommendedResolution: 'Issue purchase reorder recommendation for 15 units per distribution hub.',
      autoActionTaken: 'Generated procurement reorder alert for SKU-NAS-8BAY',
      requiresHumanApproval: false,
      status: 'auto_resolved',
      retryCount: 0,
      maxRetries: 3,
      idempotencyKey: 'EXC-KEY-PRD-09-G',
      detectedAt: hoursAgo(5),
      resolvedAt: hoursAgo(4.8),
    },
    {
      exceptionId: 'EXC-5008',
      scenarioCode: 'H',
      orderId: 'ORD1014',
      category: 'stuck_order',
      severity: 'medium',
      title: 'Order Stuck in Processing > 24 Hours',
      description: 'ORD1014 has remained in processing status for 32 hours at RNO-03.',
      evidence: { currentStatus: 'processing', hoursInStatus: 32, thresholdHours: 24, warehouseId: 'WH-WEST' },
      recommendedResolution: 'Reprioritize picking batch at WH-WEST and advance to packed once verified.',
      requiresHumanApproval: false,
      status: 'open',
      retryCount: 0,
      maxRetries: 3,
      idempotencyKey: 'EXC-KEY-ORD1014-H',
      detectedAt: hoursAgo(3),
    },
    {
      exceptionId: 'EXC-5009',
      scenarioCode: 'A',
      orderId: 'ORD1021',
      category: 'payment_order_mismatch',
      severity: 'low',
      title: 'Delayed Payment Webhook Reconciled',
      description: 'ORD1021 payment state synchronized automatically with PAY-2021.',
      evidence: { paymentId: 'PAY-2021', orderId: 'ORD1021' },
      recommendedResolution: 'Sync order paymentStatus to verified.',
      autoActionTaken: 'Synchronized paymentStatus=verified and progressed order to packed',
      requiresHumanApproval: false,
      status: 'auto_resolved',
      retryCount: 0,
      maxRetries: 3,
      idempotencyKey: 'EXC-KEY-ORD1021-A',
      detectedAt: hoursAgo(19),
      resolvedAt: hoursAgo(18.9),
    },
  ];

  const approvals: ApprovalRequest[] = [
    {
      approvalId: 'APR-7001',
      orderId: 'ORD1022',
      proposedAction: 'issue_refund',
      actionLabel: 'Issue Duplicate Charge Refund ($1,080)',
      actionParams: { orderId: 'ORD1022', paymentId: 'PAY-2099', refundAmount: 1080, reason: 'Duplicate gateway capture verified' },
      aiRecommendation: 'Approve $1,080 demo refund for duplicate capture PAY-2099 while retaining primary payment PAY-2022.',
      evidence: [
        'PAY-2022 ($1,080) and duplicate PAY-2099 ($1,080) captured $2,160 total within 12 minutes',
        'Order ORD1022 totalAmount is $1,080',
        'Customer Beacon Legal Associates requested refund confirmation',
      ],
      riskLevel: 'high',
      requestedBy: 'OrderPilot AI Agent',
      requestedAt: hoursAgo(15),
      status: 'pending',
    },
    {
      approvalId: 'APR-7002',
      orderId: 'ORD1026',
      exceptionId: 'EXC-5002',
      proposedAction: 'reassign_inventory',
      actionLabel: 'Reassign Warehouse WH-EAST -> WH-WEST (5x SKU-DOCK-TB4)',
      actionParams: { orderId: 'ORD1026', productId: 'PRD-02', fromWarehouseId: 'WH-EAST', toWarehouseId: 'WH-WEST', quantity: 5 },
      aiRecommendation: 'Approve cross-country inventory reassignment to WH-WEST (42 available units) to avoid 5-day restock delay.',
      evidence: [
        'WH-EAST available quantity for PRD-02 is 0 (2 total, 2 reserved)',
        'WH-WEST has 42 available units ready for immediate dispatch',
        'Shipping differential estimated at +1 business day',
      ],
      riskLevel: 'medium',
      requestedBy: 'OrderPilot AI Agent',
      requestedAt: hoursAgo(8),
      status: 'pending',
    },
    {
      approvalId: 'APR-7003',
      orderId: 'ORD1028',
      exceptionId: 'EXC-5003',
      proposedAction: 'cancel_order',
      actionLabel: 'Cancel Duplicate Order ORD1028 (Duplicate of ORD1024)',
      actionParams: { orderId: 'ORD1028', duplicateOfOrderId: 'ORD1024', releaseInventory: false },
      aiRecommendation: 'Cancel ORD1028 as verified duplicate of ORD1024; prevent double shipment and void duplicate payment hold.',
      evidence: [
        'Identical customer CUST-112, identical 6x SKU-KB-MECH75 ($1,074)',
        'Submitted 12 minutes after ORD1024',
        'No stock was reserved for ORD1028',
      ],
      riskLevel: 'medium',
      requestedBy: 'OrderPilot Exception Engine',
      requestedAt: hoursAgo(9),
      status: 'pending',
    },
    {
      approvalId: 'APR-7004',
      orderId: 'ORD1012',
      proposedAction: 'customer_compensation',
      actionLabel: 'Issue $45 Shipping Delay Credit',
      actionParams: { orderId: 'ORD1012', creditAmount: 45, reason: 'SLA breach compensation' },
      aiRecommendation: 'Approved credit for enterprise customer Cascade Engineering Co.',
      evidence: ['Carrier arrived 14 hours after guaranteed morning window'],
      riskLevel: 'low',
      requestedBy: 'OrderPilot AI Agent',
      requestedAt: hoursAgo(44),
      status: 'executed',
      decidedBy: 'Elena Vance (Admin)',
      decidedAt: hoursAgo(42),
      comments: 'Approved per enterprise SLA policy.',
      executionResult: 'Demo credit memo $45 recorded and order audit updated.',
    },
  ];

  const workflowExecutions: WorkflowExecution[] = [
    {
      executionId: 'WFX-8001',
      workflowId: 'WF-01',
      workflowName: 'New Order Processing',
      trigger: 'order.created (ORD1023)',
      orderId: 'ORD1023',
      status: 'succeeded',
      retryCount: 0,
      maxRetries: 3,
      idempotencyKey: 'WFX-ORD1023-01',
      finalOutcome: 'Order validated, payment verified, stock reserved at WH-WEST, dispatched via UPS.',
      steps: [
        { stepId: 'step-1', name: 'Order Schema & Duplicate Check', status: 'completed', startedAt: hoursAgo(19), completedAt: hoursAgo(19), message: 'No duplicate detected' },
        { stepId: 'step-2', name: 'Payment Verification', status: 'completed', startedAt: hoursAgo(19), completedAt: hoursAgo(19), message: 'PAY-2023 verified ($1,185)' },
        { stepId: 'step-3', name: 'Atomic Inventory Allocation', status: 'completed', startedAt: hoursAgo(19), completedAt: hoursAgo(19), message: 'Reserved 3 units at WH-WEST' },
        { stepId: 'step-4', name: 'Warehouse Assignment', status: 'completed', startedAt: hoursAgo(19), completedAt: hoursAgo(18.9), message: 'Assigned WH-WEST' },
      ],
      startedAt: hoursAgo(19),
      lastExecutedAt: hoursAgo(18.9),
      completedAt: hoursAgo(18.9),
    },
    {
      executionId: 'WFX-8002',
      workflowId: 'WF-02',
      workflowName: 'Payment Verification',
      trigger: 'payment.received (ORD1021)',
      orderId: 'ORD1021',
      status: 'recovered',
      retryCount: 1,
      maxRetries: 3,
      idempotencyKey: 'WFX-ORD1021-02',
      finalOutcome: 'Recovered on retry #1 after transient gateway timeout; PAY-2021 verified.',
      steps: [
        { stepId: 'step-1', name: 'Gateway Transaction Lookup', status: 'completed', startedAt: hoursAgo(20), completedAt: hoursAgo(19.9), message: 'Retry #1 succeeded' },
        { stepId: 'step-2', name: 'Order Total Reconciliation', status: 'completed', startedAt: hoursAgo(19.9), completedAt: hoursAgo(19.9), message: 'Matched $550' },
        { stepId: 'step-3', name: 'Duplicate Charge Guard', status: 'completed', startedAt: hoursAgo(19.9), completedAt: hoursAgo(19.9), message: 'Unique transaction' },
        { stepId: 'step-4', name: 'Update Order Payment State', status: 'completed', startedAt: hoursAgo(19.9), completedAt: hoursAgo(19.8), message: 'Marked verified' },
      ],
      startedAt: hoursAgo(20),
      lastExecutedAt: hoursAgo(19.8),
      completedAt: hoursAgo(19.8),
    },
    {
      executionId: 'WFX-8003',
      workflowId: 'WF-03',
      workflowName: 'Inventory Allocation',
      trigger: 'order.validated (ORD1026)',
      orderId: 'ORD1026',
      status: 'failed',
      retryCount: 3,
      maxRetries: 3,
      idempotencyKey: 'WFX-ORD1026-03',
      failureReason: 'Primary hub WH-EAST has 0 available units for PRD-02 after 3 bounded allocation attempts; escalated to Approval Centre.',
      finalOutcome: 'Escalated to APR-7002 for cross-warehouse reassignment to WH-WEST.',
      steps: [
        { stepId: 'step-1', name: 'Check Primary Warehouse Stock', status: 'failed', startedAt: hoursAgo(8.8), completedAt: hoursAgo(8.7), message: 'WH-EAST available=0, needed=5' },
        { stepId: 'step-2', name: 'Evaluate Alternate Warehouses', status: 'completed', startedAt: hoursAgo(8.7), completedAt: hoursAgo(8.6), message: 'Found 42 available at WH-WEST' },
        { stepId: 'step-3', name: 'Atomic Stock Lock', status: 'skipped', message: 'Awaiting human approval APR-7002' },
        { stepId: 'step-4', name: 'Check Reorder Thresholds', status: 'completed', startedAt: hoursAgo(8.6), completedAt: hoursAgo(8.5), message: 'Low-stock alert raised for WH-EAST' },
      ],
      startedAt: hoursAgo(8.8),
      lastExecutedAt: hoursAgo(8.5),
    },
    {
      executionId: 'WFX-8004',
      workflowId: 'WF-05',
      workflowName: 'Payment Mismatch Resolution',
      trigger: 'exception.payment_mismatch (ORD1022)',
      orderId: 'ORD1022',
      status: 'awaiting_approval',
      retryCount: 0,
      maxRetries: 3,
      idempotencyKey: 'WFX-ORD1022-05',
      finalOutcome: 'Refund request APR-7001 ($1,080) queued for Admin sign-off.',
      steps: [
        { stepId: 'step-1', name: 'Gather Payment & Order Evidence', status: 'completed', startedAt: hoursAgo(15.2), completedAt: hoursAgo(15.1), message: 'Detected duplicate charge PAY-2099' },
        { stepId: 'step-2', name: 'Validate Risk Policy', status: 'completed', startedAt: hoursAgo(15.1), completedAt: hoursAgo(15.1), message: 'Refund exceeds autonomous limit; requires admin' },
        { stepId: 'step-3', name: 'Route Safe Fix or Human Approval', status: 'completed', startedAt: hoursAgo(15.1), completedAt: hoursAgo(15.0), message: 'Created APR-7001' },
      ],
      startedAt: hoursAgo(15.2),
      lastExecutedAt: hoursAgo(15.0),
    },
    {
      executionId: 'WFX-8005',
      workflowId: 'WF-06',
      workflowName: 'Failed Delivery Handling',
      trigger: 'shipment.delivery_failed (ORD1019)',
      orderId: 'ORD1019',
      status: 'escalated',
      retryCount: 2,
      maxRetries: 3,
      idempotencyKey: 'WFX-ORD1019-06',
      failureReason: 'Carrier redelivery window unavailable via automated API; escalated to Operations Lead.',
      finalOutcome: 'Customer notified; escalated to critical exception EXC-5006.',
      steps: [
        { stepId: 'step-1', name: 'Parse Carrier Failure Reason', status: 'completed', startedAt: hoursAgo(14), completedAt: hoursAgo(14), message: 'Dock inaccessible' },
        { stepId: 'step-2', name: 'Notify Customer (Simulated)', status: 'completed', startedAt: hoursAgo(14), completedAt: hoursAgo(13.9), message: 'Notification sent to Solstice Media' },
        { stepId: 'step-3', name: 'Create Recovery Ticket & Escalation', status: 'completed', startedAt: hoursAgo(13.9), completedAt: hoursAgo(13.8), message: 'Escalated EXC-5006' },
      ],
      startedAt: hoursAgo(14),
      lastExecutedAt: hoursAgo(13.8),
    },
  ];

  const toolExecutions: ToolExecutionLog[] = [
    {
      toolExecutionId: 'TOOL-9001',
      sessionId: 'SES-901',
      toolName: 'get_order_details',
      source: 'mcp_client',
      inputParams: { orderId: 'ORD1022' },
      status: 'succeeded',
      resultSummary: 'Retrieved ORD1022 ($1,080, status=exception, paymentStatus=mismatched)',
      durationMs: 18,
      timestamp: hoursAgo(15.1),
    },
    {
      toolExecutionId: 'TOOL-9002',
      sessionId: 'SES-901',
      toolName: 'verify_payment',
      source: 'mcp_client',
      inputParams: { orderId: 'ORD1022' },
      status: 'succeeded',
      resultSummary: 'Detected 2 succeeded demo payments (PAY-2022, PAY-2099) totaling $3,240 vs $1,080 order',
      durationMs: 22,
      timestamp: hoursAgo(15.1),
    },
    {
      toolExecutionId: 'TOOL-9003',
      sessionId: 'SES-901',
      toolName: 'request_action_approval',
      source: 'mcp_client',
      inputParams: { orderId: 'ORD1022', proposedAction: 'issue_refund', refundAmount: 1080 },
      status: 'succeeded',
      resultSummary: 'Created approval request APR-7001 pending Admin review',
      durationMs: 15,
      timestamp: hoursAgo(15.0),
    },
  ];

  const agentSessions: AgentSessionRecord[] = [
    {
      sessionId: 'SES-901',
      instruction: 'Investigate payment mismatch on ORD1022 and create a refund approval request if verified.',
      actor: 'Elena Vance',
      model: 'gemini-4-hydrogen',
      status: 'awaiting_approval',
      toolsDiscoveredCount: 13,
      toolsExecutedCount: 3,
      createdApprovalIds: ['APR-7001'],
      totalDurationMs: 1240,
      createdAt: hoursAgo(15.0),
      steps: [
        { stepNumber: 1, phase: 'tool_discovery', summary: 'Discovered 13 MCP tools from hosted OrderPilot MCP server' },
        { stepNumber: 2, phase: 'tool_execution', summary: 'Executed get_order_details for ORD1022', toolName: 'get_order_details', toolInput: { orderId: 'ORD1022' }, toolStatus: 'succeeded', durationMs: 18 },
        { stepNumber: 3, phase: 'tool_execution', summary: 'Executed verify_payment for ORD1022', toolName: 'verify_payment', toolInput: { orderId: 'ORD1022' }, toolStatus: 'succeeded', durationMs: 22 },
        { stepNumber: 4, phase: 'approval_gate', summary: 'Submitted refund approval request APR-7001 ($1,080) — blocked direct refund execution pending Admin approval', toolName: 'request_action_approval', toolInput: { orderId: 'ORD1022', proposedAction: 'issue_refund', refundAmount: 1080 }, toolStatus: 'succeeded', durationMs: 15 },
      ],
      finalResponse: 'Investigation of ORD1022 confirmed duplicate demo gateway capture PAY-2099 ($1,080) alongside PAY-2022. Because refunds require human sign-off, approval request APR-7001 has been queued in the Approval Centre.',
    },
  ];

  const auditLogs: AuditLogEntry[] = [
    {
      auditId: 'AUD-1001',
      timestamp: hoursAgo(42),
      actor: 'Elena Vance',
      actorRole: 'admin',
      action: 'approval.executed',
      entityType: 'approval',
      entityId: 'APR-7004',
      summary: 'Approved and executed $45 shipping delay credit for ORD1012',
      idempotencyKey: 'AUD-APR-7004',
    },
    {
      auditId: 'AUD-1002',
      timestamp: hoursAgo(18.9),
      actor: 'OrderPilot Exception Engine',
      actorRole: 'system_engine',
      action: 'exception.auto_resolved',
      entityType: 'order',
      entityId: 'ORD1021',
      summary: 'Automatically reconciled payment PAY-2021 and progressed ORD1021 to packed',
      idempotencyKey: 'EXC-KEY-ORD1021-A',
    },
    {
      auditId: 'AUD-1003',
      timestamp: hoursAgo(15.0),
      actor: 'OrderPilot AI Agent',
      actorRole: 'autonomous_agent',
      action: 'approval.requested',
      entityType: 'approval',
      entityId: 'APR-7001',
      summary: 'Created refund approval request APR-7001 ($1,080) for ORD1022 after MCP payment verification',
    },
    {
      auditId: 'AUD-1004',
      timestamp: hoursAgo(9.5),
      actor: 'OrderPilot Duplicate Guard',
      actorRole: 'system_engine',
      action: 'order.duplicate_blocked',
      entityType: 'order',
      entityId: 'ORD1028',
      summary: 'Blocked duplicate order ORD1028 matching ORD1024 and queued cancellation approval APR-7003',
      idempotencyKey: 'EXC-KEY-ORD1028-C',
    },
    {
      auditId: 'AUD-1005',
      timestamp: hoursAgo(8.5),
      actor: 'OrderPilot Workflow Engine',
      actorRole: 'system_engine',
      action: 'workflow.escalated',
      entityType: 'workflow',
      entityId: 'WFX-8003',
      summary: 'Inventory allocation failed at WH-EAST for ORD1026; escalated reassignment to WH-WEST (APR-7002)',
      idempotencyKey: 'WFX-ORD1026-03',
    },
    {
      auditId: 'AUD-1006',
      timestamp: hoursAgo(4.8),
      actor: 'OrderPilot Inventory Monitor',
      actorRole: 'system_engine',
      action: 'inventory.reorder_alert',
      entityType: 'inventory',
      entityId: 'PRD-09',
      summary: 'Generated network-wide reorder recommendation for SKU-NAS-8BAY (7 available across 3 hubs)',
      idempotencyKey: 'EXC-KEY-PRD-09-G',
    },
  ];

  const notifications: AppNotification[] = [
    {
      notificationId: 'NTF-01',
      severity: 'critical',
      title: 'Failed Delivery Requires Intervention',
      message: 'ORD1019 (Solstice Media Collective) failed delivery after 2 carrier attempts.',
      relatedOrderId: 'ORD1019',
      read: false,
      createdAt: hoursAgo(14),
    },
    {
      notificationId: 'NTF-02',
      severity: 'high',
      title: 'Pending Refund Approval ($1,080)',
      message: 'APR-7001 for ORD1022 awaits administrator verification in Approval Centre.',
      relatedOrderId: 'ORD1022',
      read: false,
      createdAt: hoursAgo(15),
    },
    {
      notificationId: 'NTF-03',
      severity: 'high',
      title: 'Payment-Order Mismatch on ORD1025',
      message: 'PAY-2025 succeeded ($1,656) while ORD1025 remains in pending state.',
      relatedOrderId: 'ORD1025',
      read: false,
      createdAt: hoursAgo(11),
    },
    {
      notificationId: 'NTF-04',
      severity: 'medium',
      title: 'Shipment Delay Exceeded 18h SLA',
      message: 'ORD1027 shipment SHP-3019 delayed in transit; customer notification pending.',
      relatedOrderId: 'ORD1027',
      read: false,
      createdAt: hoursAgo(6),
    },
  ];

  const settings: OperationalSettings = {
    settingsId: 'DEFAULT',
    stuckOrderThresholdHours: 24,
    manualProcessingBaselineMinutes: 14,
    maxWorkflowRetries: 3,
    autoResolveSafeExceptions: true,
    requireApprovalAboveAmount: 250,
    updatedAt: hoursAgo(24),
    updatedBy: 'Elena Vance',
  };

  await Promise.all([
    getCollection<UserProfile>('users').insertMany(users),
    getCollection<Warehouse>('warehouses').insertMany(warehouses),
    getCollection<Product>('products').insertMany(products),
    getCollection<InventoryRecord>('inventory').insertMany(inventory),
    getCollection<Customer>('customers').insertMany(customers),
    ordersCol.insertMany(orders),
    getCollection<PaymentTransaction>('payments').insertMany(payments),
    getCollection<Shipment>('shipments').insertMany(shipments),
    getCollection<OperationalException>('exceptions').insertMany(exceptions),
    getCollection<ApprovalRequest>('approvals').insertMany(approvals),
    getCollection<WorkflowTemplate>('workflows').insertMany(WORKFLOW_TEMPLATES),
    getCollection<WorkflowExecution>('workflowExecutions').insertMany(workflowExecutions),
    getCollection<AgentSessionRecord>('agentSessions').insertMany(agentSessions),
    getCollection<ToolExecutionLog>('toolExecutions').insertMany(toolExecutions),
    getCollection<AuditLogEntry>('auditLogs').insertMany(auditLogs),
    getCollection<AppNotification>('notifications').insertMany(notifications),
    getCollection<OperationalSettings>('settings').insertOne(settings),
  ]);

  return {
    seeded: true,
    counts: {
      orders: orders.length,
      products: products.length,
      warehouses: warehouses.length,
      inventory: inventory.length,
      payments: payments.length,
      shipments: shipments.length,
      exceptions: exceptions.length,
      approvals: approvals.length,
      workflows: WORKFLOW_TEMPLATES.length,
    },
  };
}
