import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, GitBranch, Play, RotateCcw } from 'lucide-react';
import type { Order, WorkflowExecution, WorkflowTemplate } from '../../../shared/types';
import { api } from '../../services/api';
import { formatTimestamp, StatusTag } from '../ui/StatusTag';

export function WorkflowsView({ onRefreshCounts }: { onRefreshCounts: () => void }) {
  const [templates, setTemplates] = useState<WorkflowTemplate[]>([]);
  const [executions, setExecutions] = useState<WorkflowExecution[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [selectedOrderByWf, setSelectedOrderByWf] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(true);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const [wfRes, ordRes] = await Promise.all([api.getWorkflows(), api.getOrders()]);
      setTemplates(wfRes.templates);
      setExecutions(wfRes.executions);
      setOrders(ordRes.orders);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleRunTemplate = async (workflowId: string) => {
    setFeedback(null);
    try {
      const orderId = selectedOrderByWf[workflowId] || orders[0]?.orderId;
      const res = await api.runWorkflow(workflowId, orderId);
      setFeedback({
        ok: res.execution.status === 'succeeded' || res.execution.status === 'recovered',
        text: `${res.execution.workflowName} (${res.execution.executionId}): ${res.execution.finalOutcome}`,
      });
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Workflow execution failed' });
    }
  };

  const handleRetry = async (executionId: string) => {
    setFeedback(null);
    try {
      const res = await api.retryWorkflowExecution(executionId);
      setFeedback({ ok: res.success, text: res.message });
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Retry failed' });
    }
  };

  return (
    <div className="space-y-6">
      {/* Workflow Templates Grid */}
      <div>
        <div className="flex items-center gap-2 mb-3">
          <GitBranch className="w-4 h-4 text-blue-600" />
          <h2 className="text-sm font-semibold text-slate-900">Automation Workflow Templates</h2>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {templates.map((tpl) => (
            <div key={tpl.workflowId} className="bg-white border border-slate-200 rounded-md p-4 flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-mono font-semibold text-slate-900">{tpl.workflowId}</span>
                  <span className="font-mono text-[11px] text-slate-500">{tpl.trigger}</span>
                </div>
                <h3 className="text-sm font-semibold text-slate-900 mt-1">{tpl.name}</h3>
                <p className="text-xs text-slate-600 mt-1">{tpl.description}</p>
                <div className="mt-3 space-y-1">
                  {tpl.steps.map((st, idx) => (
                    <div key={st.stepId} className="text-[11px] text-slate-600 flex items-center gap-2">
                      <span className="font-mono text-slate-400">{idx + 1}.</span>
                      <span className="truncate">{st.name}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="pt-3 border-t border-slate-100 flex items-center gap-2">
                <select
                  value={selectedOrderByWf[tpl.workflowId] || orders[0]?.orderId || ''}
                  onChange={(e) =>
                    setSelectedOrderByWf((prev) => ({ ...prev, [tpl.workflowId]: e.target.value }))
                  }
                  className="flex-1 px-2 py-1.5 text-xs font-mono border border-slate-200 rounded bg-white"
                >
                  {orders.slice(0, 15).map((o) => (
                    <option key={o.orderId} value={o.orderId}>
                      {o.orderId} ({o.orderStatus})
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={() => handleRunTemplate(tpl.workflowId)}
                  className="inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700 whitespace-nowrap"
                >
                  <Play className="w-3 h-3" />
                  <span>Execute</span>
                </button>
              </div>
            </div>
          ))}
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center gap-2 ${
            feedback.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800'
          }`}
        >
          {feedback.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Execution History & Step Pipelines */}
      <div className="space-y-3">
        <h3 className="text-sm font-semibold text-slate-900">Workflow Execution History</h3>
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-md p-8 text-center text-xs text-slate-500">
            Loading workflow executions...
          </div>
        ) : (
          executions.map((ex) => (
            <div key={ex.executionId} className="bg-white border border-slate-200 rounded-md p-4 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 flex-wrap text-xs">
                    <span className="font-mono font-semibold text-slate-900">{ex.executionId}</span>
                    <span className="text-slate-300">·</span>
                    <span className="font-semibold text-slate-900">{ex.workflowName}</span>
                    <span className="text-slate-300">·</span>
                    <span className="font-mono text-slate-500">{ex.trigger}</span>
                  </div>
                  <div className="text-[11px] text-slate-500 font-mono mt-0.5">
                    Retries {ex.retryCount}/{ex.maxRetries} · Last run {formatTimestamp(ex.lastExecutedAt)}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <StatusTag status={ex.status} />
                  {(ex.status === 'failed' || ex.status === 'retrying') && (
                    <button
                      type="button"
                      onClick={() => handleRetry(ex.executionId)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
                    >
                      <RotateCcw className="w-3.5 h-3.5" />
                      <span>Retry & Recover</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Visual Pipeline Steps */}
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
                {ex.steps.map((st, idx) => (
                  <div
                    key={st.stepId}
                    className={`p-2.5 rounded border text-xs ${
                      st.status === 'failed'
                        ? 'bg-red-50/70 border-red-200'
                        : st.status === 'completed'
                        ? 'bg-emerald-50/40 border-emerald-200'
                        : 'bg-slate-50 border-slate-200'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1 font-medium text-slate-900">
                      <span className="truncate">
                        {idx + 1}. {st.name}
                      </span>
                      <span className="font-mono text-[10px] uppercase text-slate-500">{st.status}</span>
                    </div>
                    {st.message && <div className="text-[11px] text-slate-600 mt-1 truncate">{st.message}</div>}
                  </div>
                ))}
              </div>

              {(ex.failureReason || ex.finalOutcome) && (
                <div className="text-xs pt-2 border-t border-slate-100 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                  {ex.failureReason ? (
                    <span className="text-red-700 font-medium">Failure: {ex.failureReason}</span>
                  ) : (
                    <span className="text-slate-700">Outcome: {ex.finalOutcome}</span>
                  )}
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
