import { useEffect, useState } from 'react';
import { AlertTriangle, Boxes, CheckCircle2, Lock, Pencil, Plus, PlusCircle, X } from 'lucide-react';
import type { Order, Product, UserRole, Warehouse } from '../../../shared/types';
import type { InventoryCheckResult } from '../../../server/services/inventoryService';
import { api } from '../../services/api';
import { formatCurrency, StatusTag } from '../ui/StatusTag';

export function InventoryView({
  currentRole,
  onRefreshCounts,
}: {
  currentRole: UserRole;
  onRefreshCounts: () => void;
}) {
  const [summary, setSummary] = useState<InventoryCheckResult[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [filterLowStock, setFilterLowStock] = useState(false);

  const [reserveOrderId, setReserveOrderId] = useState('');
  const [reserveWarehouseId, setReserveWarehouseId] = useState('');
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

  const [showAddModal, setShowAddModal] = useState(false);
  const [newSku, setNewSku] = useState('');
  const [newName, setNewName] = useState('');
  const [newCategory, setNewCategory] = useState('Hardware');
  const [newPrice, setNewPrice] = useState(199);
  const [newThreshold, setNewThreshold] = useState(10);
  const [newReorderQty, setNewReorderQty] = useState(25);
  const [newInitialStock, setNewInitialStock] = useState(30);

  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [editPrice, setEditPrice] = useState(0);
  const [editThreshold, setEditThreshold] = useState(0);

  const load = async () => {
    setLoading(true);
    try {
      const [inv, ord] = await Promise.all([api.getInventory(), api.getOrders()]);
      setSummary(inv.summary);
      setWarehouses(inv.warehouses);
      const unallocated = ord.orders.filter(
        (o) => o.inventoryStatus !== 'allocated' && o.orderStatus !== 'cancelled'
      );
      setOrders(unallocated);
      if (unallocated.length > 0 && (!reserveOrderId || !unallocated.some((o) => o.orderId === reserveOrderId))) {
        setReserveOrderId(unallocated[0].orderId);
      } else if (unallocated.length === 0) {
        setReserveOrderId('');
      }
      if (inv.warehouses.length > 0 && !reserveWarehouseId) {
        setReserveWarehouseId(inv.warehouses[0].warehouseId);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const handleReserve = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reserveOrderId) return;
    setFeedback(null);
    try {
      const res = await api.reserveInventory(reserveOrderId, reserveWarehouseId);
      setFeedback({ ok: res.success, text: res.message });
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Reservation failed' });
    }
  };

  const handleRestock = async (productId: string, warehouseId: string, qty: number) => {
    setFeedback(null);
    try {
      const res = await api.restockInventory(productId, warehouseId, qty);
      setFeedback({ ok: res.success, text: res.message });
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Restock requires Admin role' });
    }
  };

  const handleCreateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    try {
      const res = await api.createProduct({
        sku: newSku.trim(),
        name: newName.trim(),
        category: newCategory.trim(),
        unitPrice: Number(newPrice),
        reorderThreshold: Number(newThreshold),
        reorderQuantity: Number(newReorderQty),
        initialStockPerWarehouse: Number(newInitialStock),
      });
      setShowAddModal(false);
      setNewSku('');
      setNewName('');
      setFeedback({
        ok: true,
        text: `Added SKU ${res.product.sku} across ${res.records.length} warehouses.`,
      });
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Failed to create product' });
    }
  };

  const handleUpdateProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProduct) return;
    setFeedback(null);
    try {
      const res = await api.updateProduct(editingProduct.productId, {
        unitPrice: Number(editPrice),
        reorderThreshold: Number(editThreshold),
      });
      setEditingProduct(null);
      setFeedback({
        ok: true,
        text: `Updated ${res.product.sku} price ($${res.product.unitPrice}) and threshold (${res.product.reorderThreshold}).`,
      });
      await load();
      onRefreshCounts();
    } catch (err) {
      setFeedback({ ok: false, text: err instanceof Error ? err.message : 'Failed to update product' });
    }
  };

  const visibleItems = filterLowStock ? summary.filter((s) => s.belowReorderThreshold) : summary;

  return (
    <div className="space-y-5">
      {/* Warehouse Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {warehouses.map((wh) => (
          <div key={wh.warehouseId} className="bg-white border border-slate-200 rounded-md p-4">
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono text-xs font-semibold text-slate-900">{wh.warehouseId}</span>
              <StatusTag status={wh.status} />
            </div>
            <div className="text-sm font-semibold text-slate-900 mt-1.5">{wh.name}</div>
            <div className="text-xs text-slate-500 mt-0.5">
              {wh.city}, {wh.state} · Cutoff {wh.carrierCutoffHour}:00 · Cap {wh.capacityUnits.toLocaleString()}
            </div>
          </div>
        ))}
      </div>

      {/* Atomic Reservation Console */}
      <div className="bg-white border border-slate-200 rounded-md p-4 flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <form onSubmit={handleReserve} className="flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Order to Allocate</label>
            <select
              value={reserveOrderId}
              onChange={(e) => setReserveOrderId(e.target.value)}
              className="px-3 py-1.5 text-sm border border-slate-200 rounded-md bg-white font-mono"
            >
              {orders.length === 0 ? (
                <option value="">No unallocated orders</option>
              ) : (
                orders.map((o) => (
                  <option key={o.orderId} value={o.orderId}>
                    {o.orderId} ({o.inventoryStatus})
                  </option>
                ))
              )}
            </select>
          </div>
          <div>
            <label className="block text-xs font-medium text-slate-700 mb-1">Target Warehouse</label>
            <select
              value={reserveWarehouseId}
              onChange={(e) => setReserveWarehouseId(e.target.value)}
              className="px-3 py-1.5 text-sm border border-slate-200 rounded-md bg-white font-mono"
            >
              {warehouses.map((w) => (
                <option key={w.warehouseId} value={w.warehouseId}>
                  {w.warehouseId} ({w.city})
                </option>
              ))}
            </select>
          </div>
          <button
            type="submit"
            disabled={!reserveOrderId}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-medium text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50 whitespace-nowrap"
          >
            <Lock className="w-3.5 h-3.5" />
            <span>Atomic Reserve Stock</span>
          </button>
        </form>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setFilterLowStock((f) => !f)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md border whitespace-nowrap ${
              filterLowStock
                ? 'bg-amber-50 text-amber-800 border-amber-300'
                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
            }`}
          >
            {filterLowStock ? 'Showing Low-Stock SKUs Only' : 'Filter Low-Stock & Alerts'}
          </button>
          {currentRole === 'admin' && (
            <button
              type="button"
              onClick={() => setShowAddModal(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-white bg-slate-900 rounded-md hover:bg-slate-800 whitespace-nowrap"
            >
              <Plus className="w-3.5 h-3.5" />
              <span>Add Product</span>
            </button>
          )}
        </div>
      </div>

      {feedback && (
        <div
          className={`p-3.5 rounded-md border text-xs flex items-center gap-2 ${
            feedback.ok ? 'bg-emerald-50 border-emerald-200 text-emerald-800' : 'bg-amber-50 border-amber-200 text-amber-800'
          }`}
        >
          {feedback.ok ? <CheckCircle2 className="w-4 h-4 shrink-0" /> : <AlertTriangle className="w-4 h-4 shrink-0" />}
          <span>{feedback.text}</span>
        </div>
      )}

      {/* Multi-Warehouse Product Catalogue Matrix */}
      <div className="bg-white border border-slate-200 rounded-md overflow-hidden">
        <div className="px-4 py-3 border-b border-slate-200 flex items-center gap-2">
          <Boxes className="w-4 h-4 text-slate-600" />
          <h3 className="text-sm font-semibold text-slate-900">Product Catalogue & Warehouse Allocation</h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-[11px] font-semibold text-slate-500 uppercase tracking-wider">
                <th className="py-2.5 px-4">SKU / Product</th>
                <th className="py-2.5 px-4 text-right">Unit Price</th>
                <th className="py-2.5 px-4 text-right">Total</th>
                <th className="py-2.5 px-4 text-right">Reserved</th>
                <th className="py-2.5 px-4 text-right">Available</th>
                <th className="py-2.5 px-4">WH-EAST</th>
                <th className="py-2.5 px-4">WH-CENTRAL</th>
                <th className="py-2.5 px-4">WH-WEST</th>
                <th className="py-2.5 px-4">Reorder Status</th>
                {currentRole === 'admin' && <th className="py-2.5 px-4 text-right">Edit</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs">
              {loading ? (
                <tr>
                  <td colSpan={currentRole === 'admin' ? 10 : 9} className="py-8 text-center text-slate-500">
                    Loading inventory matrix...
                  </td>
                </tr>
              ) : (
                visibleItems.map((item) => {
                  const east = item.warehouses.find((w) => w.warehouseId === 'WH-EAST');
                  const central = item.warehouses.find((w) => w.warehouseId === 'WH-CENTRAL');
                  const west = item.warehouses.find((w) => w.warehouseId === 'WH-WEST');

                  return (
                    <tr key={item.product.productId} className="hover:bg-slate-50">
                      <td className="py-2.5 px-4">
                        <div className="font-medium text-slate-900">{item.product.name}</div>
                        <div className="text-[11px] font-mono text-slate-500">
                          {item.product.sku} · {item.product.category}
                        </div>
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">
                        {formatCurrency(item.product.unitPrice)}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums">{item.totalAcrossWarehouses}</td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums text-slate-600">
                        {item.reservedAcrossWarehouses}
                      </td>
                      <td className="py-2.5 px-4 text-right font-mono tabular-nums font-semibold text-slate-900">
                        {item.availableAcrossWarehouses}
                      </td>
                      {[east, central, west].map((wh, i) => (
                        <td key={i} className="py-2.5 px-4 font-mono tabular-nums">
                          {wh ? (
                            <div className="flex items-center gap-1.5">
                              <span className={wh.belowThreshold ? 'text-red-600 font-semibold' : 'text-slate-800'}>
                                {wh.availableQuantity}
                              </span>
                              <span className="text-slate-400 text-[11px]">/ {wh.totalQuantity}</span>
                              {wh.belowThreshold && (
                                <button
                                  type="button"
                                  onClick={() => handleRestock(item.product.productId, wh.warehouseId, item.product.reorderQuantity)}
                                  title={`Restock +${item.product.reorderQuantity} (Admin)`}
                                  className="text-blue-600 hover:text-blue-800"
                                >
                                  <PlusCircle className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </div>
                          ) : (
                            '—'
                          )}
                        </td>
                      ))}
                      <td className="py-2.5 px-4">
                        {item.belowReorderThreshold ? (
                          <StatusTag status="shortage" label={`Reorder +${item.recommendedReorderQty}`} />
                        ) : (
                          <StatusTag status="allocated" label="Healthy" />
                        )}
                      </td>
                      {currentRole === 'admin' && (
                        <td className="py-2.5 px-4 text-right">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingProduct(item.product);
                              setEditPrice(item.product.unitPrice);
                              setEditThreshold(item.product.reorderThreshold);
                            }}
                            className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-100 rounded"
                          >
                            <Pencil className="w-3 h-3" />
                            <span>Edit</span>
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Add Product Modal */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setShowAddModal(false)} />
          <form
            onSubmit={handleCreateProduct}
            className="relative bg-white border border-slate-200 rounded-md shadow-xl w-full max-w-md z-10 p-6 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="font-display text-sm font-semibold text-slate-900">Add Product to Catalogue</h3>
              <button type="button" onClick={() => setShowAddModal(false)} className="text-slate-500 hover:text-slate-900">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 mb-1">SKU</label>
                <input
                  type="text"
                  required
                  value={newSku}
                  onChange={(e) => setNewSku(e.target.value)}
                  placeholder="OP-NEW-01"
                  className="w-full px-3 py-1.5 border border-slate-200 rounded font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Category</label>
                <input
                  type="text"
                  required
                  value={newCategory}
                  onChange={(e) => setNewCategory(e.target.value)}
                  className="w-full px-3 py-1.5 border border-slate-200 rounded"
                />
              </div>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Product Name</label>
              <input
                type="text"
                required
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder="Enterprise Telemetry Hub"
                className="w-full px-3 py-1.5 border border-slate-200 rounded"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Unit Price ($)</label>
                <input
                  type="number"
                  min={1}
                  required
                  value={newPrice}
                  onChange={(e) => setNewPrice(Number(e.target.value))}
                  className="w-full px-3 py-1.5 border border-slate-200 rounded font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Initial Stock / Hub</label>
                <input
                  type="number"
                  min={0}
                  required
                  value={newInitialStock}
                  onChange={(e) => setNewInitialStock(Number(e.target.value))}
                  className="w-full px-3 py-1.5 border border-slate-200 rounded font-mono"
                />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-medium text-slate-700 mb-1">Reorder Threshold</label>
                <input
                  type="number"
                  min={1}
                  required
                  value={newThreshold}
                  onChange={(e) => setNewThreshold(Number(e.target.value))}
                  className="w-full px-3 py-1.5 border border-slate-200 rounded font-mono"
                />
              </div>
              <div>
                <label className="block font-medium text-slate-700 mb-1">Reorder Batch Qty</label>
                <input
                  type="number"
                  min={1}
                  required
                  value={newReorderQty}
                  onChange={(e) => setNewReorderQty(Number(e.target.value))}
                  className="w-full px-3 py-1.5 border border-slate-200 rounded font-mono"
                />
              </div>
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="px-3.5 py-1.5 border border-slate-300 rounded text-slate-700"
              >
                Cancel
              </button>
              <button type="submit" className="px-3.5 py-1.5 bg-blue-600 text-white rounded font-medium hover:bg-blue-700">
                Create Product
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Edit Product Modal */}
      {editingProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="fixed inset-0 bg-slate-900/40" onClick={() => setEditingProduct(null)} />
          <form
            onSubmit={handleUpdateProduct}
            className="relative bg-white border border-slate-200 rounded-md shadow-xl w-full max-w-sm z-10 p-5 space-y-4 text-xs"
          >
            <div className="flex items-center justify-between border-b border-slate-200 pb-3">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                Edit {editingProduct.sku}
              </h3>
              <button type="button" onClick={() => setEditingProduct(null)} className="text-slate-500">
                <X className="w-4 h-4" />
              </button>
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Unit Price ($)</label>
              <input
                type="number"
                min={1}
                required
                value={editPrice}
                onChange={(e) => setEditPrice(Number(e.target.value))}
                className="w-full px-3 py-1.5 border border-slate-200 rounded font-mono"
              />
            </div>
            <div>
              <label className="block font-medium text-slate-700 mb-1">Reorder Threshold</label>
              <input
                type="number"
                min={1}
                required
                value={editThreshold}
                onChange={(e) => setEditThreshold(Number(e.target.value))}
                className="w-full px-3 py-1.5 border border-slate-200 rounded font-mono"
              />
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-200">
              <button type="button" onClick={() => setEditingProduct(null)} className="px-3 py-1.5 border border-slate-300 rounded">
                Cancel
              </button>
              <button type="submit" className="px-3.5 py-1.5 bg-blue-600 text-white rounded font-medium hover:bg-blue-700">
                Save Changes
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}

