import { AlertTriangle, CheckCircle2, Clock, ShieldAlert, XCircle } from 'lucide-react';

type Tone = 'success' | 'warning' | 'danger' | 'info' | 'neutral';

function resolveTone(status: string): Tone {
  const s = status.toLowerCase();
  if (
    ['delivered', 'verified', 'succeeded', 'allocated', 'auto_resolved', 'resolved', 'executed', 'approved', 'recovered', 'operational', 'completed'].includes(s)
  ) {
    return 'success';
  }
  if (
    ['pending', 'awaiting', 'awaiting_approval', 'delayed', 'retrying', 'medium', 'shortage', 'mismatched', 'investigating', 'open', 'stuck_order', 'reassigned'].includes(s)
  ) {
    return 'warning';
  }
  if (
    ['failed', 'failed_delivery', 'exception', 'critical', 'high', 'rejected', 'escalated', 'cancelled', 'halted', 'duplicate_detected', 'blocked'].includes(s)
  ) {
    return 'danger';
  }
  if (['validated', 'processing', 'packed', 'shipped', 'in_transit', 'assigned', 'picking', 'dispatched', 'running'].includes(s)) {
    return 'info';
  }
  return 'neutral';
}

const TONE_CLASSES: Record<Tone, string> = {
  success: 'bg-emerald-50 text-emerald-800 border-emerald-200',
  warning: 'bg-amber-50 text-amber-800 border-amber-200',
  danger: 'bg-red-50 text-red-800 border-red-200',
  info: 'bg-blue-50 text-blue-800 border-blue-200',
  neutral: 'bg-slate-100 text-slate-700 border-slate-200',
};

export function StatusTag({ status, label }: { status: string; label?: string }) {
  const tone = resolveTone(status);
  const display = (label || status).replace(/_/g, ' ');
  const Icon =
    tone === 'success'
      ? CheckCircle2
      : tone === 'danger'
      ? XCircle
      : tone === 'warning'
      ? AlertTriangle
      : tone === 'info'
      ? Clock
      : ShieldAlert;

  return (
    <span
      className={`inline-flex items-center gap-1.5 px-2 py-0.5 text-xs font-medium rounded border capitalize whitespace-nowrap shrink-0 ${TONE_CLASSES[tone]}`}
    >
      <Icon className="w-3.5 h-3.5 shrink-0" />
      <span>{display}</span>
    </span>
  );
}

export function formatCurrency(val: number): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: 'USD',
    maximumFractionDigits: 0,
  }).format(val);
}

export function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}
