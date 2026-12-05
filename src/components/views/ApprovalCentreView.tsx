import { useEffect, useState } from 'react';
import { AlertTriangle, Check, CheckSquare, ShieldAlert, X } from 'lucide-react';
import type { ApprovalRequest, UserRole } from '../../../shared/types';
import { api } from '../../services/api';
import { formatTimestamp, StatusTag } from '../ui/StatusTag';

interface ApprovalCentreViewProps {
  currentRole: UserRole;
  onRefreshCounts: () => void;
}

export function ApprovalCentreView({ currentRole, onRefreshCounts }: ApprovalCentreViewProps) {
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [loading, setLoading] = useState(true);
  const [commentsMap, setCommentsMap] = useState<Record<string, string>>({});
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [tab, setTab] = useState<'pending' | 'history'>('pending');

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.getApprovals();
      setApprovals(res.approvals);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleDecision = async (approvalId: string, decision: 'approved' | 'rejected') => {
    setFeedback(null);
    try {
      const res = await api.decideApproval(approvalId, decision, commentsMap[approvalId]);
      setFeedback({ ok: res.success, text: res.message });
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Approval decision failed' });
    }
  };

  const pendingList = approvals.filter((a) => a.status === 'pending');
  const historyList = approvals.filter((a) => a.status !== 'pending');
  const visible = tab === 'pending' ? pendingList : historyList;

  return (
    <div className="space-y-5">
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <CheckSquare className="w-5 h-5 text-blue-600 mt-0.5 shrink-0" />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Human-in-the-Loop Approval Centre</h2>
            <p className="text-xs text-slate-600 mt-0.5">
              High-impact operations (refunds, cancellations, warehouse reassignments) are strictly gated until an Administrator approves exact proposed parameters.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md shrink-0">
          <button
            type="button"
            onClick={() => setTab('pending')}
            className={`px-3 py-1 text-xs font-medium rounded whitespace-nowrap ${
              tab === 'pending' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            Pending Queue ({pendingList.length})
          </button>
          <button
            type="button"
            onClick={() => setTab('history')}
            className={`px-3 py-1 text-xs font-medium rounded whitespace-nowrap ${
              tab === 'history' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            Approval History ({historyList.length})
          </button>
        </div>
      </div>

      {currentRole !== 'admin' && (
        <div className="p-3.5 rounded-md border bg-amber-50 border-amber-200 text-amber-900 text-xs flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0" />
          <span>
            You are currently viewing as <strong>Operator</strong>. Backend RBAC blocks approval decisions unless signed in as <strong>Administrator</strong> (use the profile menu in the top bar).
          </span>
        </div>
      )}

      {feedback && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center gap-2 ${
            feedback.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{feedback.text}</span>
        </div>
      )}

      <div className="space-y-4">
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-md p-8 text-center text-xs text-slate-500">
            Loading approval requests...
          </div>
        ) : visible.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-md p-8 text-center text-xs text-slate-500">
            {tab === 'pending' ? 'No pending approval requests.' : 'No historical decisions recorded yet.'}
          </div>
        ) : (
          visible.map((apr) => (
            <div key={apr.approvalId} className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                <div>
                  <div className="flex items-center gap-2 flex-wrap text-xs">
                    <span className="font-mono font-semibold text-slate-900">{apr.approvalId}</span>
                    <span className="text-slate-300">·</span>
                    <span className="font-mono text-blue-700 font-medium">{apr.orderId}</span>
                    <span className="text-slate-300">·</span>
                    <span className="text-slate-600 capitalize">{apr.proposedAction.replace(/_/g, ' ')}</span>
                    <span className="text-slate-300">·</span>
                    <span className="text-slate-500">Requested by {apr.requestedBy}</span>
                    <span className="text-slate-300">·</span>
                    <span className="font-mono text-slate-400">{formatTimestamp(apr.requestedAt)}</span>
                  </div>
                  <h3 className="text-sm font-semibold text-slate-900 mt-1">{apr.actionLabel}</h3>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <StatusTag status={apr.riskLevel} label={`Risk: ${apr.riskLevel}`} />
                  <StatusTag status={apr.status} />
                </div>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 text-xs">
                <div className="bg-slate-50 border border-slate-200 rounded p-3.5 space-y-2">
                  <div className="font-semibold text-slate-800">AI Recommendation & Evidence</div>
                  <p className="text-slate-700">{apr.aiRecommendation}</p>
                  <ul className="list-disc pl-4 space-y-1 text-slate-600">
                    {apr.evidence.map((ev, i) => (
                      <li key={i}>{ev}</li>
                    ))}
                  </ul>
                </div>

                <div className="bg-slate-50 border border-slate-200 rounded p-3.5 space-y-2">
                  <div className="font-semibold text-slate-800">Exact Bound Execution Parameters</div>
                  <pre className="font-mono text-[11px] text-slate-700 bg-white border border-slate-200 rounded p-2 overflow-x-auto">
                    {JSON.stringify(apr.actionParams, null, 2)}
                  </pre>
                  {apr.executionResult && (
                    <div className="text-emerald-700 font-medium pt-1">
                      Outcome: {apr.executionResult}
                    </div>
                  )}
                  {apr.decidedBy && (
                    <div className="text-slate-500">
                      Decision by {apr.decidedBy} · {apr.decidedAt ? formatTimestamp(apr.decidedAt) : ''}
                      {apr.comments ? ` · "${apr.comments}"` : ''}
                    </div>
                  )}
                </div>
              </div>

              {apr.status === 'pending' && (
                <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-3 border-t border-slate-100">
                  <input
                    type="text"
                    value={commentsMap[apr.approvalId] || ''}
                    onChange={(e) =>
                      setCommentsMap((prev) => ({ ...prev, [apr.approvalId]: e.target.value }))
                    }
                    placeholder="Add administrator review comments (optional)..."
                    className="flex-1 px-3 py-1.5 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                  />
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      onClick={() => handleDecision(apr.approvalId, 'rejected')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-red-700 bg-white border border-red-300 rounded-md hover:bg-red-50 whitespace-nowrap"
                    >
                      <X className="w-3.5 h-3.5" />
                      <span>Reject</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => handleDecision(apr.approvalId, 'approved')}
                      className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-emerald-600 rounded-md hover:bg-emerald-700 whitespace-nowrap"
                    >
                      <Check className="w-3.5 h-3.5" />
                      <span>Approve & Execute</span>
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
