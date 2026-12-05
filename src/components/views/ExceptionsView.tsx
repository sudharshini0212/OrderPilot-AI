import { useEffect, useState } from 'react';
import { AlertOctagon, Bot, CheckCircle2, Play, RefreshCw } from 'lucide-react';
import type { OperationalException } from '../../../shared/types';
import { api } from '../../services/api';
import { formatTimestamp, StatusTag } from '../ui/StatusTag';

interface ExceptionsViewProps {
  onRunAgentPrompt: (prompt: string) => void;
  onRefreshCounts: () => void;
}

export function ExceptionsView({ onRunAgentPrompt, onRefreshCounts }: ExceptionsViewProps) {
  const [exceptions, setExceptions] = useState<OperationalException[]>([]);
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'resolved'>('all');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.getExceptions();
      setExceptions(res.exceptions);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleScan = async () => {
    setScanning(true);
    setFeedback(null);
    try {
      const res = await api.scanExceptions();
      setExceptions(res.exceptions);
      setFeedback({
        ok: true,
        text: `Scanned ${res.scannedOrders} orders across Scenarios A–H. Newly detected exceptions: ${res.detectedCount}.`,
      });
      onRefreshCounts();
    } finally {
      setScanning(false);
    }
  };

  const handleResolve = async (exceptionId: string) => {
    setFeedback(null);
    try {
      const res = await api.resolveException(exceptionId);
      setFeedback({ ok: res.success, text: res.actionTaken });
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Resolution failed' });
    }
  };

  const visible = exceptions.filter((e) => {
    if (statusFilter === 'active') return ['open', 'investigating', 'awaiting_approval', 'escalated'].includes(e.status);
    if (statusFilter === 'resolved') return ['auto_resolved', 'resolved'].includes(e.status);
    return true;
  });

  return (
    <div className="space-y-5">
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <AlertOctagon className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Autonomous Exception Detection & Resolution Engine</h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Monitors Scenarios A–H with idempotency keys, bounded retries, safe automated recovery, and human approval escalation.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2.5 shrink-0">
          <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md">
            {(
              [
                ['all', 'All'],
                ['active', 'Active'],
                ['resolved', 'Resolved'],
              ] as const
            ).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setStatusFilter(k)}
                className={`px-2.5 py-1 text-xs font-medium rounded ${
                  statusFilter === k ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={handleScan}
            disabled={scanning}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-60 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${scanning ? 'animate-spin' : ''}`} />
            <span>{scanning ? 'Scanning...' : 'Scan Lifecycle'}</span>
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center gap-2 ${
            feedback.ok
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="space-y-3">
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-md p-8 text-center text-xs text-slate-500">
            Loading exception queue...
          </div>
        ) : visible.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-md p-8 text-center text-xs text-slate-500">
            No exceptions match the selected filter.
          </div>
        ) : (
          visible.map((exc) => (
            <div key={exc.exceptionId} className="bg-white border border-slate-200 rounded-md p-5 space-y-3">
              <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
                <div className="space-y-1 min-w-0">
                  <div className="flex items-center gap-2 flex-wrap text-xs">
                    <span className="font-mono font-semibold text-slate-900">{exc.exceptionId}</span>
                    <span className="text-slate-300">·</span>
                    <span className="font-medium text-slate-700">Scenario {exc.scenarioCode}</span>
                    {exc.orderId && (
                      <>
                        <span className="text-slate-300">·</span>
                        <span className="font-mono text-blue-700 font-medium">{exc.orderId}</span>
                      </>
                    )}
                    <span className="text-slate-300">·</span>
                    <span className="text-slate-500 capitalize">{exc.category.replace(/_/g, ' ')}</span>
                    <span className="text-slate-300">·</span>
                    <span className="font-mono text-[11px] text-slate-400">
                      Key: {exc.idempotencyKey}
                    </span>
                  </div>
                  <h3 className="text-sm font-semibold text-slate-900">{exc.title}</h3>
                  <p className="text-xs text-slate-600">{exc.description}</p>
                </div>

                <div className="flex items-center gap-2 shrink-0 flex-wrap">
                  <StatusTag status={exc.severity} />
                  <StatusTag status={exc.status} />
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs pt-2 border-t border-slate-100">
                <div className="bg-slate-50 border border-slate-200 rounded p-3">
                  <div className="font-semibold text-slate-700 mb-1">Supporting Evidence</div>
                  <pre className="font-mono text-[11px] text-slate-600 overflow-x-auto">
                    {JSON.stringify(exc.evidence, null, 2)}
                  </pre>
                </div>
                <div className="bg-slate-50 border border-slate-200 rounded p-3 flex flex-col justify-between gap-2">
                  <div>
                    <div className="font-semibold text-slate-700 mb-1">Recommended Resolution</div>
                    <p className="text-slate-700">{exc.recommendedResolution}</p>
                    {exc.autoActionTaken && (
                      <p className="text-emerald-700 font-medium mt-1.5">Action Recorded: {exc.autoActionTaken}</p>
                    )}
                    {exc.approvalId && (
                      <p className="text-amber-800 font-mono text-[11px] mt-1">
                        Linked Approval: {exc.approvalId}
                      </p>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-2 border-t border-slate-200">
                    <span className="font-mono text-[11px] text-slate-400">
                      Retries {exc.retryCount}/{exc.maxRetries} · {formatTimestamp(exc.detectedAt)}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          onRunAgentPrompt(
                            `Investigate exception ${exc.exceptionId}${exc.orderId ? ` on ${exc.orderId}` : ''}: ${exc.title}`
                          )
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded hover:bg-slate-50"
                      >
                        <Bot className="w-3.5 h-3.5" />
                        <span>Ask Agent</span>
                      </button>
                      {!['auto_resolved', 'resolved'].includes(exc.status) && (
                        <button
                          type="button"
                          onClick={() => handleResolve(exc.exceptionId)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700"
                        >
                          <Play className="w-3 h-3" />
                          <span>{exc.requiresHumanApproval ? 'Escalate / Queue' : 'Auto-Resolve'}</span>
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
