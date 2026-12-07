export type UserRole = 'admin' | 'operator';

export interface UserProfile {
  userId: string;
  name: string;
  email: string;
  role: UserRole;
  department: string;
  avatarUrl?: string;
  isDemoAccount?: boolean;
  createdAt: string;
}

export interface Customer {
  customerId: string;
  name: string;
  email: string;
  phone: string;
  tier: 'standard' | 'enterprise' | 'vip';
  shippingAddress: {
    street: string;
    city: string;
    state: string;
    postalCode: string;
    country: string;
  };
  createdAt: string;
}

export interface Product {
  productId: string;
  sku: string;
  name: string;
  category: string;
  unitPrice: number;
  reorderThreshold: number;
  reorderQuantity: number;
  weightKg: number;
  status: 'active' | 'discontinued';
  createdAt: string;
}

export interface Warehouse {
  warehouseId: string;
  code: string;
  name: string;
  region: string;
  city: string;
  state: string;
  capacityUnits: number;
  carrierCutoffHour: number;
  status: 'operational' | 'congested' | 'maintenance';
}

export interface InventoryRecord {
  inventoryId: string;
  productId: string;
  sku: string;
  warehouseId: string;
  totalQuantity: number;
  reservedQuantity: number;
  availableQuantity: number;
  reorderThreshold: number;
  updatedAt: string;
}

export type OrderStatus =
  | 'pending'
  | 'validated'
  | 'processing'
  | 'packed'
  | 'shipped'
  | 'delivered'
  | 'exception'
  | 'cancelled';

export type PaymentStatus =
  | 'pending'
  | 'verified'
  | 'failed'
  | 'mismatched'
  | 'duplicate_detected'
  | 'refund_pending'
  | 'refunded';

export type InventoryAllocationStatus =
  | 'unallocated'
  | 'allocated'
  | 'shortage'
  | 'reassigned'
  | 'released';

export type FulfilmentStatus =
  | 'awaiting'
  | 'assigned'
  | 'picking'
  | 'packed'
  | 'dispatched'
  | 'halted';

export type DeliveryStatus =
  | 'not_dispatched'
  | 'in_transit'
  | 'delayed'
  | 'failed_delivery'
  | 'delivered';

export interface OrderTimelineEvent {
  eventId: string;
  timestamp: string;
  stage: string;
  actor: string;
  summary: string;
  status: 'completed' | 'warning' | 'error' | 'pending';
}

export interface OrderLineItem {
  productId: string;
  sku: string;
  productName: string;
  quantity: number;
  unitPrice: number;
}

export interface Order {
  orderId: string;
  customerId: string;
  customerName: string;
  products: OrderLineItem[];
  quantities: number[];
  totalAmount: number;
  paymentStatus: PaymentStatus;
  inventoryStatus: InventoryAllocationStatus;
  fulfilmentStatus: FulfilmentStatus;
  deliveryStatus: DeliveryStatus;
  orderStatus: OrderStatus;
  assignedWarehouseId?: string;
  idempotencyKey?: string;
  duplicateOfOrderId?: string;
  isDemoRecord?: boolean;
  notes?: string;
  timeline: OrderTimelineEvent[];
  createdAt: string;
  updatedAt: string;
}

export interface PaymentTransaction {
  paymentId: string;
  orderId: string;
  customerId: string;
  amount: number;
  orderTotalSnapshot: number;
  currency: string;
  method: 'corporate_card' | 'ach_transfer' | 'wire_demo' | 'wallet_demo';
  status: 'succeeded' | 'pending' | 'failed' | 'refunded';
  verified: boolean;
  mismatchDetected: boolean;
  duplicateOfPaymentId?: string;
  isDemoTransaction: true;
  gatewayRef: string;
  failureReason?: string;
  createdAt: string;
  updatedAt: string;
}

export interface Shipment {
  shipmentId: string;
  orderId: string;
  warehouseId: string;
  carrier: string;
  trackingNumber: string;
  status: DeliveryStatus;
  estimatedDelivery: string;
  actualDelivery?: string;
  delayHours: number;
  failureReason?: string;
  customerNotified: boolean;
  lastNotificationSummary?: string;
  createdAt: string;
  updatedAt: string;
}

