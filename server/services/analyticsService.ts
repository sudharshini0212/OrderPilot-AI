import type {
  AnalyticsReport,
  ApprovalRequest,
  AuditLogEntry,
  DashboardSummary,
  InventoryRecord,
  OperationalException,
  Order,
  PaymentTransaction,
  WorkflowExecution,
} from '../../shared/types.ts';
import { getCollection, getStorageStatus } from '../db/connection.ts';
import { getOperationalSettings } from './auditService.ts';

export async function getDashboardSummary(): Promise<DashboardSummary> {
  const [orders, payments, inventory, exceptions, approvals, workflows, auditLogs] = await Promise.all([
    getCollection<Order>('orders').find({}, { createdAt: -1 }),
    getCollection<PaymentTransaction>('payments').find({}),
    getCollection<InventoryRecord>('inventory').find({}),
    getCollection<OperationalException>('exceptions').find({}, { detectedAt: -1 }),
    getCollection<ApprovalRequest>('approvals').find({}),
    getCollection<WorkflowExecution>('workflowExecutions').find({}),
    getCollection<AuditLogEntry>('auditLogs').find({}, { timestamp: -1 }, 12),
  ]);

  const totalOrders = orders.length;
  const awaitingFulfilment = orders.filter((o) =>
    ['pending', 'validated', 'processing', 'packed'].includes(o.orderStatus)
  ).length;
  const deliveredOrders = orders.filter((o) => o.orderStatus === 'delivered').length;
  const pendingPayments = orders.filter((o) => o.paymentStatus === 'pending').length;

  const shortageSkus = new Set(
    inventory.filter((i) => i.availableQuantity < i.reorderThreshold).map((i) => `${i.productId}-${i.warehouseId}`)
  );
  const inventoryShortages = shortageSkus.size;

  const activeExceptions = exceptions.filter((e) =>
    ['open', 'investigating', 'awaiting_approval', 'escalated'].includes(e.status)
  ).length;
  const autoResolvedCases = exceptions.filter((e) => e.status === 'auto_resolved').length;
  const pendingApprovals = approvals.filter((a) => a.status === 'pending').length;
  const failedWorkflows = workflows.filter((w) => w.status === 'failed' || w.status === 'escalated').length;

  const succeededWorkflows = workflows.filter((w) => w.status === 'succeeded' || w.status === 'recovered').length;
  const automationSuccessRate =
    workflows.length > 0 ? Math.round((succeededWorkflows / workflows.length) * 100) : 100;

  const duplicateOperationsPrevented =
    orders.filter((o) => Boolean(o.duplicateOfOrderId)).length +
    payments.filter((p) => Boolean(p.duplicateOfPaymentId)).length;

  // Build deterministic date buckets from actual order timestamps
  const dayBuckets = new Map<string, { orders: number; autoResolved: number }>();
  for (const ord of orders) {
    const day = ord.createdAt.slice(0, 10);
    const curr = dayBuckets.get(day) || { orders: 0, autoResolved: 0 };
    curr.orders += 1;
    dayBuckets.set(day, curr);
  }
  for (const exc of exceptions) {
    if (exc.status === 'auto_resolved') {
      const day = exc.detectedAt.slice(0, 10);
      const curr = dayBuckets.get(day) || { orders: 0, autoResolved: 0 };
      curr.autoResolved += 1;
      dayBuckets.set(day, curr);
    }
  }
  const orderVolume = Array.from(dayBuckets.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, val]) => ({ date: date.slice(5), orders: val.orders, autoResolved: val.autoResolved }));

  const statusCounts = new Map<string, number>();
  for (const ord of orders) {
    statusCounts.set(ord.orderStatus, (statusCounts.get(ord.orderStatus) || 0) + 1);
  }
  const statusDistribution = Array.from(statusCounts.entries()).map(([status, count]) => ({
    status,
    count,
  }));

  const excCounts = new Map<string, number>();
  for (const exc of exceptions) {
    const label = exc.category.replace(/_/g, ' ');
    excCounts.set(label, (excCounts.get(label) || 0) + 1);
  }
  const exceptionCategories = Array.from(excCounts.entries()).map(([category, count]) => ({
    category,
    count,
  }));

  const highPriorityAlerts = exceptions
    .filter((e) => (e.severity === 'critical' || e.severity === 'high') && e.status !== 'auto_resolved' && e.status !== 'resolved')
    .slice(0, 5);

  return {
    metrics: {
      totalOrders,
      awaitingFulfilment,
      deliveredOrders,
      pendingPayments,
      inventoryShortages,
      activeExceptions,
      autoResolvedCases,
      pendingApprovals,
      failedWorkflows,
      automationSuccessRate,
      duplicateOperationsPrevented,
    },
    charts: {
      orderVolume,
      statusDistribution,
      exceptionCategories,
    },
    recentActivities: auditLogs,
    highPriorityAlerts,
    storageMode: getStorageStatus().mode,
  };
}

