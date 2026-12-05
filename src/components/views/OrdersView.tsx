import { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Eye,
  Plus,
  Search,
  X,
} from 'lucide-react';
import type {
  Customer,
  Order,
  OrderStatus,
  PaymentTransaction,
  Product,
  Shipment,
  UserRole,
} from '../../../shared/types';
import { api } from '../../services/api';
import { formatCurrency, formatTimestamp, StatusTag } from '../ui/StatusTag';

const VALID_NEXT_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  pending: ['validated', 'exception', 'cancelled'],
  validated: ['processing', 'exception', 'cancelled'],
  processing: ['packed', 'exception', 'cancelled'],
  packed: ['shipped', 'exception', 'cancelled'],
  shipped: ['delivered', 'exception'],
  delivered: [],
  exception: ['validated', 'processing', 'packed', 'shipped', 'cancelled'],
  cancelled: [],
};

interface OrdersViewProps {
  initialOrderId?: string;
  currentRole: UserRole;
  onRefreshCounts: () => void;
}

export function OrdersView({ initialOrderId, currentRole, onRefreshCounts }: OrdersViewProps) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('all');

  const [selectedDetails, setSelectedDetails] = useState<{
    order: Order;
    customer: Customer | null;
    payments: PaymentTransaction[];
    shipment: Shipment | null;
  } | null>(null);
  const [editNotes, setEditNotes] = useState('');
  const [savingNotes, setSavingNotes] = useState(false);

  const [showCreateModal, setShowCreateModal] = useState(false);
  const [showNewCustomer, setShowNewCustomer] = useState(false);
  const [custName, setCustName] = useState('');
  const [custEmail, setCustEmail] = useState('');
  const [custPhone, setCustPhone] = useState('');
  const [custStreet, setCustStreet] = useState('');
  const [custCity, setCustCity] = useState('');
  const [custState, setCustState] = useState('');
  const [custZip, setCustZip] = useState('');

  const [newCustomerId, setNewCustomerId] = useState('');
  const [newProductId, setNewProductId] = useState('');
  const [newQuantity, setNewQuantity] = useState(2);
  const [newWarehouseId, setNewWarehouseId] = useState('WH-EAST');
  const [newPaymentBehavior, setNewPaymentBehavior] = useState<'succeeded' | 'pending' | 'failed'>('succeeded');
  const [newNotes, setNewNotes] = useState('');
  const [actionMsg, setActionMsg] = useState<{ type: 'success' | 'error' | 'warning'; text: string } | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const loadOrders = async () => {
    setLoading(true);
    try {
      const [ordRes, custRes, invRes] = await Promise.all([
        api.getOrders({ q: query, orderStatus: statusFilter }),
        api.getCustomers(),
        api.getInventory(),
      ]);
      setOrders(ordRes.orders);
      setCustomers(custRes.customers);
      setProducts(invRes.products);
      if (!newCustomerId && custRes.customers.length > 0) setNewCustomerId(custRes.customers[0].customerId);
      if (!newProductId && invRes.products.length > 0) setNewProductId(invRes.products[0].productId);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadOrders();
  }, [statusFilter]);

  useEffect(() => {
    if (initialOrderId) {
      openOrder(initialOrderId);
    }
  }, [initialOrderId]);

  const openOrder = async (orderId: string) => {
    try {
      const details = await api.getOrderDetails(orderId);
      setSelectedDetails(details);
      setEditNotes(details.order.notes || '');
      setActionMsg(null);
    } catch (err) {
      setActionMsg({ type: 'error', text: err instanceof Error ? err.message : 'Unable to open order' });
    }
  };

  const handleSaveNotes = async () => {
    if (!selectedDetails) return;
    setSavingNotes(true);
    try {
      const res = await api.updateOrder(selectedDetails.order.orderId, { notes: editNotes });
      setActionMsg({ type: 'success', text: res.message });
      await loadOrders();
      await openOrder(selectedDetails.order.orderId);
    } catch (err) {
      setActionMsg({ type: 'error', text: err instanceof Error ? err.message : 'Failed to update notes' });
    } finally {
      setSavingNotes(false);
    }
  };

  const handleCancelOrder = async (orderId: string) => {
    setActionMsg(null);
    try {
      const res = await api.cancelOrder(orderId, 'Cancelled via Operations Console');
      setActionMsg({ type: 'success', text: res.message });
      await loadOrders();
      await openOrder(orderId);
      onRefreshCounts();
    } catch (err) {
      setActionMsg({ type: 'error', text: err instanceof Error ? err.message : 'Unable to cancel order' });
    }
  };

  const handleCreateCustomer = async () => {
    if (!custName || !custEmail || !custPhone || !custStreet || !custCity || !custState || !custZip) {
      setActionMsg({ type: 'error', text: 'Complete all customer fields before saving.' });
      return;
    }
    try {
      const res = await api.createCustomer({
        name: custName,
        email: custEmail,
        phone: custPhone,
        shippingAddress: {
          street: custStreet,
          city: custCity,
          state: custState,
          postalCode: custZip,
        },
      });
      setCustomers((prev) => [...prev, res.customer]);
      setNewCustomerId(res.customer.customerId);
      setShowNewCustomer(false);
      setCustName('');
      setCustEmail('');
      setCustPhone('');
      setCustStreet('');
      setCustCity('');
      setCustState('');
      setCustZip('');
      setActionMsg({ type: 'success', text: `Customer ${res.customer.name} created.` });
    } catch (err) {
      setActionMsg({ type: 'error', text: err instanceof Error ? err.message : 'Failed to create customer' });
    }
  };

  const handleCreateOrder = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCustomerId || !newProductId || newQuantity < 1) {
      setActionMsg({ type: 'error', text: 'Select customer, product, and valid quantity (>= 1).' });
      return;
    }
    setSubmitting(true);
    setActionMsg(null);
    try {
      const res = await api.createOrder({
        customerId: newCustomerId,
        items: [{ productId: newProductId, quantity: newQuantity }],
        warehouseId: newWarehouseId,
        paymentBehavior: newPaymentBehavior,
        notes: newNotes,
      });
      setShowCreateModal(false);
      setNewNotes('');
      await loadOrders();
      await openOrder(res.order.orderId);
      onRefreshCounts();
      if (res.duplicateDetected) {
        setActionMsg({
          type: 'warning',
          text: `Duplicate Guard triggered: ${res.order.orderId} matches recent order ${res.duplicateOfOrderId} and was held in exception state.`,
        });
      } else if (res.order.inventoryStatus === 'shortage') {
        setActionMsg({
          type: 'warning',
          text: `Order ${res.order.orderId} created with inventory shortage at ${newWarehouseId}; stockout exception queued.`,
        });
      } else {
        setActionMsg({ type: 'success', text: `Order ${res.order.orderId} created cleanly.` });
      }
    } catch (err) {
      setActionMsg({ type: 'error', text: err instanceof Error ? err.message : 'Order creation failed' });
    } finally {
      setSubmitting(false);
    }
  };

  const handleTransition = async (orderId: string, targetStatus: OrderStatus) => {
    setActionMsg(null);
    try {
      const res = await api.transitionOrder(orderId, targetStatus);
      setActionMsg({ type: 'success', text: res.message });
      await loadOrders();
      await openOrder(orderId);
      onRefreshCounts();
    } catch (err) {
      setActionMsg({ type: 'error', text: err instanceof Error ? err.message : 'Transition blocked' });
    }
  };

  return (
    <div className="space-y-5">
      {/* Toolbar */}
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 flex-1">
          <div className="relative w-full sm:w-64">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && loadOrders()}
              placeholder="Filter by ID, customer, SKU..."
              className="w-full pl-9 pr-3 py-1.5 text-sm border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
            />
          </div>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-1.5 text-sm border border-slate-200 rounded-md bg-white text-slate-700 focus:outline-none focus:border-blue-600"
          >
            <option value="all">All Statuses</option>
            <option value="pending">Pending</option>
            <option value="validated">Validated</option>
            <option value="processing">Processing</option>
            <option value="packed">Packed</option>
            <option value="shipped">Shipped</option>
            <option value="delivered">Delivered</option>
            <option value="exception">Exception</option>
            <option value="cancelled">Cancelled</option>
          </select>
          <button
            type="button"
            onClick={loadOrders}
            className="px-3 py-1.5 text-xs font-medium text-slate-700 border border-slate-200 rounded-md hover:bg-slate-50"
          >
            Apply Search
          </button>
        </div>

        <button
          type="button"
          onClick={() => setShowCreateModal(true)}
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 whitespace-nowrap shrink-0"
        >
          <Plus className="w-4 h-4" />
          <span>Create Order</span>
        </button>
      </div>

      {actionMsg && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center justify-between gap-3 ${
            actionMsg.type === 'error'
              ? 'bg-red-50 border-red-200 text-red-800'
              : actionMsg.type === 'warning'
              ? 'bg-amber-50 border-amber-200 text-amber-800'
              : 'bg-emerald-50 border-emerald-200 text-emerald-800'
          }`}
        >
          <span className="flex items-center gap-2">
            {actionMsg.type === 'success' ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
            {actionMsg.text}
          </span>
          <button type="button" onClick={() => setActionMsg(null)} className="p-0.5 hover:opacity-70">
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* Orders Table */}
      <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <th className="py-2.5 px-4">Order ID</th>
                <th className="py-2.5 px-4">Customer</th>
                <th className="py-2.5 px-4">Items</th>
                <th className="py-2.5 px-4 text-right">Amount</th>
                <th className="py-2.5 px-4">Payment</th>
                <th className="py-2.5 px-4">Inventory</th>
                <th className="py-2.5 px-4">Delivery</th>
                <th className="py-2.5 px-4">Order Status</th>
                <th className="py-2.5 px-4 text-right">Inspect</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading ? (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-slate-500">
                    Loading order records...
                  </td>
                </tr>
              ) : orders.length === 0 ? (
                <tr>
                  <td colSpan={9} className="py-8 text-center text-slate-500">
                    No orders match your filter criteria.
                  </td>
                </tr>
              ) : (
                orders.map((ord) => (
                  <tr key={ord.orderId} className="hover:bg-slate-50 transition-colors">
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900 whitespace-nowrap">
                      {ord.orderId}
                      {ord.duplicateOfOrderId && (
                        <div className="text-[10px] font-normal text-red-600">Dup of {ord.duplicateOfOrderId}</div>
                      )}
                    </td>
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-slate-900">{ord.customerName}</div>
                      <div className="text-[11px] text-slate-500 font-mono">{ord.customerId}</div>
                    </td>
                    <td className="py-2.5 px-4 text-slate-700">
                      {ord.products.map((p) => `${p.quantity}x ${p.sku}`).join(', ')}
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium text-slate-900">
                      {formatCurrency(ord.totalAmount)}
                    </td>
                    <td className="py-2.5 px-4">
                      <StatusTag status={ord.paymentStatus} />
                    </td>
                    <td className="py-2.5 px-4">
                      <StatusTag status={ord.inventoryStatus} />
                    </td>
                    <td className="py-2.5 px-4">
                      <StatusTag status={ord.deliveryStatus} />
                    </td>
                    <td className="py-2.5 px-4">
                      <StatusTag status={ord.orderStatus} />
                    </td>
                    <td className="py-2.5 px-4 text-right">
                      <button
                        type="button"
                        onClick={() => openOrder(ord.orderId)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 rounded"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>Details</span>
                      </button>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Order Details Slide-Over Drawer */}
      {selectedDetails && (
        <div className="fixed inset-0 z-50 flex justify-end">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setSelectedDetails(null)} />
          <div className="relative w-full max-w-2xl bg-white h-full overflow-y-auto shadow-xl border-l border-slate-200 z-10 p-6 space-y-6">
            <div className="flex items-start justify-between gap-4 border-b border-slate-200 pb-4">
              <div>
                <div className="flex items-center gap-2.5">
                  <h3 className="font-display text-lg font-semibold text-slate-900 font-mono">
                    {selectedDetails.order.orderId}
                  </h3>
                  <StatusTag status={selectedDetails.order.orderStatus} />
                </div>
                <div className="text-xs text-slate-500 mt-1 flex items-center gap-2">
                  <span>{selectedDetails.order.customerName}</span>
                  <span>·</span>
                  <span>Created {formatTimestamp(selectedDetails.order.createdAt)}</span>
                  {selectedDetails.order.assignedWarehouseId && (
                    <>
                      <span>·</span>
                      <span className="font-mono">{selectedDetails.order.assignedWarehouseId}</span>
                    </>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedDetails(null)}
                className="p-1.5 text-slate-500 hover:text-slate-900 rounded-md hover:bg-slate-100"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* State Transition & Admin Cancel Controls */}
            <div className="space-y-3">
              <div className="text-xs font-semibold text-slate-700">
                Validated State Transitions
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {(VALID_NEXT_TRANSITIONS[selectedDetails.order.orderStatus] || []).length === 0 ? (
                  <span className="text-xs text-slate-500">Order is in a terminal state ({selectedDetails.order.orderStatus}).</span>
                ) : (
                  VALID_NEXT_TRANSITIONS[selectedDetails.order.orderStatus].map((nextSt) => (
                    <button
                      key={nextSt}
                      type="button"
                      onClick={() => handleTransition(selectedDetails.order.orderId, nextSt)}
                      className="px-3 py-1.5 text-xs font-medium border border-slate-300 rounded-md bg-white hover:bg-slate-50 text-slate-800 capitalize"
                    >
                      Move to {nextSt}
                    </button>
                  ))
                )}
                {currentRole === 'admin' &&
                  selectedDetails.order.orderStatus !== 'delivered' &&
                  selectedDetails.order.orderStatus !== 'cancelled' && (
                    <button
                      type="button"
                      onClick={() => handleCancelOrder(selectedDetails.order.orderId)}
                      className="px-3 py-1.5 text-xs font-medium border border-red-300 rounded-md bg-red-50 hover:bg-red-100 text-red-700 ml-auto"
                    >
                      Cancel & Release Stock
                    </button>
                  )}
              </div>

              <div className="flex items-center gap-2 pt-1">
                <input
                  type="text"
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  placeholder="Add or update operational notes..."
                  className="flex-1 px-3 py-1.5 text-xs border border-slate-200 rounded-md focus:outline-none focus:border-blue-600"
                />
                <button
                  type="button"
                  onClick={handleSaveNotes}
                  disabled={savingNotes}
                  className="px-3 py-1.5 text-xs font-medium text-blue-700 bg-blue-50 border border-blue-200 rounded-md hover:bg-blue-100 disabled:opacity-60 whitespace-nowrap"
                >
                  {savingNotes ? 'Saving...' : 'Save Notes'}
                </button>
              </div>
            </div>

            {/* Customer & Products */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="border border-slate-200 rounded-md p-4">
                <div className="text-xs font-semibold text-slate-900 mb-2">Customer Information</div>
                {selectedDetails.customer ? (
                  <div className="text-xs text-slate-600 space-y-1">
                    <div className="font-medium text-slate-900">{selectedDetails.customer.name}</div>
                    <div>{selectedDetails.customer.email}</div>
                    <div>{selectedDetails.customer.phone}</div>
                    <div>
                      {selectedDetails.customer.shippingAddress.street},{' '}
                      {selectedDetails.customer.shippingAddress.city},{' '}
                      {selectedDetails.customer.shippingAddress.state}{' '}
                      {selectedDetails.customer.shippingAddress.postalCode}
                    </div>
                  </div>
                ) : (
                  <div className="text-xs text-slate-500">Customer record unavailable.</div>
                )}
              </div>

              <div className="border border-slate-200 rounded-md p-4">
                <div className="text-xs font-semibold text-slate-900 mb-2">Lifecycle State</div>
                <div className="space-y-2 text-xs">
                  <div className="flex justify-between items-center">
                    <span className="text-slate-500">Payment</span>
                    <StatusTag status={selectedDetails.order.paymentStatus} />
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-slate-500">Inventory</span>
                    <StatusTag status={selectedDetails.order.inventoryStatus} />
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-slate-500">Fulfilment</span>
                    <StatusTag status={selectedDetails.order.fulfilmentStatus} />
                  </div>
                  <div className="flex justify-between items-center">
                    <span className="text-slate-500">Delivery</span>
                    <StatusTag status={selectedDetails.order.deliveryStatus} />
                  </div>
                </div>
              </div>
            </div>

            {/* Line Items */}
            <div className="border border-slate-200 rounded-md overflow-hidden">
              <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-900">
                Line Items
              </div>
              <table className="w-full text-xs">
                <tbody className="divide-y divide-slate-100">
                  {selectedDetails.order.products.map((item) => (
                    <tr key={item.productId}>
                      <td className="py-2.5 px-4 font-medium text-slate-900">{item.productName}</td>
                      <td className="py-2.5 px-4 font-mono text-slate-500">{item.sku}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">x{item.quantity}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-medium">
                        {formatCurrency(item.unitPrice * item.quantity)}
                      </td>
                    </tr>
                  ))}
                  <tr className="bg-slate-50 font-semibold">
                    <td colSpan={3} className="py-2.5 px-4 text-right text-slate-700">
                      Order Total
                    </td>
                    <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-900">
                      {formatCurrency(selectedDetails.order.totalAmount)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Payment & Shipment Summary */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="border border-slate-200 rounded-md p-4">
                <div className="text-xs font-semibold text-slate-900 mb-2">Demo Payment Transactions</div>
                {selectedDetails.payments.length === 0 ? (
                  <div className="text-xs text-slate-500">No transactions recorded.</div>
                ) : (
                  <div className="space-y-2">
                    {selectedDetails.payments.map((p) => (
                      <div key={p.paymentId} className="text-xs border-b border-slate-100 pb-2 last:border-0 last:pb-0">
                        <div className="flex justify-between font-mono">
                          <span className="font-semibold text-slate-900">{p.paymentId}</span>
                          <span>{formatCurrency(p.amount)}</span>
                        </div>
                        <div className="text-slate-500 mt-0.5">
                          Demo {p.method.replace('_', ' ')} · {p.status} · {p.gatewayRef}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="border border-slate-200 rounded-md p-4">
                <div className="text-xs font-semibold text-slate-900 mb-2">Shipment Tracking</div>
                {selectedDetails.shipment ? (
                  <div className="text-xs space-y-1 text-slate-600">
                    <div className="font-mono font-semibold text-slate-900">
                      {selectedDetails.shipment.shipmentId} · {selectedDetails.shipment.trackingNumber}
                    </div>
                    <div>Carrier: {selectedDetails.shipment.carrier}</div>
                    <div>Warehouse: {selectedDetails.shipment.warehouseId}</div>
                    <div>ETA: {formatTimestamp(selectedDetails.shipment.estimatedDelivery)}</div>
                    {selectedDetails.shipment.failureReason && (
                      <div className="text-red-700 font-medium">{selectedDetails.shipment.failureReason}</div>
                    )}
                  </div>
                ) : (
                  <div className="text-xs text-slate-500">Not yet dispatched from warehouse.</div>
                )}
              </div>
            </div>

            {/* Order Lifecycle Timeline */}
            <div className="border border-slate-200 rounded-md p-4">
              <div className="text-xs font-semibold text-slate-900 mb-3">Order Lifecycle Timeline</div>
              <div className="space-y-3">
                {selectedDetails.order.timeline.map((ev) => (
                  <div key={ev.eventId} className="flex items-start justify-between gap-4 text-xs border-b border-slate-100 pb-2.5 last:border-0 last:pb-0">
                    <div>
                      <div className="font-medium text-slate-900">{ev.stage}</div>
                      <div className="text-slate-600 mt-0.5">{ev.summary}</div>
                      <div className="text-[11px] text-slate-400 mt-0.5">Actor: {ev.actor}</div>
                    </div>
                    <div className="font-mono text-[11px] text-slate-400 whitespace-nowrap shrink-0">
                      {formatTimestamp(ev.timestamp)}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Create Order Modal */}
      {showCreateModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setShowCreateModal(false)} />
          <form
            onSubmit={handleCreateOrder}
            className="relative bg-white border border-slate-200 rounded-md shadow-xl w-full max-w-lg z-10 p-6 space-y-4"
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="font-display text-base font-semibold text-slate-900">Create New Order</h3>
              <button type="button" onClick={() => setShowCreateModal(false)} className="text-slate-500 hover:text-slate-900">
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="space-y-3 text-sm">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="block text-xs font-medium text-slate-700">Customer</label>
                  <button
                    type="button"
                    onClick={() => setShowNewCustomer((v) => !v)}
                    className="text-xs font-medium text-blue-600 hover:underline"
                  >
                    {showNewCustomer ? 'Select Existing' : '+ New Customer'}
                  </button>
                </div>
                {showNewCustomer ? (
                  <div className="p-3 border border-slate-200 rounded-md bg-slate-50 space-y-2 text-xs">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        placeholder="Full name"
                        value={custName}
                        onChange={(e) => setCustName(e.target.value)}
                        className="px-2.5 py-1.5 border border-slate-200 rounded bg-white"
                      />
                      <input
                        type="email"
                        placeholder="Email"
                        value={custEmail}
                        onChange={(e) => setCustEmail(e.target.value)}
                        className="px-2.5 py-1.5 border border-slate-200 rounded bg-white"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        placeholder="Phone"
                        value={custPhone}
                        onChange={(e) => setCustPhone(e.target.value)}
                        className="px-2.5 py-1.5 border border-slate-200 rounded bg-white"
                      />
                      <input
                        type="text"
                        placeholder="Street address"
                        value={custStreet}
                        onChange={(e) => setCustStreet(e.target.value)}
                        className="px-2.5 py-1.5 border border-slate-200 rounded bg-white"
                      />
                    </div>
                    <div className="grid grid-cols-3 gap-2">
                      <input
                        type="text"
                        placeholder="City"
                        value={custCity}
                        onChange={(e) => setCustCity(e.target.value)}
                        className="px-2.5 py-1.5 border border-slate-200 rounded bg-white"
                      />
                      <input
                        type="text"
                        placeholder="State"
                        value={custState}
                        onChange={(e) => setCustState(e.target.value)}
                        className="px-2.5 py-1.5 border border-slate-200 rounded bg-white"
                      />
                      <input
                        type="text"
                        placeholder="Postal Code"
                        value={custZip}
                        onChange={(e) => setCustZip(e.target.value)}
                        className="px-2.5 py-1.5 border border-slate-200 rounded bg-white"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={handleCreateCustomer}
                      className="px-3 py-1.5 bg-slate-900 text-white rounded font-medium hover:bg-slate-800"
                    >
                      Save Customer Record
                    </button>
                  </div>
                ) : (
                  <select
                    value={newCustomerId}
                    onChange={(e) => setNewCustomerId(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-200 rounded-md text-sm bg-white"
                    required
                  >
                    {customers.map((c) => (
                      <option key={c.customerId} value={c.customerId}>
                        {c.name} ({c.customerId})
                      </option>
                    ))}
                  </select>
                )}
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div className="col-span-2">
                  <label className="block text-xs font-medium text-slate-700 mb-1">Product</label>
                  <select
                    value={newProductId}
                    onChange={(e) => setNewProductId(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-200 rounded-md text-sm bg-white"
                    required
                  >
                    {products.map((p) => (
                      <option key={p.productId} value={p.productId}>
                        {p.name} ({formatCurrency(p.unitPrice)})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Quantity</label>
                  <input
                    type="number"
                    min={1}
                    max={500}
                    value={newQuantity}
                    onChange={(e) => setNewQuantity(Number(e.target.value))}
                    className="w-full px-3 py-2 border border-slate-200 rounded-md text-sm font-mono"
                    required
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Primary Warehouse</label>
                  <select
                    value={newWarehouseId}
                    onChange={(e) => setNewWarehouseId(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-200 rounded-md text-sm bg-white"
                  >
                    <option value="WH-EAST">WH-EAST (Newark, NJ)</option>
                    <option value="WH-CENTRAL">WH-CENTRAL (Dallas, TX)</option>
                    <option value="WH-WEST">WH-WEST (Reno, NV)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-medium text-slate-700 mb-1">Demo Payment Simulation</label>
                  <select
                    value={newPaymentBehavior}
                    onChange={(e) => setNewPaymentBehavior(e.target.value as 'succeeded' | 'pending' | 'failed')}
                    className="w-full px-3 py-2 border border-slate-200 rounded-md text-sm bg-white"
                  >
                    <option value="succeeded">Demo Payment Succeeded</option>
                    <option value="pending">Demo Payment Pending</option>
                    <option value="failed">Demo Payment Failed</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">Operational Notes</label>
                <input
                  type="text"
                  value={newNotes}
                  onChange={(e) => setNewNotes(e.target.value)}
                  placeholder="Optional intake instructions"
                  className="w-full px-3 py-2 border border-slate-200 rounded-md text-sm"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2.5 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setShowCreateModal(false)}
                className="px-4 py-2 text-xs font-medium text-slate-700 border border-slate-300 rounded-md hover:bg-slate-50"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={submitting}
                className="px-4 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-60"
              >
                {submitting ? 'Submitting...' : 'Submit Order'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