export type ExceptionCategory =
  | 'payment_order_mismatch'
  | 'insufficient_inventory'
  | 'duplicate_order'
  | 'payment_failure'
  | 'delayed_shipment'
  | 'failed_delivery'
  | 'low_stock_threshold'
  | 'stuck_order';

export type RiskSeverity = 'low' | 'medium' | 'high' | 'critical';

export type ExceptionStatus =
  | 'open'
  | 'investigating'
  | 'auto_resolved'
  | 'awaiting_approval'
  | 'escalated'
  | 'resolved';

export interface OperationalException {
  exceptionId: string;
  scenarioCode: 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H';
  orderId?: string;
  productId?: string;
  category: ExceptionCategory;
  severity: RiskSeverity;
  title: string;
  description: string;
  evidence: Record<string, unknown>;
  recommendedResolution: string;
  autoActionTaken?: string;
  requiresHumanApproval: boolean;
  approvalId?: string;
  status: ExceptionStatus;
  retryCount: number;
  maxRetries: number;
  idempotencyKey: string;
  detectedAt: string;
  resolvedAt?: string;
}

export type ApprovalActionType =
  | 'issue_refund'
  | 'cancel_order'
  | 'reassign_inventory'
  | 'customer_compensation'
  | 'resolve_payment_mismatch';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'executed';

export interface ApprovalRequest {
  approvalId: string;
  orderId: string;
  exceptionId?: string;
  proposedAction: ApprovalActionType;
  actionLabel: string;
  actionParams: Record<string, unknown>;
  aiRecommendation: string;
  evidence: string[];
  riskLevel: RiskSeverity;
  requestedBy: string;
  requestedAt: string;
  status: ApprovalStatus;
  decidedBy?: string;
  decidedAt?: string;
  comments?: string;
  executionResult?: string;
}

export interface WorkflowStepDef {
  stepId: string;
  name: string;
  service: string;
}

export interface WorkflowTemplate {
  workflowId: string;
  name: string;
  trigger: string;
  description: string;
  steps: WorkflowStepDef[];
  enabled: boolean;
}

export type WorkflowRunStatus =
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'retrying'
  | 'awaiting_approval'
  | 'escalated'
  | 'recovered';

export interface WorkflowStepExecution {
  stepId: string;
  name: string;
  status: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
  startedAt?: string;
  completedAt?: string;
  message?: string;
}

export interface WorkflowExecution {
  executionId: string;
  workflowId: string;
  workflowName: string;
  trigger: string;
  orderId?: string;
  status: WorkflowRunStatus;
  retryCount: number;
  maxRetries: number;
  idempotencyKey: string;
  failureReason?: string;
  finalOutcome?: string;
  steps: WorkflowStepExecution[];
  startedAt: string;
  lastExecutedAt: string;
  completedAt?: string;
}

export interface ToolExecutionLog {
  toolExecutionId: string;
  sessionId?: string;
  toolName: string;
  source: 'mcp_client' | 'agent_loop' | 'direct_mcp';
  inputParams: Record<string, unknown>;
  status: 'succeeded' | 'failed' | 'blocked';
  resultSummary: string;
  durationMs: number;
  errorDetails?: string;
  timestamp: string;
}

export interface AgentStepTrace {
  stepNumber: number;
  phase: 'context' | 'tool_discovery' | 'tool_execution' | 'analysis' | 'approval_gate' | 'verification';
  summary: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolStatus?: 'succeeded' | 'failed' | 'blocked';
  durationMs?: number;
}

export interface AgentSessionRecord {
  sessionId: string;
  instruction: string;
  actor: string;
  model: string;
  status: 'completed' | 'awaiting_approval' | 'failed';
  steps: AgentStepTrace[];
  toolsDiscoveredCount: number;
  toolsExecutedCount: number;
  geminiCallsCount?: number;
  finalResponse: string;
  createdApprovalIds: string[];
  totalDurationMs: number;
  createdAt: string;
}

