import { useEffect, useRef, useState } from 'react';
import { Bell, Check, ChevronDown, LogOut, Menu, Search, Shield, UserCheck } from 'lucide-react';
import type { AppNotification, OperationalException, Order, UserProfile, UserRole } from '../../../shared/types';
import type { InventoryCheckResult } from '../../../server/services/inventoryService';
import { api } from '../../services/api';
import { formatTimestamp } from '../ui/StatusTag';
import { NAV_ITEMS, type NavViewId } from './Sidebar';

interface TopBarProps {
  activeView: NavViewId;
  user: UserProfile | null;
  isDemoSession?: boolean;
  storageMode: 'mongodb_atlas' | 'local_persistent_store';
  onSwitchRole: (role: UserRole) => void;
  onSignOut: () => void;
  onOpenMobileNav: () => void;
  onNavigate: (view: NavViewId, orderId?: string) => void;
}

export function TopBar({
  activeView,
  user,
  isDemoSession = false,
  storageMode,
  onSwitchRole,
  onSignOut,
  onOpenMobileNav,
  onNavigate,
}: TopBarProps) {
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<{
    orders: Order[];
    products: InventoryCheckResult[];
    exceptions: OperationalException[];
  } | null>(null);
  const [showSearch, setShowSearch] = useState(false);

  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [showNotifications, setShowNotifications] = useState(false);
  const [showProfileMenu, setShowProfileMenu] = useState(false);

  const searchRef = useRef<HTMLDivElement>(null);
  const notifRef = useRef<HTMLDivElement>(null);
  const profileRef = useRef<HTMLDivElement>(null);

  const currentNav = NAV_ITEMS.find((n) => n.id === activeView);

  useEffect(() => {
    if (!user) {
      setNotifications([]);
      return;
    }
    api.getNotifications().then((r) => setNotifications(r.notifications)).catch(() => undefined);
  }, [activeView, user]);

  useEffect(() => {
    if (!searchQuery.trim()) {
      setSearchResults(null);
      return;
    }
    const timer = setTimeout(() => {
      api
        .globalSearch(searchQuery.trim())
        .then((res) => {
          setSearchResults(res);
          setShowSearch(true);
        })
        .catch(() => undefined);
    }, 180);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (searchRef.current && !searchRef.current.contains(e.target as Node)) setShowSearch(false);
      if (notifRef.current && !notifRef.current.contains(e.target as Node)) setShowNotifications(false);
      if (profileRef.current && !profileRef.current.contains(e.target as Node)) setShowProfileMenu(false);
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const unreadCount = notifications.filter((n) => !n.read).length;

  const markRead = async (id: string) => {
    await api.markNotificationRead(id);
    setNotifications((prev) => prev.map((n) => (n.notificationId === id ? { ...n, read: true } : n)));
  };

  return (
    <header className="h-16 bg-white border-b border-slate-200 px-4 lg:px-6 flex items-center justify-between gap-4 shrink-0">
      <div className="flex items-center gap-3 min-w-0">
        <button
          type="button"
          onClick={onOpenMobileNav}
          className="lg:hidden p-2 rounded-md text-slate-600 hover:bg-slate-100"
          aria-label="Open navigation menu"
        >
          <Menu className="w-5 h-5" />
        </button>
        <div className="flex items-center gap-2 text-sm min-w-0">
          <span className="text-slate-400 hidden sm:inline">OrderPilot</span>
          <span className="text-slate-300 hidden sm:inline">/</span>
          <h1 className="font-display font-semibold text-slate-900 truncate whitespace-nowrap">
            {currentNav?.label || 'Overview'}
          </h1>
        </div>
      </div>

      {/* Global Search */}
      <div ref={searchRef} className="relative flex-1 max-w-md hidden md:block">
        <div className="relative">
          <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            onFocus={() => searchResults && setShowSearch(true)}
            placeholder="Search orders (ORD1025), SKUs, customers, or exceptions..."
            className="w-full pl-9 pr-3 py-1.5 text-sm bg-slate-50 border border-slate-200 rounded-md text-slate-900 placeholder:text-slate-400 focus:outline-none focus:bg-white focus:border-blue-600"
          />
        </div>

        {showSearch && searchResults && (
          <div className="absolute left-0 right-0 mt-1.5 bg-white border border-slate-200 rounded-md shadow-lg z-40 max-h-80 overflow-y-auto divide-y divide-slate-100">
            {searchResults.orders.length === 0 &&
            searchResults.products.length === 0 &&
            searchResults.exceptions.length === 0 ? (
              <div className="px-4 py-3 text-xs text-slate-500">No matching records for "{searchQuery}".</div>
            ) : (
              <>
                {searchResults.orders.map((o) => (
                  <button
                    key={o.orderId}
                    type="button"
                    onClick={() => {
                      setShowSearch(false);
                      setSearchQuery('');
                      onNavigate('orders', o.orderId);
                    }}
                    className="w-full px-4 py-2.5 text-left hover:bg-slate-50 flex items-center justify-between gap-3"
                  >
                    <div>
                      <div className="text-xs font-mono font-semibold text-slate-900">{o.orderId}</div>
                      <div className="text-xs text-slate-500">{o.customerName}</div>
                    </div>
                    <span className="text-xs text-slate-600 capitalize">{o.orderStatus}</span>
                  </button>
                ))}
                {searchResults.products.map((p) => (
                  <button
                    key={p.product.productId}
                    type="button"
                    onClick={() => {
                      setShowSearch(false);
                      setSearchQuery('');
                      onNavigate('inventory');
                    }}
                    className="w-full px-4 py-2.5 text-left hover:bg-slate-50 flex items-center justify-between gap-3"
                  >
                    <div>
                      <div className="text-xs font-medium text-slate-900">{p.product.name}</div>
                      <div className="text-xs font-mono text-slate-500">{p.product.sku}</div>
                    </div>
                    <span className="text-xs font-mono tabular-nums text-slate-600">
                      {p.availableAcrossWarehouses} avail
                    </span>
                  </button>
                ))}
                {searchResults.exceptions.map((ex) => (
                  <button
                    key={ex.exceptionId}
                    type="button"
                    onClick={() => {
                      setShowSearch(false);
                      setSearchQuery('');
                      onNavigate('exceptions');
                    }}
                    className="w-full px-4 py-2.5 text-left hover:bg-slate-50 flex items-center justify-between gap-3"
                  >
                    <div>
                      <div className="text-xs font-medium text-slate-900">{ex.title}</div>
                      <div className="text-xs font-mono text-slate-500">{ex.exceptionId}</div>
                    </div>
                    <span className="text-xs text-amber-700 capitalize">{ex.severity}</span>
                  </button>
                ))}
              </>
            )}
          </div>
        )}
      </div>

      {/* Right Status, Notifications, Profile */}
      <div className="flex items-center gap-3 shrink-0">
        <div
          className="hidden xl:flex items-center gap-2 px-2.5 py-1 rounded border border-slate-200 bg-slate-50 text-xs text-slate-700 whitespace-nowrap"
          title="Operational Persistence Mode"
        >
          <span className="font-medium">System Operational</span>
          <span aria-hidden="true" className="text-slate-300">·</span>
          <span className="font-mono text-[11px] text-slate-500">
            {storageMode === 'mongodb_atlas' ? 'MongoDB Atlas' : 'Persistent Store'}
          </span>
        </div>

        {/* Notifications */}
        <div ref={notifRef} className="relative">
          <button
            type="button"
            onClick={() => setShowNotifications((s) => !s)}
            className="relative p-2 rounded-md border border-slate-200 text-slate-600 hover:bg-slate-50 hover:text-slate-900 transition-colors"
            aria-label="Notifications"
          >
            <Bell className="w-4 h-4" />
            {unreadCount > 0 && (
              <span className="absolute -top-1 -right-1 min-w-[18px] h-[18px] px-1 rounded bg-red-600 text-white text-[10px] font-mono tabular-nums flex items-center justify-center">
                {unreadCount}
              </span>
            )}
          </button>

          {showNotifications && (
            <div className="absolute right-0 mt-1.5 w-80 sm:w-96 bg-white border border-slate-200 rounded-md shadow-lg z-40 overflow-hidden">
              <div className="px-4 py-2.5 border-b border-slate-200 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-900">Operational Alerts</span>
                <span className="text-xs font-mono text-slate-500 tabular-nums">{unreadCount} unread</span>
              </div>
              <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
                {notifications.length === 0 ? (
                  <div className="p-4 text-xs text-slate-500">No operational notifications.</div>
                ) : (
                  notifications.slice(0, 10).map((n) => (
                    <div key={n.notificationId} className={`p-3 text-xs ${n.read ? 'bg-white' : 'bg-blue-50/40'}`}>
                      <div className="flex items-start justify-between gap-2">
                        <div className="font-semibold text-slate-900">{n.title}</div>
                        {!n.read && (
                          <button
                            type="button"
                            onClick={() => markRead(n.notificationId)}
                            className="text-blue-600 hover:text-blue-800 p-0.5"
                            title="Mark as read"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                      <p className="text-slate-600 mt-0.5">{n.message}</p>
                      <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-400">
                        <span className="capitalize">{n.severity}</span>
                        <span>·</span>
                        <span className="font-mono">{formatTimestamp(n.createdAt)}</span>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {/* User Profile & Role Switcher */}
        <div ref={profileRef} className="relative">
          <button
            type="button"
            onClick={() => setShowProfileMenu((s) => !s)}
            className="flex items-center gap-2.5 pl-1.5 pr-2.5 py-1 rounded-md border border-slate-200 hover:bg-slate-50 transition-colors"
          >
            {user?.avatarUrl ? (
              <img
                src={user.avatarUrl}
                alt={user.name}
                referrerPolicy="no-referrer"
                className="w-7 h-7 rounded object-cover border border-slate-200"
              />
            ) : (
              <div className="w-7 h-7 rounded bg-[#0B192C] text-white text-xs font-semibold flex items-center justify-center">
                {user?.name?.slice(0, 2).toUpperCase() || 'OP'}
              </div>
            )}
              <div className="hidden sm:block text-left">
              <div className="text-xs font-semibold text-slate-900 leading-tight whitespace-nowrap">
                {user?.name || 'Operations Lead'}
              </div>
              <div className="text-[11px] text-slate-500 capitalize leading-tight whitespace-nowrap flex items-center gap-1.5">
                <span>{user?.role || 'admin'} role</span>
                {isDemoSession && (
                  <span className="px-1.5 py-0.5 text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200 rounded">
                    Demo
                  </span>
                )}
              </div>
            </div>
            <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
          </button>

          {showProfileMenu && (
            <div className="absolute right-0 mt-1.5 w-64 bg-white border border-slate-200 rounded-md shadow-lg z-40 p-2">
              <div className="px-2.5 py-2 border-b border-slate-100 mb-1.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-slate-900 truncate">{user?.name}</div>
                  {isDemoSession && (
                    <span className="px-1.5 py-0.5 text-[10px] font-medium bg-amber-50 text-amber-700 border border-amber-200 rounded shrink-0">
                      Demo Session
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500">{user?.email}</div>
                <div className="text-[11px] text-slate-400 mt-0.5">{user?.department}</div>
              </div>
              <div className="px-2 py-1 text-[11px] font-medium text-slate-500">Switch RBAC Role</div>
              <button
                type="button"
                onClick={() => {
                  onSwitchRole('admin');
                  setShowProfileMenu(false);
                }}
                className={`w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded ${
                  user?.role === 'admin' ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span className="flex items-center gap-2">
                  <Shield className="w-3.5 h-3.5" />
                  Administrator (Full Approval)
                </span>
                {user?.role === 'admin' && <Check className="w-3.5 h-3.5" />}
              </button>
              <button
                type="button"
                onClick={() => {
                  onSwitchRole('operator');
                  setShowProfileMenu(false);
                }}
                className={`w-full flex items-center justify-between px-2.5 py-1.5 text-xs rounded mt-0.5 ${
                  user?.role === 'operator' ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span className="flex items-center gap-2">
                  <UserCheck className="w-3.5 h-3.5" />
                  Operator (Execution Only)
                </span>
                {user?.role === 'operator' && <Check className="w-3.5 h-3.5" />}
              </button>
              {user && (
                <div className="border-t border-slate-100 mt-1.5 pt-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      setShowProfileMenu(false);
                      onSignOut();
                    }}
                    className="w-full flex items-center gap-2 px-2.5 py-1.5 text-xs rounded text-slate-600 hover:bg-slate-50 hover:text-slate-900"
                  >
                    <LogOut className="w-3.5 h-3.5" />
                    Sign Out
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
