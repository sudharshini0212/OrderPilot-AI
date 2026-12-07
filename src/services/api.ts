import type {
  AgentSessionRecord,
  AnalyticsReport,
  AppNotification,
  ApprovalRequest,
  AuditLogEntry,
  Customer,
  DashboardSummary,
  DeliveryStatus,
  EvaluationRunSummary,
  InventoryRecord,
  ManualMcpInvestigationResult,
  OperationalException,
  OperationalSettings,
  Order,
  OrderStatus,
  PaymentTransaction,
  Product,
  Shipment,
  ToolExecutionLog,
  UserProfile,
  UserRole,
  Warehouse,
  WorkflowExecution,
  WorkflowTemplate,
} from '../../shared/types';
import type { InventoryCheckResult } from '../../server/services/inventoryService';

let inMemoryToken: string | null = null;
let onUnauthorizedCallback: ((message: string) => void) | null = null;

export function setSessionToken(token: string | null) {
  inMemoryToken = token;
}

export function getSessionToken(): string | null {
  return inMemoryToken;
}

export function setUnauthorizedHandler(handler: ((message: string) => void) | null) {
  onUnauthorizedCallback = handler;
}

export class ApiError extends Error {
  status: number;
  errorCode?: string;
  retryAfterSeconds?: number;
  canUseManualFallback?: boolean;
  detectedOrderIds?: string[];
  session?: AgentSessionRecord;

  constructor(
    message: string,
    status: number,
    meta?: {
      errorCode?: string;
      retryAfterSeconds?: number;
      canUseManualFallback?: boolean;
      detectedOrderIds?: string[];
      session?: AgentSessionRecord;
    }
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.errorCode = meta?.errorCode;
    this.retryAfterSeconds = meta?.retryAfterSeconds;
    this.canUseManualFallback = meta?.canUseManualFallback;
    this.detectedOrderIds = meta?.detectedOrderIds;
    this.session = meta?.session;
  }
}

async function apiFetch<T>(path: string, options: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...((options.headers as Record<string, string>) || {}),
  };
  if (inMemoryToken) {
    headers.Authorization = `Bearer ${inMemoryToken}`;
  }

  const res = await fetch(`/api${path}`, { ...options, headers });
  const text = await res.text();
  let data: unknown = null;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }

  if (!res.ok) {
    const obj = typeof data === 'object' && data !== null ? (data as Record<string, unknown>) : {};
    const errMsg =
      'error' in obj && obj.error ? String(obj.error) : `Request failed with status ${res.status}`;
    if (res.status === 401 && path !== '/auth/session' && onUnauthorizedCallback) {
      inMemoryToken = null;
      onUnauthorizedCallback(errMsg);
    }
    throw new ApiError(errMsg, res.status, {
      errorCode: typeof obj.errorCode === 'string' ? obj.errorCode : undefined,
      retryAfterSeconds: typeof obj.retryAfterSeconds === 'number' ? obj.retryAfterSeconds : undefined,
      canUseManualFallback:
        typeof obj.canUseManualFallback === 'boolean' ? obj.canUseManualFallback : undefined,
      detectedOrderIds: Array.isArray(obj.detectedOrderIds)
        ? obj.detectedOrderIds.filter((x): x is string => typeof x === 'string')
        : undefined,
      session:
        typeof obj.session === 'object' && obj.session !== null
          ? (obj.session as AgentSessionRecord)
          : undefined,
    });
  }
  return data as T;
}

