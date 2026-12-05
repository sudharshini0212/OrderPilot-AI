import {
  Activity,
  AlertOctagon,
  BarChart3,
  Bot,
  Boxes,
  CheckSquare,
  CreditCard,
  FileText,
  GitBranch,
  LayoutDashboard,
  Package,
  Settings,
  Truck,
} from 'lucide-react';

export type NavViewId =
  | 'overview'
  | 'orders'
  | 'inventory'
  | 'payments'
  | 'fulfilment'
  | 'ai_operations'
  | 'exceptions'
  | 'approvals'
  | 'workflows'
  | 'analytics'
  | 'audit_logs'
  | 'settings';

export const NAV_ITEMS: Array<{
  id: NavViewId;
  label: string;
  icon: typeof LayoutDashboard;
  group: 'operations' | 'autonomous' | 'governance';
}> = [
  { id: 'overview', label: 'Overview', icon: LayoutDashboard, group: 'operations' },
  { id: 'orders', label: 'Orders', icon: Package, group: 'operations' },
  { id: 'inventory', label: 'Inventory', icon: Boxes, group: 'operations' },
  { id: 'payments', label: 'Payments', icon: CreditCard, group: 'operations' },
  { id: 'fulfilment', label: 'Fulfilment', icon: Truck, group: 'operations' },
  { id: 'ai_operations', label: 'AI Operations', icon: Bot, group: 'autonomous' },
  { id: 'exceptions', label: 'Exceptions', icon: AlertOctagon, group: 'autonomous' },
  { id: 'approvals', label: 'Approval Centre', icon: CheckSquare, group: 'autonomous' },
  { id: 'workflows', label: 'Automation Workflows', icon: GitBranch, group: 'autonomous' },
  { id: 'analytics', label: 'Analytics', icon: BarChart3, group: 'governance' },
  { id: 'audit_logs', label: 'Audit Logs', icon: FileText, group: 'governance' },
  { id: 'settings', label: 'Settings', icon: Settings, group: 'governance' },
];

interface SidebarProps {
  activeView: NavViewId;
  onNavigate: (view: NavViewId) => void;
  counts: {
    activeExceptions: number;
    pendingApprovals: number;
  };
  mobileOpen: boolean;
  onCloseMobile: () => void;
}

export function Sidebar({ activeView, onNavigate, counts, mobileOpen, onCloseMobile }: SidebarProps) {
  const groups: Array<{ key: 'operations' | 'autonomous' | 'governance'; title: string }> = [
    { key: 'operations', title: 'Core Operations' },
    { key: 'autonomous', title: 'Autonomous Engine' },
    { key: 'governance', title: 'Governance & Insights' },
  ];

  const renderNav = () => (
    <div className="flex flex-col h-full bg-[#0B192C] text-slate-200 select-none">
      <div className="h-16 px-5 flex items-center gap-3 border-b border-white/10 shrink-0">
        <div className="w-8 h-8 rounded-md bg-blue-600 flex items-center justify-center text-white shrink-0">
          <Activity className="w-4 h-4" />
        </div>
        <div className="min-w-0">
          <div className="font-display font-semibold text-sm text-white tracking-tight whitespace-nowrap truncate">
            OrderPilot AI
          </div>
          <div className="text-[11px] text-slate-400 whitespace-nowrap truncate">
            Order Operations Dept.
          </div>
        </div>
      </div>

      <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5">
        {groups.map((grp) => (
          <div key={grp.key}>
            <div className="px-3 mb-1.5 text-[11px] font-medium text-slate-400 tracking-wide">
              {grp.title}
            </div>
            <div className="space-y-0.5">
              {NAV_ITEMS.filter((item) => item.group === grp.key).map((item) => {
                const Icon = item.icon;
                const isActive = activeView === item.id;
                const badgeCount =
                  item.id === 'exceptions'
                    ? counts.activeExceptions
                    : item.id === 'approvals'
                    ? counts.pendingApprovals
                    : 0;

                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      onNavigate(item.id);
                      onCloseMobile();
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-3 py-2 rounded-md text-sm font-medium transition-colors whitespace-nowrap ${
                      isActive
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-300 hover:bg-white/5 hover:text-white'
                    }`}
                  >
                    <span className="flex items-center gap-2.5 min-w-0">
                      <Icon className="w-4 h-4 shrink-0" />
                      <span className="truncate">{item.label}</span>
                    </span>
                    {badgeCount > 0 && (
                      <span
                        className={`font-mono text-xs tabular-nums px-1.5 py-0.5 rounded ${
                          isActive ? 'bg-blue-500 text-white' : 'bg-white/10 text-slate-200'
                        }`}
                      >
                        {badgeCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </nav>
    </div>
  );

  return (
    <>
      {/* Desktop sidebar */}
      <aside className="hidden lg:block w-64 shrink-0 border-r border-slate-200">
        {renderNav()}
      </aside>

      {/* Mobile/Tablet overlay drawer */}
      {mobileOpen && (
        <div className="fixed inset-0 z-50 lg:hidden flex">
          <div className="fixed inset-0 bg-slate-900/50" onClick={onCloseMobile} />
          <aside className="relative w-64 max-w-[80vw] h-full z-10 shadow-xl">
            {renderNav()}
          </aside>
        </div>
      )}
    </>
  );
}
