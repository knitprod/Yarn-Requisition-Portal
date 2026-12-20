import { useState } from 'react';
import { X, AlertCircle, Trash2, Save, ShieldAlert } from 'lucide-react';
import { extractSupabaseError, requireSupabase } from '../lib/supabase';
import {
  RETURN_REASONS,
  type AppUser,
  type RequisitionRow,
  type RequisitionStatus,
  type ReturnRow,
  type ReturnStatus,
  type StockSummaryRow,
} from '../types';

export type SuperAdminEditTarget =
  | { kind: 'requisition'; row: RequisitionRow }
  | { kind: 'return'; row: ReturnRow }
  | { kind: 'stock'; row: StockSummaryRow; hasReturnReceivedCol: boolean };

interface SuperAdminEditModalProps {
  target: SuperAdminEditTarget;
  currentUser: AppUser;
  onClose: () => void;
  onSaved: (
    kind: 'requisition' | 'return' | 'stock',
    updatedRow: RequisitionRow | ReturnRow | StockSummaryRow
  ) => void;
  onDeleted: (kind: 'requisition' | 'return' | 'stock', id: number) => void;
}

const REQ_STATUSES: RequisitionStatus[] = ['Pending Approval', 'Approved', 'Issued', 'Rejected'];
const RTN_STATUSES: ReturnStatus[] = ['Pending Receipt', 'Received'];

function parseNum(value: string, fallback = 0): number {
  const n = Number.parseFloat(value);
  return Number.isFinite(n) ? Math.round(n * 100) / 100 : fallback;
}

