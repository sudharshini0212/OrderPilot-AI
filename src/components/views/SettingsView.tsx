import { useEffect, useState } from 'react';
import { CheckCircle2, Database, RotateCcw, Save, Settings as SettingsIcon, Shield } from 'lucide-react';
import type { OperationalSettings, UserRole } from '../../../shared/types';
import { api } from '../../services/api';
import { StatusTag } from '../ui/StatusTag';

interface SettingsViewProps {
  currentRole: UserRole;
  onRefreshCounts: () => void;
}

export function SettingsView({ currentRole, onRefreshCounts }: SettingsViewProps) {
  const [settings, setSettings] = useState<OperationalSettings | null>(null);
  const [storage, setStorage] = useState<{
    mode: 'mongodb_atlas' | 'local_persistent_store';
    databaseName: string;
    mongoUriConfigured: boolean;
    connectionError: string | null;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [seeding, setSeeding] = useState(false);
  const [checkingDb, setCheckingDb] = useState(false);
  const [dbHealth, setDbHealth] = useState<Awaited<ReturnType<typeof api.checkDatabaseHealth>> | null>(null);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    const res = await api.getSettings();
    setSettings(res.settings);
    setStorage(res.storage);
  };

  useEffect(() => {
    load();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!settings) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await api.updateSettings({
        stuckOrderThresholdHours: Number(settings.stuckOrderThresholdHours),
        manualProcessingBaselineMinutes: Number(settings.manualProcessingBaselineMinutes),
        maxWorkflowRetries: Number(settings.maxWorkflowRetries),
        autoResolveSafeExceptions: settings.autoResolveSafeExceptions,
        requireApprovalAboveAmount: Number(settings.requireApprovalAboveAmount),
      });
      setSettings(res.settings);
      setFeedback({ ok: true, text: 'Operational thresholds updated cleanly.' });
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Failed to save settings' });
    } finally {
      setSaving(false);
    }
  };

  const handleReseed = async () => {
    setSeeding(true);
    setFeedback(null);
    try {
      const res = await api.reseedDemoData();
      setFeedback({
        ok: true,
        text: `Demo dataset reset & seeded: ${res.counts.orders} orders, ${res.counts.products} products, ${res.counts.exceptions} exceptions, ${res.counts.approvals} approvals.`,
      });
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Reseed requires Admin role' });
    } finally {
      setSeeding(false);
    }
  };

  const handleCheckDb = async () => {
    setCheckingDb(true);
    try {
      const result = await api.checkDatabaseHealth();
      setDbHealth(result);
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Database health check failed' });
    } finally {
      setCheckingDb(false);
    }
  };

  return (
    <div className="space-y-6 max-w-4xl">
      {/* Database Persistence Status */}
      <div className="bg-white border border-slate-200 rounded-md p-5 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <Database className="w-5 h-5 text-blue-600" />
            <div>
              <h2 className="text-sm font-semibold text-slate-900">Database & Persistence Status</h2>
              <p className="text-xs text-slate-500">
                Supports MongoDB Atlas via server-side MONGODB_URI with persistent local fallback when unconfigured.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {storage && (
              <StatusTag
                status={storage.mode === 'mongodb_atlas' ? 'operational' : 'pending'}
                label={storage.mode === 'mongodb_atlas' ? 'MongoDB Atlas Connected' : 'Local Persistent Store'}
              />
            )}
            <button
              type="button"
              onClick={handleCheckDb}
              disabled={checkingDb}
              className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-60"
            >
              {checkingDb ? 'Testing Atlas...' : 'Verify Atlas Read/Write'}
            </button>
          </div>
        </div>
        {storage && (
          <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded p-3 space-y-1 font-mono">
            <div>Database: {storage.databaseName}</div>
            <div>MONGODB_URI configured: {storage.mongoUriConfigured ? 'Yes' : 'No (using .data/orderpilot_store.json)'}</div>
            {storage.connectionError && <div className="text-amber-700">Atlas note: {storage.connectionError}</div>}
          </div>
        )}
        {dbHealth && (
          <div
            className={`text-xs rounded border p-3 space-y-2 ${
              dbHealth.connected ? 'bg-emerald-50 border-emerald-200 text-emerald-900' : 'bg-amber-50 border-amber-200 text-amber-900'
            }`}
          >
            <div className="font-semibold flex items-center justify-between">
              <span>
                Atlas Health Check ({dbHealth.httpStatus}): {dbHealth.connected ? 'Passed (Connect, Write, Read, Delete)' : 'Failed'}
              </span>
              <span className="font-mono text-[11px]">{dbHealth.databaseName}</span>
            </div>
            {dbHealth.error && <div className="text-red-700">{dbHealth.error}</div>}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 font-mono text-[11px]">
              <div>
                1. Configuration: {dbHealth.steps.configuration.status}
              </div>
              <div>
                2. DNS Resolution: {dbHealth.steps.dnsResolution.status} ({dbHealth.steps.dnsResolution.durationMs}ms)
              </div>
              <div>
                3. TLS Handshake: {dbHealth.steps.tlsHandshake.status} ({dbHealth.steps.tlsHandshake.durationMs}ms)
              </div>
              <div>
                4. MongoDB Connect: {dbHealth.steps.mongoConnection.status} ({dbHealth.steps.mongoConnection.durationMs}ms)
              </div>
              <div>
                5. Ping: {dbHealth.steps.ping.status} ({dbHealth.steps.ping.durationMs}ms)
              </div>
              <div>
                6. Insert Test Doc: {dbHealth.steps.insert.status} ({dbHealth.steps.insert.durationMs}ms)
              </div>
              <div>
                7. Read-back Match: {dbHealth.steps.readBack.status} ({dbHealth.steps.readBack.durationMs}ms)
              </div>
              <div>
                8. Delete & Verify: {dbHealth.steps.delete.status} ({dbHealth.steps.delete.durationMs}ms)
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Operational Thresholds Form */}
      {settings && (
        <form onSubmit={handleSave} className="bg-white border border-slate-200 rounded-md p-5 space-y-4">
          <div className="flex items-center gap-2.5 border-b border-slate-200 pb-3">
            <SettingsIcon className="w-4 h-4 text-slate-700" />
            <h3 className="text-sm font-semibold text-slate-900">Automation & Exception Thresholds</h3>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div>
              <label className="block font-medium text-slate-700 mb-1">
                Stuck Order Threshold (Hours)
              </label>
              <input
                type="number"
                min={1}
                max={168}
                value={settings.stuckOrderThresholdHours}
                onChange={(e) =>
                  setSettings({ ...settings, stuckOrderThresholdHours: Number(e.target.value) })
                }
                className="w-full px-3 py-2 border border-slate-200 rounded-md font-mono"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-700 mb-1">
                Manual Processing Baseline (Minutes / Order)
              </label>
              <input
                type="number"
                min={1}
                max={120}
                value={settings.manualProcessingBaselineMinutes}
                onChange={(e) =>
                  setSettings({ ...settings, manualProcessingBaselineMinutes: Number(e.target.value) })
                }
                className="w-full px-3 py-2 border border-slate-200 rounded-md font-mono"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-700 mb-1">
                Bounded Workflow Max Retries
              </label>
              <input
                type="number"
                min={1}
                max={10}
                value={settings.maxWorkflowRetries}
                onChange={(e) =>
                  setSettings({ ...settings, maxWorkflowRetries: Number(e.target.value) })
                }
                className="w-full px-3 py-2 border border-slate-200 rounded-md font-mono"
              />
            </div>

            <div>
              <label className="block font-medium text-slate-700 mb-1">
                Require Human Approval Above Amount ($)
              </label>
              <input
                type="number"
                min={0}
                max={100000}
                value={settings.requireApprovalAboveAmount}
                onChange={(e) =>
                  setSettings({ ...settings, requireApprovalAboveAmount: Number(e.target.value) })
                }
                className="w-full px-3 py-2 border border-slate-200 rounded-md font-mono"
              />
            </div>
          </div>

          <label className="flex items-center gap-2 text-xs text-slate-700 pt-1">
            <input
              type="checkbox"
              checked={settings.autoResolveSafeExceptions}
              onChange={(e) =>
                setSettings({ ...settings, autoResolveSafeExceptions: e.target.checked })
              }
              className="rounded border-slate-300"
            />
            <span>Automatically execute safe non-destructive resolutions (e.g., payment sync, delay notifications)</span>
          </label>

          <div className="flex items-center justify-between pt-3 border-t border-slate-200">
            <span className="text-xs text-slate-500">
              Admin privileges required to save changes (current role: <strong className="capitalize">{currentRole}</strong>).
            </span>
            <button
              type="submit"
              disabled={saving}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-60"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Saving...' : 'Save Configuration'}</span>
            </button>
          </div>
        </form>
      )}

      {/* Demo Data Administration */}
      <div className="bg-white border border-slate-200 rounded-md p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <Shield className="w-5 h-5 text-slate-700 mt-0.5 shrink-0" />
          <div>
            <h3 className="text-sm font-semibold text-slate-900">One-Click Demo Dataset Reset & Seed</h3>
            <p className="text-xs text-slate-600 mt-0.5">
              Restores all 28 orders, 16 products, 3 warehouses, simulated payments, shipments, exceptions (A–H), and pending approvals.
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={handleReseed}
          disabled={seeding}
          className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium text-slate-800 bg-white border border-slate-300 rounded-md hover:bg-slate-50 disabled:opacity-60 whitespace-nowrap shrink-0"
        >
          <RotateCcw className={`w-3.5 h-3.5 ${seeding ? 'animate-spin' : ''}`} />
          <span>{seeding ? 'Seeding Dataset...' : 'Reset & Seed Demo Data'}</span>
        </button>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center gap-2 ${
            feedback.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{feedback.text}</span>
        </div>
      )}
    </div>
  );
}
