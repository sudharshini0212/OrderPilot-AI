import { useEffect, useState } from 'react';
import { FileText } from 'lucide-react';
import type { AuditLogEntry } from '../../../shared/types';
import { api } from '../../services/api';
import { formatTimestamp } from '../ui/StatusTag';

export function AuditLogsView() {
  const [logs, setLogs] = useState<AuditLogEntry[]>([]);
  const [entityFilter, setEntityFilter] = useState('all');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setLoading(true);
    api
      .getAuditLogs(entityFilter)
      .then((res) => setLogs(res.auditLogs))
      .finally(() => setLoading(false));
  }, [entityFilter]);

  return (
    <div className="space-y-5">
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <FileText className="w-5 h-5 text-blue-600 mt-0.5 shrink-0" />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Immutable Operational Audit Trail</h2>
            <p className="text-xs text-slate-600 mt-0.5">
              Every state transition, inventory lock, payment sync, MCP approval, and agent action is logged with actor role and idempotency key.
            </p>
          </div>
        </div>

        <select
          value={entityFilter}
          onChange={(e) => setEntityFilter(e.target.value)}
          className="px-3 py-1.5 text-xs border border-slate-200 rounded-md bg-white"
        >
          <option value="all">All Entities</option>
          <option value="order">Orders</option>
          <option value="inventory">Inventory</option>
          <option value="payment">Payments</option>
          <option value="shipment">Shipments</option>
          <option value="exception">Exceptions</option>
          <option value="approval">Approvals</option>
          <option value="workflow">Workflows</option>
          <option value="agent">AI Agent</option>
          <option value="settings">Settings</option>
          <option value="system">System</option>
        </select>
      </div>

      <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <th className="py-2.5 px-4">Timestamp</th>
                <th className="py-2.5 px-4">Actor & Role</th>
                <th className="py-2.5 px-4">Action</th>
                <th className="py-2.5 px-4">Entity</th>
                <th className="py-2.5 px-4">Summary</th>
                <th className="py-2.5 px-4">Idempotency Key</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading ? (
                <tr>
                  <td colSpan={6} className="py-8 text-center text-slate-500">
                    Loading audit logs...
                  </td>
                </tr>
              ) : (
                logs.map((log) => (
                  <tr key={log.auditId} className="hover:bg-slate-50">
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                      {formatTimestamp(log.timestamp)}
                    </td>
                    <td className="py-2.5 px-4">
                      <div className="flex items-center gap-1.5">
                        <span className="font-medium text-slate-900">{log.actor}</span>
                        {log.metadata?.isDemoSession === true && (
                          <span className="px-1.5 py-0.5 text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200 rounded">
                            Demo Session
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500 capitalize">{log.actorRole.replace(/_/g, ' ')}</div>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-blue-700">{log.action}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-700">
                      {log.entityType}:{log.entityId}
                    </td>
                    <td className="py-2.5 px-4 text-slate-700">{log.summary}</td>
                    <td className="py-2.5 px-4 font-mono text-[11px] text-slate-400">
                      {log.idempotencyKey || '—'}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