export async function getAnalyticsReport(filters?: {
  status?: string;
  category?: string;
  baselineMinutes?: number;
}): Promise<AnalyticsReport> {
  const [orders, exceptions, approvals, workflows, payments, settings] = await Promise.all([
    getCollection<Order>('orders').find({}),
    getCollection<OperationalException>('exceptions').find({}),
    getCollection<ApprovalRequest>('approvals').find({}),
    getCollection<WorkflowExecution>('workflowExecutions').find({}),
    getCollection<PaymentTransaction>('payments').find({}),
    getOperationalSettings(),
  ]);

  const filteredOrders =
    filters?.status && filters.status !== 'all'
      ? orders.filter((o) => o.orderStatus === filters.status)
      : orders;

  const filteredExceptions =
    filters?.category && filters.category !== 'all'
      ? exceptions.filter((e) => e.category === filters.category)
      : exceptions;

  const automatedResolutions = filteredExceptions.filter((e) => e.status === 'auto_resolved').length;
  const humanEscalations = approvals.length + filteredExceptions.filter((e) => e.status === 'escalated').length;

  const wfSuccessCount = workflows.filter((w) => w.status === 'succeeded' || w.status === 'recovered').length;
  const wfFailedCount = workflows.filter((w) => w.status === 'failed' || w.status === 'escalated').length;
  const workflowSuccessRate = workflows.length > 0 ? Math.round((wfSuccessCount / workflows.length) * 100) : 100;
  const failedWorkflowRate = workflows.length > 0 ? Math.round((wfFailedCount / workflows.length) * 100) : 0;

  const resolvedWithTimes = filteredExceptions.filter((e) => e.resolvedAt);
  const avgExceptionResolutionMinutes =
    resolvedWithTimes.length > 0
      ? Number(
          (
            resolvedWithTimes.reduce(
              (s, e) => s + Math.max(0.5, (new Date(e.resolvedAt!).getTime() - new Date(e.detectedAt).getTime()) / 60000),
              0
            ) / resolvedWithTimes.length
          ).toFixed(1)
        )
      : 0;

  const completedWfs = workflows.filter((w) => w.completedAt);
  const avgWorkflowDurationSeconds =
    completedWfs.length > 0
      ? Number(
          (
            completedWfs.reduce(
              (s, w) => s + Math.max(1, (new Date(w.completedAt!).getTime() - new Date(w.startedAt).getTime()) / 1000),
              0
            ) / completedWfs.length
          ).toFixed(1)
        )
      : 0;

  const duplicateOperationsPrevented =
    orders.filter((o) => Boolean(o.duplicateOfOrderId)).length +
    payments.filter((p) => Boolean(p.duplicateOfPaymentId)).length;

  const baselineMins = filters?.baselineMinutes ?? settings.manualProcessingBaselineMinutes;
  const automatedUnits = filteredOrders.filter((o) => o.orderStatus === 'delivered' || o.orderStatus === 'shipped').length + automatedResolutions;
  const estimatedManualHoursSaved = Number(((automatedUnits * baselineMins) / 60).toFixed(1));

  const catMap = new Map<string, { count: number; autoResolved: number }>();
  for (const e of filteredExceptions) {
    const label = e.category.replace(/_/g, ' ');
    const cur = catMap.get(label) || { count: 0, autoResolved: 0 };
    cur.count += 1;
    if (e.status === 'auto_resolved') cur.autoResolved += 1;
    catMap.set(label, cur);
  }
  const breakdownByCategory = Array.from(catMap.entries()).map(([category, v]) => ({
    category,
    count: v.count,
    autoResolved: v.autoResolved,
  }));

  const stMap = new Map<string, number>();
  for (const o of filteredOrders) {
    stMap.set(o.orderStatus, (stMap.get(o.orderStatus) || 0) + 1);
  }
  const breakdownByStatus = Array.from(stMap.entries()).map(([status, count]) => ({ status, count }));

  const dayMap = new Map<string, { processed: number; exceptions: number; automated: number }>();
  for (const o of filteredOrders) {
    const d = o.createdAt.slice(5, 10);
    const cur = dayMap.get(d) || { processed: 0, exceptions: 0, automated: 0 };
    cur.processed += 1;
    dayMap.set(d, cur);
  }
  for (const e of filteredExceptions) {
    const d = e.detectedAt.slice(5, 10);
    const cur = dayMap.get(d) || { processed: 0, exceptions: 0, automated: 0 };
    cur.exceptions += 1;
    if (e.status === 'auto_resolved') cur.automated += 1;
    dayMap.set(d, cur);
  }
  const dailyTrend = Array.from(dayMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, v]) => ({ date, ...v }));

  return {
    measured: {
      totalOrdersProcessed: filteredOrders.length,
      automatedResolutions,
      humanEscalations,
      workflowSuccessRate,
      failedWorkflowRate,
      avgExceptionResolutionMinutes,
      avgWorkflowDurationSeconds,
      duplicateOperationsPrevented,
    },
    estimated: {
      manualBaselineMinutesPerOrder: baselineMins,
      estimatedManualHoursSaved,
      methodologyNote: `Calculated by multiplying ${automatedUnits} autonomously processed orders & resolutions by the configurable ${baselineMins}-minute manual operations baseline.`,
    },
    breakdownByCategory,
    breakdownByStatus,
    dailyTrend,
  };
}
