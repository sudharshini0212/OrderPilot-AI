import { useEffect, useState } from 'react';
import type { UserProfile, UserRole } from '../shared/types';
import { api, setSessionToken, setUnauthorizedHandler } from './services/api';
import { Sidebar, type NavViewId } from './components/layout/Sidebar';
import { TopBar } from './components/layout/TopBar';
import { OverviewView } from './components/views/OverviewView';
import { OrdersView } from './components/views/OrdersView';
import { InventoryView } from './components/views/InventoryView';
import { PaymentsView } from './components/views/PaymentsView';
import { FulfilmentView } from './components/views/FulfilmentView';
import { AiOperationsView } from './components/views/AiOperationsView';
import { ExceptionsView } from './components/views/ExceptionsView';
import { ApprovalCentreView } from './components/views/ApprovalCentreView';
import { WorkflowsView } from './components/views/WorkflowsView';
import { AnalyticsView } from './components/views/AnalyticsView';
import { AuditLogsView } from './components/views/AuditLogsView';
import { SettingsView } from './components/views/SettingsView';

export default function App() {
  const [activeView, setActiveView] = useState<NavViewId>('overview');
  const [user, setUser] = useState<UserProfile | null>(null);
  const [isDemoSession, setIsDemoSession] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [passcodePromptRole, setPasscodePromptRole] = useState<UserRole | null>(null);
  const [passcodeInput, setPasscodeInput] = useState('');

  const [storageMode, setStorageMode] = useState<'mongodb_atlas' | 'local_persistent_store'>('local_persistent_store');
  const [counts, setCounts] = useState({ activeExceptions: 0, pendingApprovals: 0 });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);

  const [selectedOrderId, setSelectedOrderId] = useState<string | undefined>(undefined);
  const [pendingAgentPrompt, setPendingAgentPrompt] = useState<string | null>(null);

  const [authConfig, setAuthConfig] = useState<{
    adminPasscodeRequired: boolean;
    operatorPasscodeRequired: boolean;
  }>({ adminPasscodeRequired: false, operatorPasscodeRequired: false });

  const refreshCounts = async () => {
    try {
      const summary = await api.getDashboard();
      setCounts({
        activeExceptions: summary.metrics.activeExceptions,
        pendingApprovals: summary.metrics.pendingApprovals,
      });
      setStorageMode(summary.storageMode);
    } catch {
      // Ignore transient refresh failure
    }
  };

  const authenticate = async (role: UserRole, passcode?: string) => {
    setAuthError(null);
    try {
      const res = await api.createSession(role, passcode);
      setSessionToken(res.token);
      setUser(res.user);
      setIsDemoSession(Boolean(res.isDemoSession || res.user?.isDemoAccount));
      setPasscodePromptRole(null);
      setPasscodeInput('');
      setAuthReady(true);
      await refreshCounts();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to establish session';
      if (msg.toLowerCase().includes('passcode')) {
        setPasscodePromptRole(role);
        setAuthError(passcode !== undefined ? msg : null);
      } else {
        setAuthError(msg);
      }
      setAuthReady(true);
    }
  };

  useEffect(() => {
    let active = true;
    const initAuth = async () => {
      try {
        const cfg = await api.getAuthConfig();
        if (!active) return;
        setAuthConfig(cfg);
        if (!cfg.adminPasscodeRequired) {
          await authenticate('admin');
        } else if (!cfg.operatorPasscodeRequired) {
          await authenticate('operator');
        } else {
          setPasscodePromptRole('admin');
          setAuthReady(true);
        }
      } catch {
        if (!active) return;
        setPasscodePromptRole('admin');
        setAuthReady(true);
      }
    };
    initAuth();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    setUnauthorizedHandler((msg) => {
      setSessionToken(null);
      setUser(null);
      setIsDemoSession(false);
      setPasscodePromptRole('admin');
      setAuthError(msg || 'Session expired. Please sign in again.');
    });
    return () => setUnauthorizedHandler(null);
  }, []);

  const handleSignOut = () => {
    setSessionToken(null);
    setUser(null);
    setIsDemoSession(false);
    setPasscodeInput('');
    setAuthError(null);
    setPasscodePromptRole('admin');
  };

  const handleSwitchRole = (targetRole: UserRole) => {
    if (user?.role === targetRole) return;
    const requiresPasscode =
      (targetRole === 'admin' && authConfig.adminPasscodeRequired) ||
      (targetRole === 'operator' && authConfig.operatorPasscodeRequired);
    if (requiresPasscode) {
      setAuthError(null);
      setPasscodeInput('');
      setPasscodePromptRole(targetRole);
      return;
    }
    authenticate(targetRole);
  };

  const handleNavigate = (view: NavViewId, orderId?: string) => {
    setSelectedOrderId(orderId);
    setActiveView(view);
  };

  const handleRunAgentPrompt = (prompt: string) => {
    setPendingAgentPrompt(prompt);
    setActiveView('ai_operations');
  };

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#F6F8FB] flex items-center justify-center p-6">
        <div className="bg-white border border-slate-200 rounded-md p-6 text-sm text-slate-600">
          Initializing OrderPilot AI Operations Command Center...
        </div>
      </div>
    );
  }

  const selectedSignInRole = passcodePromptRole || 'admin';
  const selectedRoleNeedsPasscode =
    selectedSignInRole === 'admin' ? authConfig.adminPasscodeRequired : authConfig.operatorPasscodeRequired;

  return (
    <div className="min-h-screen flex bg-[#F6F8FB] text-[#0F172A]">
      <Sidebar
        activeView={activeView}
        onNavigate={(v) => handleNavigate(v)}
        counts={counts}
        mobileOpen={mobileNavOpen}
        onCloseMobile={() => setMobileNavOpen(false)}
      />

      <div className="flex-1 flex flex-col min-w-0">
        <TopBar
          activeView={activeView}
          user={user}
          isDemoSession={isDemoSession}
          storageMode={storageMode}
          onSwitchRole={handleSwitchRole}
          onSignOut={handleSignOut}
          onOpenMobileNav={() => setMobileNavOpen(true)}
          onNavigate={handleNavigate}
        />

        <main className="flex-1 p-4 lg:p-6 overflow-x-hidden">
          {!user ? (
            <div className="max-w-md mx-auto mt-10 bg-white border border-slate-200 rounded-md p-6 shadow-xs space-y-4">
              <div>
                <h2 className="text-base font-semibold text-slate-900">
                  OrderPilot AI Operations Sign-In
                </h2>
                <p className="text-xs text-slate-600 mt-1">
                  Passcode protection is enabled for this workspace. Authenticate to access live order operations.
                </p>
              </div>

              <div className="flex gap-2">
                {(['admin', 'operator'] as UserRole[]).map((roleOption) => {
                  const selected = selectedSignInRole === roleOption;
                  return (
                    <button
                      key={roleOption}
                      type="button"
                      onClick={() => {
                        setPasscodePromptRole(roleOption);
                        setPasscodeInput('');
                        setAuthError(null);
                      }}
                      className={`flex-1 py-1.5 px-3 text-xs font-medium rounded border capitalize transition-colors ${
                        selected
                          ? 'bg-blue-50 border-blue-600 text-blue-700'
                          : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      {roleOption}
                    </button>
                  );
                })}
              </div>

              {authError && (
                <div className="text-xs text-red-700 bg-red-50 border border-red-200 rounded px-3 py-2">
                  {authError}
                </div>
              )}

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  authenticate(selectedSignInRole, selectedRoleNeedsPasscode ? passcodeInput : undefined);
                }}
                className="space-y-3"
              >
                {selectedRoleNeedsPasscode ? (
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      {selectedSignInRole === 'admin' ? 'Administrator Passcode' : 'Operator Passcode'}
                    </label>
                    <input
                      type="password"
                      value={passcodeInput}
                      onChange={(e) => setPasscodeInput(e.target.value)}
                      placeholder="Enter passcode"
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                      required
                    />
                  </div>
                ) : (
                  <p className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded px-3 py-2">
                    No separate passcode required for {selectedSignInRole} access.
                  </p>
                )}
                <button
                  type="submit"
                  className="w-full px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700"
                >
                  Authenticate Session
                </button>
              </form>
            </div>
          ) : (
            <>
              {passcodePromptRole && (
                <div className="mb-5 bg-white border border-slate-300 rounded-md p-4 max-w-md">
                  <div className="text-sm font-semibold text-slate-900">
                    Enter {passcodePromptRole === 'admin' ? 'Administrator' : 'Operator'} Passcode
                  </div>
                  {authError && <div className="text-xs text-red-600 mt-1">{authError}</div>}
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      authenticate(passcodePromptRole, passcodeInput);
                    }}
                    className="mt-3 flex gap-2"
                  >
                    <input
                      type="password"
                      value={passcodeInput}
                      onChange={(e) => setPasscodeInput(e.target.value)}
                      placeholder="Passcode"
                      className="flex-1 px-3 py-1.5 text-xs border border-slate-300 rounded"
                      required
                    />
                    <button
                      type="submit"
                      className="px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700"
                    >
                      Verify
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setPasscodePromptRole(null);
                        setAuthError(null);
                        setPasscodeInput('');
                      }}
                      className="px-3 py-1.5 text-xs font-medium text-slate-600 bg-slate-100 rounded hover:bg-slate-200"
                    >
                      Cancel
                    </button>
                  </form>
                </div>
              )}

              {activeView === 'overview' && (
                <OverviewView
                  onNavigate={handleNavigate}
                  onRunAgentPrompt={handleRunAgentPrompt}
                  onRefreshCounts={refreshCounts}
                />
              )}
              {activeView === 'orders' && (
                <OrdersView
                  initialOrderId={selectedOrderId}
                  currentRole={user.role}
                  onRefreshCounts={refreshCounts}
                />
              )}
              {activeView === 'inventory' && (
                <InventoryView
                  currentRole={user.role}
                  onRefreshCounts={refreshCounts}
                />
              )}
              {activeView === 'payments' && <PaymentsView onRefreshCounts={refreshCounts} />}
              {activeView === 'fulfilment' && <FulfilmentView onRefreshCounts={refreshCounts} />}
              {activeView === 'ai_operations' && (
                <AiOperationsView
                  pendingPrompt={pendingAgentPrompt}
                  onConsumePendingPrompt={() => setPendingAgentPrompt(null)}
                  onRefreshCounts={refreshCounts}
                />
              )}
              {activeView === 'exceptions' && (
                <ExceptionsView
                  onRunAgentPrompt={handleRunAgentPrompt}
                  onRefreshCounts={refreshCounts}
                />
              )}
              {activeView === 'approvals' && (
                <ApprovalCentreView
                  currentRole={user.role}
                  onRefreshCounts={refreshCounts}
                />
              )}
              {activeView === 'workflows' && <WorkflowsView onRefreshCounts={refreshCounts} />}
              {activeView === 'analytics' && <AnalyticsView />}
              {activeView === 'audit_logs' && <AuditLogsView />}
              {activeView === 'settings' && (
                <SettingsView
                  currentRole={user.role}
                  onRefreshCounts={refreshCounts}
                />
              )}
            </>
          )}
        </main>
      </div>
    </div>
  );
}
