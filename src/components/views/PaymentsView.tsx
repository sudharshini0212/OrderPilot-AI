import { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, CreditCard, ShieldCheck } from 'lucide-react';
import type { PaymentTransaction } from '../../../shared/types';
import { api } from '../../services/api';
import { formatCurrency, formatTimestamp, StatusTag } from '../ui/StatusTag';

export function PaymentsView({ onRefreshCounts }: { onRefreshCounts: () => void }) {
  const [payments, setPayments] = useState<PaymentTransaction[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<'all' | 'issues' | 'pending' | 'failed'>('all');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const res = await api.getPayments();
      setPayments(res.payments);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleVerify = async (orderId: string, syncIfSafe: boolean) => {
    setMessage(null);
    try {
      const res = await api.verifyPayment(orderId, syncIfSafe);
      setMessage({ ok: res.verified && !res.mismatchDetected, text: `${res.summary} ${res.recommendation}` });
      await load();
      onRefreshCounts();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'Verification failed' });
    }
  };

  const handleRequestRefund = async (p: PaymentTransaction) => {
    setMessage(null);
    try {
      const refundAmt = p.amount > p.orderTotalSnapshot ? p.amount - p.orderTotalSnapshot : p.amount;
      const res = await api.requestRefundApproval(
        p.orderId,
        p.paymentId,
        refundAmt,
        p.duplicateOfPaymentId
          ? `Duplicate demo capture (${p.paymentId} duplicates ${p.duplicateOfPaymentId})`
          : `Overcharge/refund requested on ${p.paymentId}`
      );
      setMessage({
        ok: true,
        text: `Refund approval request ${res.approval.approvalId} queued in Approval Centre ($${refundAmt}).`,
      });
      onRefreshCounts();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'Unable to request refund approval' });
    }
  };

  const handleCaptureRetry = async (p: PaymentTransaction) => {
    setMessage(null);
    try {
      const res = await api.recordDemoPayment({
        orderId: p.orderId,
        method: p.method,
        status: 'succeeded',
      });
      setMessage({ ok: res.success, text: res.message });
      await load();
      onRefreshCounts();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof Error ? err.message : 'Demo payment capture failed' });
    }
  };

  const visible = payments.filter((p) => {
    if (filter === 'issues') return p.mismatchDetected || Boolean(p.duplicateOfPaymentId);
    if (filter === 'pending') return p.status === 'pending';
    if (filter === 'failed') return p.status === 'failed';
    return true;
  });

  return (
    <div className="space-y-5">
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <CreditCard className="w-5 h-5 text-blue-600 mt-0.5 shrink-0" />
          <div>
            <h2 className="text-sm font-semibold text-slate-900">Simulated Payment Operations Ledger</h2>
            <p className="text-xs text-slate-600 mt-0.5">
              All records below are simulated demo transactions. Orders are never marked paid without verifying a matching transaction.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-md shrink-0">
          {(
            [
              ['all', 'All'],
              ['issues', 'Mismatches / Dup'],
              ['pending', 'Pending'],
              ['failed', 'Failed'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilter(key)}
              className={`px-2.5 py-1 text-xs font-medium rounded whitespace-nowrap ${
                filter === key ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {message && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center gap-2 ${
            message.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800'
          }`}
        >
          {message.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{message.text}</span>
        </div>
      )}

      <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <th className="py-2.5 px-4">Payment ID</th>
                <th className="py-2.5 px-4">Order</th>
                <th className="py-2.5 px-4">Gateway Ref (Demo)</th>
                <th className="py-2.5 px-4 text-right">Captured</th>
                <th className="py-2.5 px-4 text-right">Order Total</th>
                <th className="py-2.5 px-4">Status</th>
                <th className="py-2.5 px-4">Integrity</th>
                <th className="py-2.5 px-4">Timestamp</th>
                <th className="py-2.5 px-4 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading ? (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-slate-500">
                    Loading simulated payment transactions...
                  </td>
                </tr>
              ) : (
                visible.map((p) => (
                  <tr key={p.paymentId} className="hover:bg-slate-50">
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">
                      {p.paymentId}
                      <div className="text-[10px] font-normal text-slate-400">Demo Transaction</div>
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-800">{p.orderId}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-600">
                      {p.gatewayRef}
                      <div className="text-[11px] text-slate-400 capitalize">{p.method.replace('_', ' ')}</div>
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium">
                      {formatCurrency(p.amount)}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600">
                      {formatCurrency(p.orderTotalSnapshot)}
                    </td>
                    <td className="py-2.5 px-4">
                      <StatusTag status={p.status} />
                    </td>
                    <td className="py-2.5 px-4">
                      {p.duplicateOfPaymentId ? (
                        <StatusTag status="duplicate_detected" label={`Dup of ${p.duplicateOfPaymentId}`} />
                      ) : p.mismatchDetected ? (
                        <StatusTag status="mismatched" label="Mismatch" />
                      ) : p.verified ? (
                        <StatusTag status="verified" label="Verified" />
                      ) : (
                        <StatusTag status="pending" label="Unverified" />
                      )}
                    </td>
                    <td className="py-2.5 px-4 font-mono text-slate-500 whitespace-nowrap">
                      {formatTimestamp(p.createdAt)}
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap space-x-2">
                      <button
                        type="button"
                        onClick={() => handleVerify(p.orderId, true)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded hover:bg-blue-100"
                      >
                        <ShieldCheck className="w-3.5 h-3.5" />
                        <span>Verify & Sync</span>
                      </button>
                      {(p.status === 'pending' || p.status === 'failed') && (
                        <button
                          type="button"
                          onClick={() => handleCaptureRetry(p)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-emerald-800 bg-emerald-50 border border-emerald-200 rounded hover:bg-emerald-100"
                        >
                          <span>Capture Demo</span>
                        </button>
                      )}
                      {(p.mismatchDetected || p.duplicateOfPaymentId) && p.status === 'succeeded' && (
                        <button
                          type="button"
                          onClick={() => handleRequestRefund(p)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded hover:bg-amber-100"
                        >
                          <span>Request Refund</span>
                        </button>
                      )}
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