export function SuperAdminEditModal({
  target,
  currentUser,
  onClose,
  onSaved,
  onDeleted,
}: SuperAdminEditModalProps) {
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Requisition form state
  const [reqForm, setReqForm] = useState(() => {
    const r = target.kind === 'requisition' ? target.row : null;
    return {
      allocated_order_wa: r?.allocated_order_wa ?? '',
      physical_count: r?.physical_count ?? '',
      physical_lot: r?.physical_lot ?? '',
      spinner: r?.spinner ?? '',
      fabric_type: r?.fabric_type ?? '',
      assigned_unit: r?.assigned_unit ?? '',
      required_qty: r ? String(r.required_qty) : '0',
      issued_qty: r ? String(r.issued_qty) : '0',
      status: (r?.status ?? 'Pending Approval') as RequisitionStatus,
      approved_by: r?.approved_by ?? '',
      issued_by: r?.issued_by ?? '',
      issued_date: r?.issued_date ?? '',
      notes: r?.notes ?? '',
    };
  });

  // Return form state
  const [rtnForm, setRtnForm] = useState(() => {
    const r = target.kind === 'return' ? target.row : null;
    return {
      allocated_order_wa: r?.allocated_order_wa ?? '',
      physical_count: r?.physical_count ?? '',
      physical_lot: r?.physical_lot ?? '',
      spinner: r?.spinner ?? '',
      fabric_type: r?.fabric_type ?? '',
      assigned_unit: r?.assigned_unit ?? '',
      return_qty: r ? String(r.return_qty) : '0',
      received_qty: r ? String(r.received_qty) : '0',
      reason: r?.reason ?? RETURN_REASONS[0],
      status: (r?.status ?? 'Pending Receipt') as ReturnStatus,
      received_by: r?.received_by ?? '',
      received_date: r?.received_date ?? '',
      notes: r?.notes ?? '',
    };
  });

  // Stock summary form state
  const [stockForm, setStockForm] = useState(() => {
    const s = target.kind === 'stock' ? target.row : null;
    return {
      allocated_order_wa: s?.allocated_order_wa ?? '',
      physical_count: s?.physical_count ?? '',
      physical_lot: s?.physical_lot ?? '',
      spinner: s?.spinner ?? '',
      order_status: s?.order_status ?? '',
      shipment_closed: s?.shipment_closed ?? '',
      issued_qty: s ? String(s.issued_qty) : '0',
      excess_issue: s ? String(s.excess_issue) : '0',
      return_received_qty: s ? String(s.return_received_qty ?? 0) : '0',
      stock_qty: s ? String(s.stock_qty) : '0',
    };
  });

  const heading =
    target.kind === 'requisition'
      ? `Edit Requisition: ${target.row.challan_no}`
      : target.kind === 'return'
      ? `Edit Return Entry: ${target.row.return_no}`
      : `Edit Stock Row #${target.row.id}`;

  const subHeading =
    target.kind === 'requisition'
      ? `Line ${target.row.line_no ?? 1} · ${target.row.created_date} · ${target.row.requester_name}`
      : target.kind === 'return'
      ? `Line ${target.row.line_no ?? 1} · ${target.row.return_date} · ${target.row.returned_by}`
      : `Upload Date: ${target.row.upload_date} · Order: ${target.row.allocated_order_wa}`;

  async function handleSave(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSaving(true);

    try {
      const client = requireSupabase();

      if (target.kind === 'requisition') {
        const reqQty = parseNum(reqForm.required_qty);
        const issQty = parseNum(reqForm.issued_qty);
        if (!reqForm.allocated_order_wa.trim()) {
          throw new Error('Order Number (WA) is required.');
        }
        if (reqQty < 0 || issQty < 0) {
          throw new Error('Quantities cannot be negative.');
        }
        const payload = {
          allocated_order_wa: reqForm.allocated_order_wa.trim(),
          physical_count: reqForm.physical_count.trim(),
          physical_lot: reqForm.physical_lot.trim(),
          spinner: reqForm.spinner.trim(),
          fabric_type: reqForm.fabric_type.trim(),
          assigned_unit: reqForm.assigned_unit.trim(),
          required_qty: reqQty,
          issued_qty: issQty,
          status: reqForm.status,
          approved_by: reqForm.approved_by.trim(),
          issued_by: reqForm.issued_by.trim(),
          issued_date: reqForm.issued_date.trim() || null,
          notes: reqForm.notes.trim(),
        };
        const { data, error: updErr } = await client
          .from('requisitions')
          .update(payload)
          .eq('id', target.row.id)
          .select('*')
          .single();
        if (updErr) throw updErr;

        await client.from('audit_log').insert({
          action: 'Requisition Edited (Super Admin)',
          actor: currentUser.user_name,
          reference: target.row.challan_no,
          details: `Row #${target.row.id} | Order: ${payload.allocated_order_wa} | Status: ${target.row.status} -> ${payload.status} | Req: ${target.row.required_qty} -> ${payload.required_qty} | Issued: ${target.row.issued_qty} -> ${payload.issued_qty}`,
        });

        onSaved('requisition', data as RequisitionRow);
      } else if (target.kind === 'return') {
        const rtnQty = parseNum(rtnForm.return_qty);
        const rcvQty = parseNum(rtnForm.received_qty);
        if (!rtnForm.allocated_order_wa.trim()) {
          throw new Error('Order Number (WA) is required.');
        }
        if (rtnQty < 0 || rcvQty < 0) {
          throw new Error('Quantities cannot be negative.');
        }
        const payload = {
          allocated_order_wa: rtnForm.allocated_order_wa.trim(),
          physical_count: rtnForm.physical_count.trim(),
          physical_lot: rtnForm.physical_lot.trim(),
          spinner: rtnForm.spinner.trim(),
          fabric_type: rtnForm.fabric_type.trim(),
          assigned_unit: rtnForm.assigned_unit.trim(),
          return_qty: rtnQty,
          received_qty: rcvQty,
          reason: rtnForm.reason.trim(),
          status: rtnForm.status,
          received_by: rtnForm.received_by.trim(),
          received_date: rtnForm.received_date.trim() || null,
          notes: rtnForm.notes.trim(),
        };
        const { data, error: updErr } = await client
          .from('returns')
          .update(payload)
          .eq('id', target.row.id)
          .select('*')
          .single();
        if (updErr) throw updErr;

        await client.from('audit_log').insert({
          action: 'Return Entry Edited (Super Admin)',
          actor: currentUser.user_name,
          reference: target.row.return_no,
          details: `Row #${target.row.id} | Order: ${payload.allocated_order_wa} | Status: ${target.row.status} -> ${payload.status} | Return: ${target.row.return_qty} -> ${payload.return_qty} | Received: ${target.row.received_qty} -> ${payload.received_qty}`,
        });

        onSaved('return', data as ReturnRow);
      } else {
        if (!stockForm.allocated_order_wa.trim()) {
          throw new Error('Order Number (WA) is required.');
        }
        const payload: Record<string, unknown> = {
          allocated_order_wa: stockForm.allocated_order_wa.trim(),
          physical_count: stockForm.physical_count.trim(),
          physical_lot: stockForm.physical_lot.trim(),
          spinner: stockForm.spinner.trim(),
          order_status: stockForm.order_status.trim(),
          shipment_closed: stockForm.shipment_closed.trim(),
          issued_qty: parseNum(stockForm.issued_qty),
          excess_issue: parseNum(stockForm.excess_issue),
          stock_qty: parseNum(stockForm.stock_qty),
        };
        if (target.hasReturnReceivedCol) {
          payload.return_received_qty = parseNum(stockForm.return_received_qty);
        }
        const selectCols = target.hasReturnReceivedCol
          ? 'id, upload_date, allocated_order_wa, spinner, physical_lot, physical_count, order_status, shipment_closed, issued_qty, excess_issue, return_received_qty, stock_qty, created_at'
          : 'id, upload_date, allocated_order_wa, spinner, physical_lot, physical_count, order_status, shipment_closed, issued_qty, excess_issue, stock_qty, created_at';

        const { data, error: updErr } = await client
          .from('stock_summary')
          .update(payload)
          .eq('id', target.row.id)
          .select(selectCols)
          .single();
        if (updErr) throw updErr;

        await client.from('audit_log').insert({
          action: 'Stock Row Edited (Super Admin)',
          actor: currentUser.user_name,
          reference: `${target.row.upload_date} #${target.row.id}`,
          details: `Order: ${String(payload.allocated_order_wa)} | Count: ${String(payload.physical_count)} | Lot: ${String(payload.physical_lot)} | Issued: ${target.row.issued_qty} -> ${String(payload.issued_qty)} | Excess: ${target.row.excess_issue} -> ${String(payload.excess_issue)} | Stock: ${target.row.stock_qty} -> ${String(payload.stock_qty)}${target.hasReturnReceivedCol ? ` | Return Recv: ${target.row.return_received_qty ?? 0} -> ${String(payload.return_received_qty)}` : ''}`,
        });

        onSaved('stock', data as unknown as StockSummaryRow);
      }

      onClose();
    } catch (err) {
      setError(extractSupabaseError(err, 'Failed to save changes.'));
    } finally {
      setSaving(false);
    }
  }

  async function handleDelete() {
    setError(null);
    setDeleting(true);
    try {
      const client = requireSupabase();

      if (target.kind === 'requisition') {
        const { error: delErr } = await client
          .from('requisitions')
          .delete()
          .eq('id', target.row.id);
        if (delErr) throw delErr;

        await client.from('audit_log').insert({
          action: 'Requisition Deleted (Super Admin)',
          actor: currentUser.user_name,
          reference: target.row.challan_no,
          details: `Deleted Row #${target.row.id} | Order: ${target.row.allocated_order_wa} | ${target.row.physical_count} · ${target.row.physical_lot} | Status: ${target.row.status} | Req Qty: ${target.row.required_qty} | Issued Qty: ${target.row.issued_qty}`,
        });

        onDeleted('requisition', target.row.id);
      } else if (target.kind === 'return') {
        const { error: delErr } = await client
          .from('returns')
          .delete()
          .eq('id', target.row.id);
        if (delErr) throw delErr;

        await client.from('audit_log').insert({
          action: 'Return Entry Deleted (Super Admin)',
          actor: currentUser.user_name,
          reference: target.row.return_no,
          details: `Deleted Row #${target.row.id} | Order: ${target.row.allocated_order_wa} | Status: ${target.row.status} | Return Qty: ${target.row.return_qty} | Received Qty: ${target.row.received_qty}`,
        });

        onDeleted('return', target.row.id);
      } else {
        const { error: delErr } = await client
          .from('stock_summary')
          .delete()
          .eq('id', target.row.id);
        if (delErr) throw delErr;

        await client.from('audit_log').insert({
          action: 'Stock Row Deleted (Super Admin)',
          actor: currentUser.user_name,
          reference: `${target.row.upload_date} #${target.row.id}`,
          details: `Deleted Order: ${target.row.allocated_order_wa} | ${target.row.physical_count} · ${target.row.physical_lot} | Spinner: ${target.row.spinner} | Stock Qty: ${target.row.stock_qty}`,
        });

        onDeleted('stock', target.row.id);
      }

      onClose();
    } catch (err) {
      setError(extractSupabaseError(err, 'Failed to delete record.'));
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={heading}
    >
      <div className="w-full max-w-2xl overflow-hidden rounded-lg border border-[#CBD5E1] bg-white shadow-xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-[#E2E8F0] bg-[#F8FAFC] px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 text-[#B45309]" />
              <h2 className="truncate text-sm font-semibold text-[#0F172A]">{heading}</h2>
            </div>
            <p className="mt-0.5 font-mono text-[11px] text-[#64748B]">{subHeading}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close modal"
            className="rounded p-1 text-[#64748B] hover:bg-[#E2E8F0] hover:text-[#0F172A]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSave} className="max-h-[80vh] overflow-y-auto p-5 space-y-4">
          <div className="rounded-md border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2 text-[11px] text-[#92400E]">
            Super Admin override: changes apply directly to this database record and are recorded in the Audit Log.
          </div>

          {error && (
            <div className="flex items-start gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-xs text-[#991B1B]">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{error}</span>
            </div>
          )}

          {target.kind === 'requisition' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Order Number (WA)" required>
                <input
                  type="text"
                  required
                  value={reqForm.allocated_order_wa}
                  onChange={(e) => setReqForm((p) => ({ ...p, allocated_order_wa: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <Field label="Status">
                <select
                  value={reqForm.status}
                  onChange={(e) => setReqForm((p) => ({ ...p, status: e.target.value as RequisitionStatus }))}
                  className={INPUT_BASE}
                >
                  {REQ_STATUSES.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </Field>
              <Field label="Yarn Count">
                <input
                  type="text"
                  value={reqForm.physical_count}
                  onChange={(e) => setReqForm((p) => ({ ...p, physical_count: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <Field label="Yarn Lot">
                <input
                  type="text"
                  value={reqForm.physical_lot}
                  onChange={(e) => setReqForm((p) => ({ ...p, physical_lot: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <Field label="Spinner">
                <input
                  type="text"
                  value={reqForm.spinner}
                  onChange={(e) => setReqForm((p) => ({ ...p, spinner: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Fabric Type">
                <input
                  type="text"
                  value={reqForm.fabric_type}
                  onChange={(e) => setReqForm((p) => ({ ...p, fabric_type: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Assigned Unit">
                <input
                  type="text"
                  value={reqForm.assigned_unit}
                  onChange={(e) => setReqForm((p) => ({ ...p, assigned_unit: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Approved By">
                <input
                  type="text"
                  value={reqForm.approved_by}
                  onChange={(e) => setReqForm((p) => ({ ...p, approved_by: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Required Qty (kg)">
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={reqForm.required_qty}
                  onChange={(e) => setReqForm((p) => ({ ...p, required_qty: e.target.value }))}
                  className={`${INPUT_MONO} text-right tabular-nums`}
                />
              </Field>
              <Field label="Issued Qty (kg)">
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={reqForm.issued_qty}
                  onChange={(e) => setReqForm((p) => ({ ...p, issued_qty: e.target.value }))}
                  className={`${INPUT_MONO} text-right tabular-nums`}
                />
              </Field>
              <Field label="Issued By">
                <input
                  type="text"
                  value={reqForm.issued_by}
                  onChange={(e) => setReqForm((p) => ({ ...p, issued_by: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Issued Date">
                <input
                  type="date"
                  value={reqForm.issued_date}
                  onChange={(e) => setReqForm((p) => ({ ...p, issued_date: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <div className="sm:col-span-2">
                <Field label="Notes">
                  <textarea
                    rows={2}
                    value={reqForm.notes}
                    onChange={(e) => setReqForm((p) => ({ ...p, notes: e.target.value }))}
                    className={INPUT_BASE}
                  />
                </Field>
              </div>
            </div>
          )}

          {target.kind === 'return' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Order Number (WA)" required>
                <input
                  type="text"
                  required
                  value={rtnForm.allocated_order_wa}
                  onChange={(e) => setRtnForm((p) => ({ ...p, allocated_order_wa: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <Field label="Status">
                <select
                  value={rtnForm.status}
                  onChange={(e) => setRtnForm((p) => ({ ...p, status: e.target.value as ReturnStatus }))}
                  className={INPUT_BASE}
                >
                  {RTN_STATUSES.map((s) => (
                    <option key={s} value={s}>{s}</option>
                  ))}
                </select>
              </Field>
              <Field label="Yarn Count">
                <input
                  type="text"
                  value={rtnForm.physical_count}
                  onChange={(e) => setRtnForm((p) => ({ ...p, physical_count: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <Field label="Yarn Lot">
                <input
                  type="text"
                  value={rtnForm.physical_lot}
                  onChange={(e) => setRtnForm((p) => ({ ...p, physical_lot: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <Field label="Spinner">
                <input
                  type="text"
                  value={rtnForm.spinner}
                  onChange={(e) => setRtnForm((p) => ({ ...p, spinner: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Fabric Type">
                <input
                  type="text"
                  value={rtnForm.fabric_type}
                  onChange={(e) => setRtnForm((p) => ({ ...p, fabric_type: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Assigned Unit">
                <input
                  type="text"
                  value={rtnForm.assigned_unit}
                  onChange={(e) => setRtnForm((p) => ({ ...p, assigned_unit: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Reason">
                <select
                  value={rtnForm.reason}
                  onChange={(e) => setRtnForm((p) => ({ ...p, reason: e.target.value }))}
                  className={INPUT_BASE}
                >
                  {RETURN_REASONS.map((r) => (
                    <option key={r} value={r}>{r}</option>
                  ))}
                  {!RETURN_REASONS.includes(rtnForm.reason as (typeof RETURN_REASONS)[number]) && rtnForm.reason && (
                    <option value={rtnForm.reason}>{rtnForm.reason}</option>
                  )}
                </select>
              </Field>
              <Field label="Return Qty (kg)">
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={rtnForm.return_qty}
                  onChange={(e) => setRtnForm((p) => ({ ...p, return_qty: e.target.value }))}
                  className={`${INPUT_MONO} text-right tabular-nums`}
                />
              </Field>
              <Field label="Received Qty (kg)">
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={rtnForm.received_qty}
                  onChange={(e) => setRtnForm((p) => ({ ...p, received_qty: e.target.value }))}
                  className={`${INPUT_MONO} text-right tabular-nums`}
                />
              </Field>
              <Field label="Received By">
                <input
                  type="text"
                  value={rtnForm.received_by}
                  onChange={(e) => setRtnForm((p) => ({ ...p, received_by: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Received Date">
                <input
                  type="date"
                  value={rtnForm.received_date}
                  onChange={(e) => setRtnForm((p) => ({ ...p, received_date: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <div className="sm:col-span-2">
                <Field label="Notes">
                  <textarea
                    rows={2}
                    value={rtnForm.notes}
                    onChange={(e) => setRtnForm((p) => ({ ...p, notes: e.target.value }))}
                    className={INPUT_BASE}
                  />
                </Field>
              </div>
            </div>
          )}

          {target.kind === 'stock' && (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Order Number (WA)" required>
                <input
                  type="text"
                  required
                  value={stockForm.allocated_order_wa}
                  onChange={(e) => setStockForm((p) => ({ ...p, allocated_order_wa: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <Field label="Yarn Count">
                <input
                  type="text"
                  value={stockForm.physical_count}
                  onChange={(e) => setStockForm((p) => ({ ...p, physical_count: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <Field label="Yarn Lot">
                <input
                  type="text"
                  value={stockForm.physical_lot}
                  onChange={(e) => setStockForm((p) => ({ ...p, physical_lot: e.target.value }))}
                  className={INPUT_MONO}
                />
              </Field>
              <Field label="Spinner">
                <input
                  type="text"
                  value={stockForm.spinner}
                  onChange={(e) => setStockForm((p) => ({ ...p, spinner: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Order Status">
                <input
                  type="text"
                  value={stockForm.order_status}
                  onChange={(e) => setStockForm((p) => ({ ...p, order_status: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Ship. Closed">
                <input
                  type="text"
                  value={stockForm.shipment_closed}
                  onChange={(e) => setStockForm((p) => ({ ...p, shipment_closed: e.target.value }))}
                  className={INPUT_BASE}
                />
              </Field>
              <Field label="Issued Qty (kg)">
                <input
                  type="number"
                  step="0.01"
                  value={stockForm.issued_qty}
                  onChange={(e) => setStockForm((p) => ({ ...p, issued_qty: e.target.value }))}
                  className={`${INPUT_MONO} text-right tabular-nums`}
                />
              </Field>
              <Field label="Excess Issue (kg)">
                <input
                  type="number"
                  step="0.01"
                  value={stockForm.excess_issue}
                  onChange={(e) => setStockForm((p) => ({ ...p, excess_issue: e.target.value }))}
                  className={`${INPUT_MONO} text-right tabular-nums`}
                />
              </Field>
              {target.hasReturnReceivedCol && (
                <Field label="Return Received (kg)">
                  <input
                    type="number"
                    step="0.01"
                    value={stockForm.return_received_qty}
                    onChange={(e) => setStockForm((p) => ({ ...p, return_received_qty: e.target.value }))}
                    className={`${INPUT_MONO} text-right tabular-nums`}
                  />
                </Field>
              )}
              <Field label="Stock Qty (kg)">
                <input
                  type="number"
                  step="0.01"
                  value={stockForm.stock_qty}
                  onChange={(e) => setStockForm((p) => ({ ...p, stock_qty: e.target.value }))}
                  className={`${INPUT_MONO} text-right tabular-nums font-semibold`}
                />
              </Field>
            </div>
          )}

          {/* Footer actions */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E8F0] pt-4">
            <div>
              {!confirmDelete ? (
                <button
                  type="button"
                  disabled={saving || deleting}
                  onClick={() => setConfirmDelete(true)}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#FECACA] bg-white px-3 py-2 text-xs font-medium text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  Delete Record
                </button>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-[#B91C1C]">Delete permanently?</span>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => void handleDelete()}
                    className="rounded-md bg-[#B91C1C] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#991B1B] disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {deleting ? 'Deleting...' : 'Confirm Delete'}
                  </button>
                  <button
                    type="button"
                    disabled={deleting}
                    onClick={() => setConfirmDelete(false)}
                    className="rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving || deleting}
                onClick={onClose}
                className="rounded-md border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || deleting}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-4 py-2 text-xs font-medium text-white hover:bg-[#162C49] disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Save className="h-3.5 w-3.5" />
                {saving ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}

const INPUT_BASE =
  'w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15';
const INPUT_MONO =
  'w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 font-mono text-xs text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15';

function Field({
  label,
  required,
  children,
}: {
  label: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <label className="block space-y-1">
      <span className="block text-[11px] font-medium text-[#334155]">
        {label} {required && <span className="text-[#B91C1C]">*</span>}
      </span>
      {children}
    </label>
  );
}
