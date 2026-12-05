import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Bot,
  CheckCircle2,
  Play,
  RefreshCw,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { DashboardSummary } from '../../../shared/types';
import { api } from '../../services/api';
import type { NavViewId } from '../layout/Sidebar';
import { formatTimestamp, StatusTag } from '../ui/StatusTag';

interface OverviewViewProps {
  onNavigate: (view: NavViewId, orderId?: string) => void;
  onRunAgentPrompt: (prompt: string) => void;
  onRefreshCounts: () => void;
}

export function OverviewView({ onNavigate, onRunAgentPrompt, onRefreshCounts }: OverviewViewProps) {
  const [data, setData] = useState<DashboardSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const summary = await api.getDashboard();
      setData(summary);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load dashboard summary');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleRunScan = async () => {
    setScanning(true);
    try {
      await api.scanExceptions();
      await load();
      onRefreshCounts();
    } finally {
      setScanning(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="space-y-6">
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-4">
          {Array.from({ length: 10 }).map((_, idx) => (
            <div key={idx} className="h-24 bg-white border border-slate-200 rounded-md animate-pulse" />
          ))}
        </div>
        <div className="h-72 bg-white border border-slate-200 rounded-md animate-pulse" />
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="bg-white border border-red-200 rounded-md p-6 text-sm text-red-700">
        {error || 'Unable to load dashboard.'}
      </div>
    );
  }

  const m = data.metrics;
  const kpiCards: Array<{
    label: string;
    value: string | number;
    subtext: string;
    targetView: NavViewId;
    accent?: 'warning' | 'danger' | 'success';
  }> = [
    { label: 'Total Orders', value: m.totalOrders, subtext: 'Synthetic operational dataset', targetView: 'orders' },
    { label: 'Awaiting Fulfilment', value: m.awaitingFulfilment, subtext: 'Pending through packed', targetView: 'fulfilment' },
    { label: 'Delivered Orders', value: m.deliveredOrders, subtext: 'Completed end-to-end', targetView: 'orders', accent: 'success' },
    { label: 'Pending Payments', value: m.pendingPayments, subtext: 'Demo clearing & sync', targetView: 'payments', accent: m.pendingPayments > 0 ? 'warning' : undefined },
    { label: 'Inventory Shortages', value: m.inventoryShortages, subtext: 'Hub SKUs below threshold', targetView: 'inventory', accent: m.inventoryShortages > 0 ? 'warning' : undefined },
    { label: 'Active Exceptions', value: m.activeExceptions, subtext: 'Open or awaiting action', targetView: 'exceptions', accent: m.activeExceptions > 0 ? 'danger' : undefined },
    { label: 'Auto-Resolved Cases', value: m.autoResolvedCases, subtext: 'Safe autonomous fixes', targetView: 'exceptions', accent: 'success' },
    { label: 'Pending Approvals', value: m.pendingApprovals, subtext: 'Human sign-off queue', targetView: 'approvals', accent: m.pendingApprovals > 0 ? 'warning' : undefined },
    { label: 'Failed Workflows', value: m.failedWorkflows, subtext: 'Failed or escalated runs', targetView: 'workflows', accent: m.failedWorkflows > 0 ? 'danger' : undefined },
    { label: 'Automation Success Rate', value: `${m.automationSuccessRate}%`, subtext: `${m.duplicateOperationsPrevented} duplicates blocked`, targetView: 'analytics', accent: 'success' },
  ];

  const scenarioPrompts = [
    {
      label: 'Scenario 1: Payment Verified, Order Pending (ORD1025)',
      prompt: 'Investigate order ORD1025. Verify its payment transaction and resolve any safe pending mismatch.',
    },
    {
      label: 'Scenario 2: Warehouse Stockout Failover (ORD1026)',
      prompt: 'Investigate order ORD1026 which has insufficient inventory in WH-EAST, check alternative warehouses, and queue a human approval if reassignment is needed.',
    },
    {
      label: 'Scenario 3: Delayed Shipment SLA Notice (ORD1027)',
      prompt: 'Check delivery status for order ORD1027, inspect the delayed shipment exception, and dispatch a proactive customer delay notice if safe.',
    },
    {
      label: 'Scenario 4: Duplicate Order Guard (ORD1028)',
      prompt: 'Investigate duplicate order ORD1028 against ORD1024, verify no stock is allocated, and ensure cancellation approval is queued.',
    },
    {
      label: 'Scenario 5: Overcharge Refund Approval (ORD1022)',
      prompt: 'Investigate the payment mismatch on order ORD1022 and ensure a human approval request is queued for any excess refund.',
    },
    {
      label: 'Scenario 6: Failed Delivery & Escalation (ORD1019)',
      prompt: 'Investigate failed delivery order ORD1019, check exception EXC-5006, and recommend a policy-compliant recovery action.',
    },
  ];

  return (
    <div className="space-y-6">
      {/* Command Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white border border-slate-200 rounded-md p-5">
        <div>
          <h2 className="font-display text-lg font-semibold text-slate-900">
            Autonomous Order Operations Command Center
          </h2>
          <p className="text-sm text-slate-600 mt-0.5">
            Live database metrics across order intake, demo payment verification, multi-warehouse inventory, and exception workflows.
          </p>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={handleRunScan}
            disabled={scanning}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
            <span>{scanning ? 'Scanning Lifecycle...' : 'Run Exception Scan'}</span>
          </button>
          <button
            type="button"
            onClick={() => onNavigate('ai_operations')}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 whitespace-nowrap"
          >
            <Bot className="w-3.5 h-3.5" />
            <span>Open AI Operations</span>
          </button>
        </div>
      </div>

      {/* 10 Real Operational KPIs */}
      <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-5 gap-4">
        {kpiCards.map((card) => (
          <button
            key={card.label}
            type="button"
            onClick={() => onNavigate(card.targetView)}
            className="text-left bg-white border border-slate-200 hover:border-slate-300 rounded-md p-4 transition-colors"
          >
            <div className="text-xs font-medium text-slate-500 truncate">{card.label}</div>
            <div
              className={`mt-1.5 font-display text-2xl font-semibold tabular-nums ${
                card.accent === 'danger'
                  ? 'text-red-600'
                  : card.accent === 'warning'
                  ? 'text-amber-600'
                  : card.accent === 'success'
                  ? 'text-emerald-700'
                  : 'text-slate-900'
              }`}
            >
              {card.value}
            </div>
            <div className="mt-1 text-xs text-slate-500 truncate">{card.subtext}</div>
          </button>
        ))}
      </div>

      {/* Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
        <div className="bg-white border border-slate-200 rounded-md p-5">
          <div className="flex items-center justify-between mb-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Order Volume & Auto-Resolutions</h3>
              <p className="text-xs text-slate-500">Grouped by order creation date</p>
            </div>
          </div>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={data.charts.orderVolume}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#64748B' }} />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#64748B' }} />
                <Tooltip />
                <Area type="monotone" dataKey="orders" name="Orders" stroke="#1D4ED8" fill="#DBEAFE" strokeWidth={2} />
                <Area type="monotone" dataKey="autoResolved" name="Auto-Resolved" stroke="#16A34A" fill="#DCFCE7" strokeWidth={2} />
              </AreaChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-md p-5">
          <div className="mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Order Status Distribution</h3>
            <p className="text-xs text-slate-500">Live pipeline stage counts</p>
          </div>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.charts.statusDistribution}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                <XAxis dataKey="status" tick={{ fontSize: 11, fill: '#64748B' }} />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#64748B' }} />
                <Tooltip />
                <Bar dataKey="count" name="Orders" fill="#0F172A" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-md p-5">
          <div className="mb-4">
            <h3 className="text-sm font-semibold text-slate-900">Exception Categories</h3>
            <p className="text-xs text-slate-500">Active & resolved lifecycle anomalies</p>
          </div>
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data.charts.exceptionCategories} layout="vertical" margin={{ left: 10 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                <XAxis type="number" allowDecimals={false} tick={{ fontSize: 11, fill: '#64748B' }} />
                <YAxis dataKey="category" type="category" width={118} tick={{ fontSize: 10, fill: '#475569' }} />
                <Tooltip />
                <Bar dataKey="count" name="Exceptions" fill="#D97706" radius={[0, 4, 4, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </div>
      </div>

      {/* High-Priority Alerts & Recent Operational Activity + Quick Scenarios */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
        <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-600" />
              <h3 className="text-sm font-semibold text-slate-900">High-Priority Operational Alerts</h3>
            </div>
            <button
              type="button"
              onClick={() => onNavigate('exceptions')}
              className="text-xs font-medium text-blue-600 hover:text-blue-800 inline-flex items-center gap-1"
            >
              <span>View all</span>
              <ArrowRight className="w-3.5 h-3.5" />
            </button>
          </div>
          <div className="divide-y divide-slate-100">
            {data.highPriorityAlerts.length === 0 ? (
              <div className="p-6 text-xs text-slate-500 flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                <span>No high-priority active alerts.</span>
              </div>
            ) : (
              data.highPriorityAlerts.map((alert) => (
                <div key={alert.exceptionId} className="p-4 flex items-start justify-between gap-4 hover:bg-slate-50">
                  <div className="min-w-0">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="font-mono text-xs font-semibold text-slate-900">{alert.exceptionId}</span>
                      {alert.orderId && (
                        <>
                          <span className="text-slate-300">·</span>
                          <button
                            type="button"
                            onClick={() => onNavigate('orders', alert.orderId)}
                            className="font-mono text-xs font-medium text-blue-600 hover:underline"
                          >
                            {alert.orderId}
                          </button>
                        </>
                      )}
                      <span className="text-slate-300">·</span>
                      <span className="text-xs text-slate-500">Scenario {alert.scenarioCode}</span>
                    </div>
                    <div className="text-sm font-medium text-slate-900 mt-1">{alert.title}</div>
                    <p className="text-xs text-slate-600 mt-0.5 line-clamp-2">{alert.description}</p>
                  </div>
                  <div className="shrink-0 flex flex-col items-end gap-2">
                    <StatusTag status={alert.severity} />
                    <button
                      type="button"
                      onClick={() =>
                        onRunAgentPrompt(
                          `Investigate exception ${alert.exceptionId}${alert.orderId ? ` for order ${alert.orderId}` : ''}: ${alert.title}`
                        )
                      }
                      className="text-xs font-medium text-blue-600 hover:text-blue-800 whitespace-nowrap"
                    >
                      Investigate with AI
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="space-y-5">
          {/* Quick End-to-End Demo Scenarios */}
          <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Guided Autonomous Operations Scenarios</h3>
              <span className="text-xs text-slate-500">Live Gemini + MCP</span>
            </div>
            <div className="divide-y divide-slate-100">
              {scenarioPrompts.map((sc) => (
                <div key={sc.label} className="px-5 py-3 flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900">{sc.label}</div>
                    <div className="text-xs text-slate-500 truncate">{sc.prompt}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onRunAgentPrompt(sc.prompt)}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100 shrink-0 whitespace-nowrap"
                  >
                    <Play className="w-3 h-3" />
                    <span>Run Agent</span>
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Recent Operational Activities */}
          <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-slate-900">Recent Operational Activity</h3>
              <button
                type="button"
                onClick={() => onNavigate('audit_logs')}
                className="text-xs font-medium text-blue-600 hover:text-blue-800 inline-flex items-center gap-1"
              >
                <span>Audit trail</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="divide-y divide-slate-100 max-h-64 overflow-y-auto">
              {data.recentActivities.slice(0, 6).map((act) => (
                <div key={act.auditId} className="px-5 py-2.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium text-slate-900">{act.actor}</span>
                    <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                      {formatTimestamp(act.timestamp)}
                    </span>
                  </div>
                  <div className="text-slate-600 mt-0.5">{act.summary}</div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
