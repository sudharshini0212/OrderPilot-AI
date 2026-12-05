import { useEffect, useState } from 'react';
import { BellRing, CheckCircle2, Send, Truck } from 'lucide-react';
import type { Order, Shipment } from '../../../shared/types';
import { api } from '../../services/api';
import { formatTimestamp, StatusTag } from '../ui/StatusTag';

export function FulfilmentView({ onRefreshCounts }: { onRefreshCounts: () => void }) {
  const [shipments, setShipments] = useState<Shipment[]>([]);
  const [readyOrders, setReadyOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedOrderId, setSelectedOrderId] = useState('');
  const [carrier, setCarrier] = useState('FedEx Priority Freight');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const load = async () => {
    setLoading(true);
    try {
      const [shpRes, ordRes] = await Promise.all([api.getShipments(), api.getOrders()]);
      setShipments(shpRes.shipments);
      const ready = ordRes.orders.filter(
        (o) =>
          o.paymentStatus === 'verified' &&
          (o.inventoryStatus === 'allocated' || o.inventoryStatus === 'reassigned') &&
          o.fulfilmentStatus !== 'dispatched' &&
          o.orderStatus !== 'cancelled'
      );
      setReadyOrders(ready);
      if (ready.length > 0 && !selectedOrderId) {
        setSelectedOrderId(ready[0].orderId);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleDispatch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedOrderId) return;
    setFeedback(null);
    try {
      const res = await api.createShipment(selectedOrderId, undefined, carrier);
      setFeedback({ ok: res.success, text: res.message });
      setSelectedOrderId('');
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Dispatch failed' });
    }
  };

  const handleNotifyCustomer = async (orderId: string) => {
    setFeedback(null);
    try {
      const res = await api.sendCustomerNotice(orderId);
      setFeedback({ ok: res.success, text: res.message });
      await load();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Notification failed' });
    }
  };

  const handleUpdateStatus = async (
    shipmentId: string,
    status: 'in_transit' | 'delayed' | 'failed_delivery' | 'delivered'
  ) => {
    setFeedback(null);
    try {
      const res = await api.updateShipmentStatus(shipmentId, {
        status,
        delayHours: status === 'delayed' ? 18 : 0,
      });
      setFeedback({ ok: res.success, text: res.message });
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Status update failed' });
    }
  };

  return (
    <div className="space-y-5">
      {/* Create Shipment Bar */}
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div>
          <div className="flex items-center gap-2">
            <Truck className="w-4 h-4 text-blue-600" />
            <h2 className="text-sm font-semibold text-slate-900">Warehouse Fulfilment & Delivery Tracking</h2>
          </div>
          <p className="text-xs text-slate-600 mt-0.5">
            Simulated warehouse dispatch, carrier SLA monitoring, delayed/failed delivery detection, and customer notices.
          </p>
        </div>

        <form onSubmit={handleDispatch} className="flex flex-wrap items-end gap-2.5">
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">Orders Ready for Dispatch</label>
            <select
              value={selectedOrderId}
              onChange={(e) => setSelectedOrderId(e.target.value)}
              className="px-3 py-1.5 text-xs border border-slate-200 rounded-md bg-white font-mono"
            >
              {readyOrders.length === 0 ? (
                <option value="">No orders awaiting dispatch</option>
              ) : (
                readyOrders.map((o) => (
                  <option key={o.orderId} value={o.orderId}>
                    {o.orderId} ({o.assignedWarehouseId || 'WH-EAST'})
                  </option>
                ))
              )}
            </select>
          </div>
          <div>
            <label className="block text-[11px] font-medium text-slate-600 mb-1">Carrier</label>
            <select
              value={carrier}
              onChange={(e) => setCarrier(e.target.value)}
              className="px-3 py-1.5 text-xs border border-slate-200 rounded-md bg-white"
            >
              <option value="FedEx Priority Freight">FedEx Priority Freight</option>
              <option value="UPS Supply Chain">UPS Supply Chain</option>
              <option value="DHL Express Commercial">DHL Express Commercial</option>
            </select>
          </div>
          <button
            type="submit"
            disabled={!selectedOrderId}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
          >
            <Send className="w-3.5 h-3.5" />
            <span>Create Shipment</span>
          </button>
        </form>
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

      {/* Shipments Table */}
      <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <th className="py-2.5 px-4">Shipment ID</th>
                <th className="py-2.5 px-4">Order</th>
                <th className="py-2.5 px-4">Warehouse</th>
                <th className="py-2.5 px-4">Carrier & Tracking</th>
                <th className="py-2.5 px-4">Delivery Status</th>
                <th className="py-2.5 px-4">ETA / Delay</th>
                <th className="py-2.5 px-4">Customer Notice</th>
                <th className="py-2.5 px-4 text-right">Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading ? (
                <tr>
                  <td colSpan={8} className="py-8 text-center text-slate-500">
                    Loading shipments...
                  </td>
                </tr>
              ) : (
                shipments.map((s) => (
                  <tr key={s.shipmentId} className="hover:bg-slate-50">
                    <td className="py-2.5 px-4 font-mono font-semibold text-slate-900">{s.shipmentId}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-800">{s.orderId}</td>
                    <td className="py-2.5 px-4 font-mono text-slate-600">{s.warehouseId}</td>
                    <td className="py-2.5 px-4">
                      <div className="font-medium text-slate-900">{s.carrier}</div>
                      <div className="font-mono text-[11px] text-slate-500">{s.trackingNumber}</div>
                    </td>
                    <td className="py-2.5 px-4">
                      <StatusTag status={s.status} />
                      {s.failureReason && (
                        <div className="text-[11px] text-red-700 mt-1 max-w-xs">{s.failureReason}</div>
                      )}
                    </td>
                    <td className="py-2.5 px-4 font-mono tabular-nums">
                      <div className="text-slate-700">{formatTimestamp(s.estimatedDelivery)}</div>
                      {s.delayHours > 0 && (
                        <div className="text-[11px] text-amber-700 font-semibold">+{s.delayHours}h SLA delay</div>
                      )}
                    </td>
                    <td className="py-2.5 px-4">
                      {s.customerNotified ? (
                        <span className="text-emerald-700 font-medium">Notified (Simulated)</span>
                      ) : (
                        <span className="text-slate-400">Pending notice</span>
                      )}
                    </td>
                    <td className="py-2.5 px-4 text-right whitespace-nowrap space-x-1.5">
                      {s.status !== 'delivered' && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleUpdateStatus(s.shipmentId, 'delivered')}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 rounded hover:bg-emerald-100"
                          >
                            <span>Mark Delivered</span>
                          </button>
                          {s.status !== 'delayed' && (
                            <button
                              type="button"
                              onClick={() => handleUpdateStatus(s.shipmentId, 'delayed')}
                              className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-amber-800 bg-amber-50 border border-amber-200 rounded hover:bg-amber-100"
                            >
                              <span>Flag Delay</span>
                            </button>
                          )}
                        </>
                      )}
                      <button
                        type="button"
                        onClick={() => handleNotifyCustomer(s.orderId)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded hover:bg-slate-50 whitespace-nowrap"
                      >
                        <BellRing className="w-3.5 h-3.5" />
                        <span>Send Notice</span>
                      </button>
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