export const api = {
  getAuthConfig: () =>
    apiFetch<{ adminPasscodeRequired: boolean; operatorPasscodeRequired: boolean }>('/auth/config'),

  createSession: (role: UserRole, passcode?: string) =>
    apiFetch<{ token: string; user: UserProfile; isDemoSession: boolean; expiresAt: string }>('/auth/session', {
      method: 'POST',
      body: JSON.stringify({ role, passcode }),
    }),

  getHealth: () =>
    apiFetch<{
      status: string;
      storage: { mode: 'mongodb_atlas' | 'local_persistent_store'; databaseName: string; mongoUriConfigured: boolean; connectionError: string | null };
    }>('/health'),

  getDashboard: () => apiFetch<DashboardSummary>('/dashboard'),

  globalSearch: (q: string) =>
    apiFetch<{
      orders: Order[];
      products: InventoryCheckResult[];
      exceptions: OperationalException[];
    }>(`/search?q=${encodeURIComponent(q)}`),

  getNotifications: () => apiFetch<{ notifications: AppNotification[] }>('/notifications'),
  markNotificationRead: (id: string) =>
    apiFetch<{ ok: boolean }>(`/notifications/${encodeURIComponent(id)}/read`, { method: 'POST' }),

  getCustomers: () => apiFetch<{ customers: Customer[] }>('/customers'),

  createCustomer: (payload: {
    name: string;
    email: string;
    phone: string;
    tier?: 'standard' | 'enterprise' | 'vip';
    shippingAddress: {
      street: string;
      city: string;
      state: string;
      postalCode: string;
      country?: string;
    };
  }) =>
    apiFetch<{ customer: Customer }>('/customers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getOrders: (params?: { q?: string; orderStatus?: string; paymentStatus?: string }) => {
    const sp = new URLSearchParams();
    if (params?.q) sp.set('q', params.q);
    if (params?.orderStatus && params.orderStatus !== 'all') sp.set('orderStatus', params.orderStatus);
    if (params?.paymentStatus && params.paymentStatus !== 'all') sp.set('paymentStatus', params.paymentStatus);
    const qs = sp.toString();
    return apiFetch<{ orders: Order[] }>(`/orders${qs ? `?${qs}` : ''}`);
  },

  getOrderDetails: (orderId: string) =>
    apiFetch<{
      order: Order;
      customer: Customer | null;
      payments: PaymentTransaction[];
      shipment: Shipment | null;
    }>(`/orders/${encodeURIComponent(orderId)}`),

  createOrder: (payload: {
    customerId: string;
    items: Array<{ productId: string; quantity: number }>;
    warehouseId?: string;
    idempotencyKey?: string;
    paymentBehavior?: 'succeeded' | 'pending' | 'failed';
    notes?: string;
  }) =>
    apiFetch<{
      order: Order;
      duplicateDetected: boolean;
      duplicateOfOrderId?: string;
      idempotentReplay: boolean;
    }>('/orders', { method: 'POST', body: JSON.stringify(payload) }),

  transitionOrder: (orderId: string, targetStatus: OrderStatus, reason?: string) =>
    apiFetch<{ success: boolean; order?: Order; message: string }>(
      `/orders/${encodeURIComponent(orderId)}/transition`,
      { method: 'POST', body: JSON.stringify({ targetStatus, reason }) }
    ),

  updateOrder: (orderId: string, payload: { notes?: string; assignedWarehouseId?: string }) =>
    apiFetch<{ success: boolean; order?: Order; message: string }>(
      `/orders/${encodeURIComponent(orderId)}`,
      { method: 'PATCH', body: JSON.stringify(payload) }
    ),

  cancelOrder: (orderId: string, reason?: string) =>
    apiFetch<{ success: boolean; order?: Order; message: string }>(
      `/orders/${encodeURIComponent(orderId)}`,
      { method: 'DELETE', body: JSON.stringify({ reason }) }
    ),

  getInventory: () =>
    apiFetch<{
      products: Product[];
      warehouses: Warehouse[];
      records: InventoryRecord[];
      summary: InventoryCheckResult[];
    }>('/inventory'),

  reserveInventory: (orderId: string, warehouseId?: string) =>
    apiFetch<{
      success: boolean;
      warehouseId?: string;
      alternateWarehouses?: Array<{ warehouseId: string; available: number }>;
      message: string;
    }>('/inventory/reserve', { method: 'POST', body: JSON.stringify({ orderId, warehouseId }) }),

  restockInventory: (productId: string, warehouseId: string, quantity: number) =>
    apiFetch<{ success: boolean; message: string }>('/inventory/restock', {
      method: 'POST',
      body: JSON.stringify({ productId, warehouseId, quantity }),
    }),

  createProduct: (payload: {
    sku: string;
    name: string;
    category: string;
    unitPrice: number;
    reorderThreshold: number;
    reorderQuantity: number;
    weightKg?: number;
    initialStockPerWarehouse?: number;
  }) =>
    apiFetch<{ product: Product; records: InventoryRecord[] }>('/products', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateProduct: (
    productId: string,
    payload: {
      unitPrice?: number;
      reorderThreshold?: number;
      reorderQuantity?: number;
      status?: 'active' | 'discontinued';
    }
  ) =>
    apiFetch<{ product: Product }>(`/products/${encodeURIComponent(productId)}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  getPayments: () => apiFetch<{ payments: PaymentTransaction[] }>('/payments'),

  recordDemoPayment: (payload: {
    orderId: string;
    method?: PaymentTransaction['method'];
    status?: 'succeeded' | 'failed';
  }) =>
    apiFetch<{ success: boolean; payment?: PaymentTransaction; message: string }>('/payments', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  verifyPayment: (orderId: string, syncIfSafe = false) =>
    apiFetch<{
      orderId: string;
      verified: boolean;
      mismatchDetected: boolean;
      duplicatePaymentsDetected: boolean;
      summary: string;
      recommendation: string;
    }>(`/payments/${encodeURIComponent(orderId)}/verify`, {
      method: 'POST',
      body: JSON.stringify({ syncIfSafe }),
    }),

  requestRefundApproval: (orderId: string, paymentId: string, refundAmount: number, reason: string) =>
    apiFetch<{ approval: ApprovalRequest }>(`/payments/${encodeURIComponent(orderId)}/request-refund`, {
      method: 'POST',
      body: JSON.stringify({ paymentId, refundAmount, reason }),
    }),

  getShipments: () => apiFetch<{ shipments: Shipment[] }>('/shipments'),

  createShipment: (orderId: string, warehouseId?: string, carrier?: string) =>
    apiFetch<{ success: boolean; shipment?: Shipment; message: string }>('/shipments', {
      method: 'POST',
      body: JSON.stringify({ orderId, warehouseId, carrier }),
    }),

  sendCustomerNotice: (orderId: string, message?: string) =>
    apiFetch<{ success: boolean; message: string }>(`/shipments/${encodeURIComponent(orderId)}/notify`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),

  updateShipmentStatus: (
    shipmentId: string,
    payload: { status: DeliveryStatus; delayHours?: number; failureReason?: string }
  ) =>
    apiFetch<{ success: boolean; shipment?: Shipment; message: string }>(
      `/shipments/${encodeURIComponent(shipmentId)}/status`,
      { method: 'PATCH', body: JSON.stringify(payload) }
    ),

  getExceptions: () => apiFetch<{ exceptions: OperationalException[] }>('/exceptions'),

  scanExceptions: (orderId?: string) =>
    apiFetch<{ scannedOrders: number; detectedCount: number; exceptions: OperationalException[] }>(
      '/exceptions/scan',
      { method: 'POST', body: JSON.stringify({ orderId }) }
    ),

  resolveException: (exceptionId: string) =>
    apiFetch<{ success: boolean; actionTaken: string; approvalCreatedId?: string }>(
      `/exceptions/${encodeURIComponent(exceptionId)}/resolve`,
      { method: 'POST' }
    ),

  getApprovals: () => apiFetch<{ approvals: ApprovalRequest[] }>('/approvals'),

  decideApproval: (approvalId: string, decision: 'approved' | 'rejected', comments?: string) =>
    apiFetch<{ success: boolean; approval?: ApprovalRequest; message: string }>(
      `/approvals/${encodeURIComponent(approvalId)}/decide`,
      { method: 'POST', body: JSON.stringify({ decision, comments }) }
    ),

  getWorkflows: () =>
    apiFetch<{ templates: WorkflowTemplate[]; executions: WorkflowExecution[] }>('/workflows'),

  runWorkflow: (workflowId: string, orderId?: string) =>
    apiFetch<{ execution: WorkflowExecution }>('/workflows/run', {
      method: 'POST',
      body: JSON.stringify({ workflowId, orderId }),
    }),

  retryWorkflowExecution: (executionId: string) =>
    apiFetch<{ success: boolean; execution?: WorkflowExecution; message: string }>(
      `/workflows/executions/${encodeURIComponent(executionId)}/retry`,
      { method: 'POST' }
    ),

  getMcpCapabilities: (refresh = false) =>
    apiFetch<{
      connected: boolean;
      endpoint: string;
      transport: string;
      sessionId: string | null;
      serverVersion: { name: string; version: string } | null;
      tools: Array<{ name: string; description?: string; inputSchema?: unknown }>;
      resources: Array<{ uri: string; name: string; description?: string }>;
      prompts: Array<{ name: string; description?: string }>;
      recentExecutions: ToolExecutionLog[];
    }>(`/mcp/capabilities${refresh ? '?refresh=true' : ''}`),

  callMcpTool: (toolName: string, args: Record<string, unknown>) =>
    apiFetch<{ parsedResult: unknown; isError: boolean; durationMs: number; log: ToolExecutionLog }>(
      '/mcp/tools/call',
      { method: 'POST', body: JSON.stringify({ toolName, args }) }
    ),

  readMcpResource: (uri: string) => apiFetch<unknown>(`/mcp/resource?uri=${encodeURIComponent(uri)}`),

  getMcpPrompt: (name: string, args: Record<string, string>) =>
    apiFetch<{ messages?: Array<{ role: string; content: { type: string; text?: string } }> }>(
      '/mcp/prompt',
      { method: 'POST', body: JSON.stringify({ name, args }) }
    ),

  verifyMcpConnectivity: () =>
    apiFetch<{
      verified: boolean;
      endpoint: string;
      transport: string;
      sessionId: string | null;
      serverVersion: { name: string; version: string } | null;
      totalDurationMs: number;
      checks: Array<{ step: string; passed: boolean; durationMs: number; detail: string }>;
    }>('/mcp/verify', { method: 'POST' }),

  getAgentSessions: () =>
    apiFetch<{ sessions: AgentSessionRecord[]; toolExecutions: ToolExecutionLog[] }>('/agent/sessions'),

  runAgent: (instruction: string) =>
    apiFetch<{ session: AgentSessionRecord }>('/agent/run', {
      method: 'POST',
      body: JSON.stringify({ instruction }),
    }),

  runManualMcpInvestigation: (instruction: string, orderId?: string) =>
    apiFetch<{ investigation: ManualMcpInvestigationResult }>('/agent/manual-investigate', {
      method: 'POST',
      body: JSON.stringify({ instruction, orderId }),
    }),

  getAnalytics: (params?: { status?: string; category?: string; baselineMinutes?: number }) => {
    const sp = new URLSearchParams();
    if (params?.status && params.status !== 'all') sp.set('status', params.status);
    if (params?.category && params.category !== 'all') sp.set('category', params.category);
    if (params?.baselineMinutes) sp.set('baselineMinutes', String(params.baselineMinutes));
    const qs = sp.toString();
    return apiFetch<AnalyticsReport>(`/analytics${qs ? `?${qs}` : ''}`);
  },

  runEvaluation: () => apiFetch<EvaluationRunSummary>('/evaluation/run', { method: 'POST' }),

  getAuditLogs: (entityType = 'all') =>
    apiFetch<{ auditLogs: AuditLogEntry[] }>(`/audit-logs?entityType=${encodeURIComponent(entityType)}`),

  getSettings: () =>
    apiFetch<{
      settings: OperationalSettings;
      storage: { mode: 'mongodb_atlas' | 'local_persistent_store'; databaseName: string; mongoUriConfigured: boolean; connectionError: string | null };
    }>('/settings'),

  checkDatabaseHealth: async () => {
    const res = await fetch('/api/health/db');
    const data = (await res.json()) as {
      status: 'connected' | 'disconnected';
      connected: boolean;
      storageMode: 'mongodb_atlas' | 'local_persistent_store';
      databaseName: string;
      mongoUriConfigured: boolean;
      checks: {
        connectAndPing: { passed: boolean; durationMs: number; detail: string };
        writeTestDocument: { passed: boolean; durationMs: number; detail: string };
        readTestDocument: { passed: boolean; durationMs: number; detail: string };
        deleteTestDocument: { passed: boolean; durationMs: number; detail: string };
      };
      steps: {
        configuration: { status: 'PASS' | 'FAIL' | 'NOT_EXECUTED'; durationMs: number; detail: string };
        dnsResolution: { status: 'PASS' | 'FAIL' | 'NOT_EXECUTED'; durationMs: number; detail: string };
        tlsHandshake: { status: 'PASS' | 'FAIL' | 'NOT_EXECUTED'; durationMs: number; detail: string };
        mongoConnection: { status: 'PASS' | 'FAIL' | 'NOT_EXECUTED'; durationMs: number; detail: string };
        ping: { status: 'PASS' | 'FAIL' | 'NOT_EXECUTED'; durationMs: number; detail: string };
        insert: { status: 'PASS' | 'FAIL' | 'NOT_EXECUTED'; durationMs: number; detail: string };
        readBack: { status: 'PASS' | 'FAIL' | 'NOT_EXECUTED'; durationMs: number; detail: string };
        delete: { status: 'PASS' | 'FAIL' | 'NOT_EXECUTED'; durationMs: number; detail: string };
      };
      error: string | null;
      checkedAt: string;
    };
    return { httpStatus: res.status, ...data };
  },

  updateSettings: (payload: Partial<OperationalSettings>) =>
    apiFetch<{ settings: OperationalSettings }>('/settings', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }),

  reseedDemoData: () =>
    apiFetch<{ seeded: boolean; counts: Record<string, number> }>('/admin/seed', { method: 'POST' }),
};