export interface ManualMcpInvestigationToolOutput {
  toolName: string;
  inputParams: Record<string, unknown>;
  durationMs: number;
  isError: boolean;
  result: unknown;
}

export interface ManualMcpInvestigationResult {
  mode: 'manual_mcp_readonly';
  aiUsed: false;
  label: string;
  instruction: string;
  targetOrderIds: string[];
  executedAt: string;
  totalDurationMs: number;
  toolsExecuted: ManualMcpInvestigationToolOutput[];
  findings: string[];
  note: string;
}

export interface AuditLogEntry {
  auditId: string;
  timestamp: string;
  actor: string;
  actorRole: UserRole | 'autonomous_agent' | 'system_engine';
  action: string;
  entityType: 'order' | 'inventory' | 'payment' | 'shipment' | 'exception' | 'approval' | 'workflow' | 'agent' | 'settings' | 'system';
  entityId: string;
  summary: string;
  idempotencyKey?: string;
  metadata?: Record<string, unknown>;
}

export interface AppNotification {
  notificationId: string;
  severity: RiskSeverity;
  title: string;
  message: string;
  relatedOrderId?: string;
  read: boolean;
  createdAt: string;
}

export interface OperationalSettings {
  settingsId: string;
  stuckOrderThresholdHours: number;
  manualProcessingBaselineMinutes: number;
  maxWorkflowRetries: number;
  autoResolveSafeExceptions: boolean;
  requireApprovalAboveAmount: number;
  updatedAt: string;
  updatedBy: string;
}

export interface DashboardSummary {
  metrics: {
    totalOrders: number;
    awaitingFulfilment: number;
    deliveredOrders: number;
    pendingPayments: number;
    inventoryShortages: number;
    activeExceptions: number;
    autoResolvedCases: number;
    pendingApprovals: number;
    failedWorkflows: number;
    automationSuccessRate: number;
    duplicateOperationsPrevented: number;
  };
  charts: {
    orderVolume: Array<{ date: string; orders: number; autoResolved: number }>;
    statusDistribution: Array<{ status: string; count: number }>;
    exceptionCategories: Array<{ category: string; count: number }>;
  };
  recentActivities: AuditLogEntry[];
  highPriorityAlerts: OperationalException[];
  storageMode: 'mongodb_atlas' | 'local_persistent_store';
}

export interface AnalyticsReport {
  measured: {
    totalOrdersProcessed: number;
    automatedResolutions: number;
    humanEscalations: number;
    workflowSuccessRate: number;
    failedWorkflowRate: number;
    avgExceptionResolutionMinutes: number;
    avgWorkflowDurationSeconds: number;
    duplicateOperationsPrevented: number;
  };
  estimated: {
    manualBaselineMinutesPerOrder: number;
    estimatedManualHoursSaved: number;
    methodologyNote: string;
  };
  breakdownByCategory: Array<{ category: string; count: number; autoResolved: number }>;
  breakdownByStatus: Array<{ status: string; count: number }>;
  dailyTrend: Array<{ date: string; processed: number; exceptions: number; automated: number }>;
}

export interface EvaluationCaseResult {
  caseId: string;
  name: string;
  category: string;
  scenarioTag?: string;
  inputSummary?: string;
  expectedOutcome: string;
  actualOutcome: string;
  passed: boolean;
  durationMs: number;
  details: string;
}

export interface EvaluationCategoryStat {
  category: string;
  total: number;
  passed: number;
  failed: number;
  passRate: number;
}

export interface EvaluationRunSummary {
  runId: string;
  executedAt: string;
  totalCases: number;
  passedCases: number;
  failedCases: number;
  passRate: number;
  failureRate: number;
  avgResponseTimeMs: number;
  categoryStats: EvaluationCategoryStat[];
  toolStats: {
    successfulToolCalls: number;
    failedToolCalls: number;
    blockedUnsafeActions: number;
    workflowCompletionRate: number;
    falsePositiveDetections: number;
  };
  results: EvaluationCaseResult[];
}
