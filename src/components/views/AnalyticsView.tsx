import { useEffect, useState } from 'react';
import { BarChart3, CheckCircle2, FlaskConical, Play, XCircle } from 'lucide-react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import type { AnalyticsReport, EvaluationRunSummary } from '../../../shared/types';
import { api } from '../../services/api';
import { StatusTag } from '../ui/StatusTag';

export function AnalyticsView() {
  const [report, setReport] = useState<AnalyticsReport | null>(null);
  const [statusFilter, setStatusFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [baselineMinutes, setBaselineMinutes] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);

  const [evalRun, setEvalRun] = useState<EvaluationRunSummary | null>(null);
  const [runningEval, setRunningEval] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const data = await api.getAnalytics({
        status: statusFilter,
        category: categoryFilter,
        baselineMinutes: baselineMinutes ?? undefined,
      });
      setReport(data);
      if (baselineMinutes === null) {
        setBaselineMinutes(data.estimated.manualBaselineMinutesPerOrder);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [statusFilter, categoryFilter, baselineMinutes]);

  const handleRunEvaluation = async () => {
    setRunningEval(true);
    try {
      const res = await api.runEvaluation();
      setEvalRun(res);
    } finally {
      setRunningEval(false);
    }
  };

  useEffect(() => {
    handleRunEvaluation();
  }, []);

  return (
    <div className="space-y-6">
      {/* Filter & Baseline Controls */}
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <BarChart3 className="w-5 h-5 text-blue-600 mt-0.5 shrink-0" />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Operational Analytics & Evaluation</h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Measured system counts separated from estimated manual time savings based on a configurable processing baseline.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-2.5 py-1.5 border border-slate-200 rounded-md bg-white"
          >
            <option value="all">All Order Statuses</option>
            <option value="delivered">Delivered</option>
            <option value="shipped">Shipped</option>
            <option value="processing">Processing</option>
            <option value="pending">Pending</option>
            <option value="exception">Exception</option>
          </select>

          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            className="px-2.5 py-1.5 border border-slate-200 rounded-md bg-white"
          >
            <option value="all">All Exception Categories</option>
            <option value="payment_order_mismatch">Payment-Order Mismatch</option>
            <option value="insufficient_inventory">Insufficient Inventory</option>
            <option value="duplicate_order">Duplicate Order</option>
            <option value="payment_failure">Payment Failure</option>
            <option value="delayed_shipment">Delayed Shipment</option>
            <option value="failed_delivery">Failed Delivery</option>
            <option value="low_stock_threshold">Low Stock Threshold</option>
            <option value="stuck_order">Stuck Order</option>
          </select>

          <div className="flex items-center gap-2 border border-slate-200 rounded-md px-2.5 py-1 bg-slate-50">
            <span className="text-slate-600 whitespace-nowrap">Manual Baseline:</span>
            <input
              type="number"
              min={1}
              max={120}
              value={baselineMinutes ?? report?.estimated.manualBaselineMinutesPerOrder ?? ''}
              onChange={(e) => {
                const val = Number(e.target.value);
                if (val >= 1) setBaselineMinutes(val);
              }}
              className="w-14 px-1.5 py-0.5 border border-slate-300 rounded text-xs font-mono bg-white tabular-nums"
            />
            <span className="text-slate-500">min/order</span>
          </div>
        </div>
      </div>

      {loading && !report ? (
        <div className="bg-white border border-slate-200 rounded-md p-8 text-center text-xs text-slate-500">
          Computing analytics from database records...
        </div>
      ) : (
        report && (
          <>
            {/* Measured vs Estimated Sections */}
            <div className="grid grid-cols-1 xl:grid-cols-3 gap-5">
              <div className="xl:col-span-2 bg-white border border-slate-200 rounded-md p-5">
                <div className="text-xs font-semibold text-slate-900 mb-3">
                  Measured Operational Metrics (Observed Database Records)
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
                  <div>
                    <div className="text-xs text-slate-500">Orders Processed</div>
                    <div className="text-2xl font-display font-semibold tabular-nums text-slate-900 mt-1">
                      {report.measured.totalOrdersProcessed}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Auto-Resolutions</div>
                    <div className="text-2xl font-display font-semibold tabular-nums text-emerald-700 mt-1">
                      {report.measured.automatedResolutions}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Human Escalations</div>
                    <div className="text-2xl font-display font-semibold tabular-nums text-amber-600 mt-1">
                      {report.measured.humanEscalations}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Duplicates Blocked</div>
                    <div className="text-2xl font-display font-semibold tabular-nums text-blue-700 mt-1">
                      {report.measured.duplicateOperationsPrevented}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Workflow Success</div>
                    <div className="text-xl font-display font-semibold tabular-nums text-slate-900 mt-1">
                      {report.measured.workflowSuccessRate}%
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Workflow Failed</div>
                    <div className="text-xl font-display font-semibold tabular-nums text-red-600 mt-1">
                      {report.measured.failedWorkflowRate}%
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Avg Exception Resolution</div>
                    <div className="text-xl font-display font-semibold tabular-nums text-slate-900 mt-1">
                      {report.measured.avgExceptionResolutionMinutes}m
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-500">Avg Workflow Duration</div>
                    <div className="text-xl font-display font-semibold tabular-nums text-slate-900 mt-1">
                      {report.measured.avgWorkflowDurationSeconds}s
                    </div>
                  </div>
                </div>
              </div>

              <div className="bg-[#0B192C] text-white border border-slate-800 rounded-md p-5 flex flex-col justify-between">
                <div>
                  <div className="text-xs font-semibold text-blue-300">
                    Estimated Manual Time Savings (Modelled)
                  </div>
                  <div className="mt-3 font-display text-4xl font-semibold tabular-nums">
                    {report.estimated.estimatedManualHoursSaved} hrs
                  </div>
                  <div className="text-xs text-slate-300 mt-2">
                    Baseline: {report.estimated.manualBaselineMinutesPerOrder} min / manual case
                  </div>
                </div>
                <p className="text-xs text-slate-400 mt-4 pt-3 border-t border-white/10">
                  {report.estimated.methodologyNote}
                </p>
              </div>
            </div>

            {/* Charts */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="bg-white border border-slate-200 rounded-md p-5">
                <h3 className="text-sm font-semibold text-slate-900 mb-1">Daily Processing & Automation Trend</h3>
                <p className="text-xs text-slate-500 mb-4">Orders vs detected exceptions and automated fixes</p>
                <div className="h-60">
                  <ResponsiveContainer width="100%" height="100%">
                    <LineChart data={report.dailyTrend}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                      <XAxis dataKey="date" tick={{ fontSize: 11, fill: '#64748B' }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#64748B' }} />
                      <Tooltip />
                      <Line type="monotone" dataKey="processed" name="Processed" stroke="#1D4ED8" strokeWidth={2} />
                      <Line type="monotone" dataKey="exceptions" name="Exceptions" stroke="#D97706" strokeWidth={2} />
                      <Line type="monotone" dataKey="automated" name="Auto-Resolved" stroke="#16A34A" strokeWidth={2} />
                    </LineChart>
                  </ResponsiveContainer>
                </div>
              </div>

              <div className="bg-white border border-slate-200 rounded-md p-5">
                <h3 className="text-sm font-semibold text-slate-900 mb-1">Exceptions & Auto-Resolution by Category</h3>
                <p className="text-xs text-slate-500 mb-4">Detected count vs safe autonomous resolutions</p>
                <div className="h-60">
                  <ResponsiveContainer width="100%" height="100%">
                    <BarChart data={report.breakdownByCategory}>
                      <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" />
                      <XAxis dataKey="category" tick={{ fontSize: 10, fill: '#64748B' }} />
                      <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: '#64748B' }} />
                      <Tooltip />
                      <Bar dataKey="count" name="Total Detected" fill="#0F172A" radius={[4, 4, 0, 0]} />
                      <Bar dataKey="autoResolved" name="Auto-Resolved" fill="#16A34A" radius={[4, 4, 0, 0]} />
                    </BarChart>
                  </ResponsiveContainer>
                </div>
              </div>
            </div>
          </>
        )
      )}

      {/* Synthetic Evaluation Dataset & Automated Test Suite */}
      <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5">
            <FlaskConical className="w-4 h-4 text-blue-600 mt-0.5 shrink-0" />
            <div>
              <h3 className="text-sm font-semibold text-slate-900">
                Synthetic Evaluation Dataset & Verification Suite
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Executes 14 deterministic tests against expected outcomes across all 6 demo scenarios, idempotency, retry recovery, approvals, MCP tools, and LLM safety guardrails.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleRunEvaluation}
            disabled={runningEval}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{runningEval ? 'Running Suite...' : 'Re-Run Evaluation Suite'}</span>
          </button>
        </div>

        {evalRun ? (
          <div className="p-5 space-y-5">
            <div className="grid grid-cols-2 sm:grid-cols-6 gap-4 pb-4 border-b border-slate-200 text-xs">
              <div>
                <div className="text-slate-500">Actual Success Rate</div>
                <div
                  className={`text-xl font-display font-semibold tabular-nums mt-0.5 ${
                    evalRun.passRate === 100
                      ? 'text-emerald-700'
                      : evalRun.passRate >= 75
                      ? 'text-amber-600'
                      : 'text-red-600'
                  }`}
                >
                  {evalRun.passRate}% ({evalRun.passedCases}/{evalRun.totalCases})
                </div>
              </div>
              <div>
                <div className="text-slate-500">Failures</div>
                <div
                  className={`text-xl font-display font-semibold tabular-nums mt-0.5 ${
                    evalRun.failedCases > 0 ? 'text-red-600' : 'text-slate-900'
                  }`}
                >
                  {evalRun.failedCases} ({evalRun.failureRate}%)
                </div>
              </div>
              <div>
                <div className="text-slate-500">Avg Test Latency</div>
                <div className="text-xl font-display font-semibold tabular-nums text-slate-900 mt-0.5">
                  {evalRun.avgResponseTimeMs} ms
                </div>
              </div>
              <div>
                <div className="text-slate-500">MCP Calls (OK / Blocked / Fail)</div>
                <div className="text-xl font-display font-semibold tabular-nums text-slate-900 mt-0.5">
                  {evalRun.toolStats.successfulToolCalls} / {evalRun.toolStats.blockedUnsafeActions} / {evalRun.toolStats.failedToolCalls}
                </div>
              </div>
              <div>
                <div className="text-slate-500">Workflow Completion</div>
                <div className="text-xl font-display font-semibold tabular-nums text-slate-900 mt-0.5">
                  {evalRun.toolStats.workflowCompletionRate}%
                </div>
              </div>
              <div>
                <div className="text-slate-500">False Positives</div>
                <div className="text-xl font-display font-semibold tabular-nums text-slate-900 mt-0.5">
                  {evalRun.toolStats.falsePositiveDetections}
                </div>
              </div>
            </div>

            {/* Category Pass-Rate Summary */}
            {evalRun.categoryStats && evalRun.categoryStats.length > 0 && (
              <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-6 gap-2.5">
                {evalRun.categoryStats.map((cat) => (
                  <div key={cat.category} className="border border-slate-200 rounded p-2.5 bg-slate-50/70 text-xs">
                    <div className="text-slate-600 font-medium truncate" title={cat.category}>
                      {cat.category}
                    </div>
                    <div className="flex items-center justify-between mt-1 font-mono tabular-nums">
                      <span className={cat.failed > 0 ? 'text-red-600 font-semibold' : 'text-emerald-700 font-semibold'}>
                        {cat.passRate}%
                      </span>
                      <span className="text-[11px] text-slate-500">
                        {cat.passed}/{cat.total}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Explicit Failures Summary */}
            {evalRun.failedCases > 0 && (
              <div className="p-3.5 rounded-md border border-red-200 bg-red-50 space-y-1.5 text-xs">
                <div className="font-semibold text-red-900 flex items-center gap-1.5">
                  <XCircle className="w-4 h-4 shrink-0" />
                  <span>Detected Test Failures ({evalRun.failedCases})</span>
                </div>
                {evalRun.results
                  .filter((r) => !r.passed)
                  .map((f) => (
                    <div key={f.caseId} className="text-red-800">
                      <span className="font-mono font-semibold">{f.caseId}</span> ({f.name}): Expected "{f.expectedOutcome}" — Observed "{f.actualOutcome}" ({f.details})
                    </div>
                  ))}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-[11px] font-semibold text-slate-500 uppercase">
                    <th className="py-2 pr-4">Case & Scenario</th>
                    <th className="py-2 pr-4">Synthetic Input</th>
                    <th className="py-2 pr-4">Expected Outcome</th>
                    <th className="py-2 pr-4">Actual Result</th>
                    <th className="py-2 pr-4 text-right">Time</th>
                    <th className="py-2 text-right">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {evalRun.results.map((r) => (
                    <tr key={r.caseId}>
                      <td className="py-2.5 pr-4">
                        <div className="font-medium text-slate-900">{r.name}</div>
                        <div className="font-mono text-[11px] text-slate-400">
                          {r.caseId} · {r.scenarioTag || r.category}
                        </div>
                      </td>
                      <td className="py-2.5 pr-4 text-slate-600">{r.inputSummary || r.category}</td>
                      <td className="py-2.5 pr-4 text-slate-600">{r.expectedOutcome}</td>
                      <td className="py-2.5 pr-4 text-slate-800">
                        <div>{r.actualOutcome}</div>
                        <div className="text-[11px] text-slate-500">{r.details}</div>
                      </td>
                      <td className="py-2.5 pr-4 text-right font-mono tabular-nums text-slate-500">
                        {r.durationMs}ms
                      </td>
                      <td className="py-2.5 text-right">
                        {r.passed ? (
                          <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                            <CheckCircle2 className="w-3.5 h-3.5" /> Pass
                          </span>
                        ) : (
                          <StatusTag status="failed" label="Fail" />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ) : (
          <div className="p-6 text-xs text-slate-500">
            Running synthetic evaluation suite against OrderPilot services and hosted MCP server...
          </div>
        )}
      </div>
    </div>
  );
}
