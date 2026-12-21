import { useCallback, useEffect, useMemo, useState } from 'react';
import { Printer, RefreshCw, AlertCircle, CheckCircle2, Pencil } from 'lucide-react';
import { StatusText } from './StatusText';
import { InlineDeleteButton } from './InlineDeleteButton';
import { SuperAdminEditModal } from './SuperAdminEditModal';
import {
  EMPTY_REQ_FILTERS,
  RequisitionFilterBar,
  type RequisitionFilterState,
} from './RequisitionFilterBar';
import { exportRequisitionsToExcel } from '../lib/excelExport';
import { formatMrsNo, formatQty } from '../lib/date';
import { extractSupabaseError, requireSupabase } from '../lib/supabase';
import { isSuperAdminUser, type AppUser, type RequisitionRow, type StockCombination } from '../types';

interface ApprovalsViewProps {
  currentUser: AppUser;
  combinations: StockCombination[];
  onPatchCombination: (
    key: { allocated_order_wa: string; physical_count: string; physical_lot: string; spinner: string },
    delta: { stockDelta?: number; queuedDelta?: number }
  ) => void;
  onPrintChallan: (req: RequisitionRow) => void;
}

export function ApprovalsView({
  currentUser,
  combinations,
  onPatchCombination,
  onPrintChallan,
}: ApprovalsViewProps) {
  const [rows, setRows] = useState<RequisitionRow[]>([]);
  const [filters, setFilters] = useState<RequisitionFilterState>({
    ...EMPTY_REQ_FILTERS,
    status: 'Pending Approval',
  });
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [busyRowId, setBusyRowId] = useState<number | null>(null);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [drafts, setDrafts] = useState<Record<number, { qty: string; note: string }>>({});
  const [editingRow, setEditingRow] = useState<RequisitionRow | null>(null);
  const [deletingRowId, setDeletingRowId] = useState<number | null>(null);
  const isSuperAdmin = isSuperAdminUser(currentUser);

  const fetchRequisitions = useCallback(async () => {
    setLoading(true);
    try {
      const client = requireSupabase();
      const { data, error } = await client
        .from('requisitions')
        .select('*')
        .order('id', { ascending: false })
        .limit(500);
      if (error) throw error;

      const list = (data as RequisitionRow[]) ?? [];
      setRows(list);
      setDrafts((prev) => {
        const next = { ...prev };
        for (const r of list) {
          if (!next[r.id]) {
            next[r.id] = { qty: String(r.required_qty), note: '' };
          }
        }
        return next;
      });
    } catch (err) {
      setMessage({ type: 'err', text: `[Load approvals] ${extractSupabaseError(err, 'Failed to load approval queue.')}` });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchRequisitions();
  }, [fetchRequisitions]);

  const counts = useMemo(() => {
    const map = { All: rows.length, 'Pending Approval': 0, Approved: 0, Issued: 0, Rejected: 0 };
    for (const r of rows) map[r.status] = (map[r.status] ?? 0) + 1;
    return map;
  }, [rows]);

  const challanTotals = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.challan_no, (map.get(r.challan_no) ?? 0) + 1);
    }
    return map;
  }, [rows]);

  // Suggestions derived strictly from browser memory (zero DB calls)
  const { orderSuggestions, countSuggestions, fabricSuggestions } = useMemo(() => {
    const orders = new Set<string>();
    const countsSet = new Set<string>();
    const fabrics = new Set<string>();
    for (const r of rows) {
      if (r.allocated_order_wa) orders.add(r.allocated_order_wa);
      if (r.physical_count) countsSet.add(r.physical_count);
      if (r.fabric_type) fabrics.add(r.fabric_type);
    }
    for (const c of combinations) {
      if (orders.size < 100 && c.allocated_order_wa) orders.add(c.allocated_order_wa);
      if (countsSet.size < 100 && c.physical_count) countsSet.add(c.physical_count);
    }
    return {
      orderSuggestions: Array.from(orders).sort(),
      countSuggestions: Array.from(countsSet).sort(),
      fabricSuggestions: Array.from(fabrics).sort(),
    };
  }, [rows, combinations]);

  const filteredRows = useMemo(() => {
    const fChallan = filters.challan.trim().toLowerCase();
    const fOrder = filters.order.trim().toLowerCase();
    const fCount = filters.count.trim().toLowerCase();
    const fFabric = filters.fabric.trim().toLowerCase();

    return rows.filter((r) => {
      if (filters.status !== 'All' && r.status !== filters.status) return false;
      if (filters.date && r.created_date !== filters.date) return false;
      if (fChallan && !r.challan_no.toLowerCase().includes(fChallan)) return false;
      if (fOrder && !r.allocated_order_wa.toLowerCase().includes(fOrder)) return false;
      if (fCount && !r.physical_count.toLowerCase().includes(fCount)) return false;
      if (fFabric && !r.fabric_type.toLowerCase().includes(fFabric)) return false;
      return true;
    });
  }, [rows, filters]);

  async function handleExportExcel() {
    setExporting(true);
    try {
      await exportRequisitionsToExcel(filteredRows, 'yarn_approvals');
    } catch (err) {
      setMessage({ type: 'err', text: extractSupabaseError(err, 'Failed to export Excel file.') });
    } finally {
      setExporting(false);
    }
  }

  async function handleApprove(row: RequisitionRow) {
    const draft = drafts[row.id] ?? { qty: String(row.required_qty), note: '' };
    const newQty = Number.parseFloat(draft.qty);
    if (!Number.isFinite(newQty) || newQty <= 0) {
      setMessage({ type: 'err', text: `Enter a valid Required Qty greater than 0 for ${row.challan_no} (${row.allocated_order_wa}).` });
      return;
    }

    const prevRows = rows;
    const qtyDelta = Math.round((newQty - Number(row.required_qty)) * 100) / 100;

    setBusyRowId(row.id);
    setMessage({ type: 'ok', text: `${row.challan_no} (${row.allocated_order_wa}) approved at ${formatQty(newQty)} kg (syncing DB...).` });
    setRows((curr) =>
      curr.map((r) =>
        r.id === row.id
          ? {
              ...r,
              required_qty: newQty,
              status: 'Approved',
              approved_by: currentUser.user_name,
              notes: draft.note.trim()
                ? r.notes
                  ? `${r.notes}\n[Approver] ${draft.note.trim()}`
                  : `[Approver] ${draft.note.trim()}`
                : r.notes,
            }
          : r
      )
    );
    if (qtyDelta !== 0) {
      onPatchCombination(row, { queuedDelta: qtyDelta });
    }

    try {
      const client = requireSupabase();
      const { error } = await client.rpc('approve_requisition', {
        p_challan_no: row.challan_no,
        p_approver_name: currentUser.user_name,
        p_new_qty: newQty,
        p_note: draft.note.trim(),
        p_id: row.id,
      });
      if (error) throw error;

      setMessage({ type: 'ok', text: `${row.challan_no} (${row.allocated_order_wa}) approved at ${formatQty(newQty)} kg.` });
    } catch (err) {
      setRows(prevRows);
      if (qtyDelta !== 0) onPatchCombination(row, { queuedDelta: -qtyDelta });
      setMessage({ type: 'err', text: `[Approve ${row.challan_no}] ${extractSupabaseError(err, `Approval failed for ${row.challan_no}.`)}` });
    } finally {
      setBusyRowId(null);
    }
  }

  async function handleReject(row: RequisitionRow) {
    const draft = drafts[row.id] ?? { qty: String(row.required_qty), note: '' };
    const prevRows = rows;
    const freedQty = Number(row.required_qty);

    setBusyRowId(row.id);
    setMessage({ type: 'ok', text: `${row.challan_no} (${row.allocated_order_wa}) rejected (syncing DB...).` });
    setRows((curr) =>
      curr.map((r) =>
        r.id === row.id
          ? { ...r, status: 'Rejected', approved_by: currentUser.user_name }
          : r
      )
    );
    onPatchCombination(row, { queuedDelta: -freedQty });

    try {
      const client = requireSupabase();
      const { error } = await client.rpc('reject_requisition', {
        p_challan_no: row.challan_no,
        p_approver_name: currentUser.user_name,
        p_note: draft.note.trim(),
        p_id: row.id,
      });
      if (error) throw error;

      setMessage({ type: 'ok', text: `${row.challan_no} (${row.allocated_order_wa}) rejected.` });
    } catch (err) {
      setRows(prevRows);
      onPatchCombination(row, { queuedDelta: freedQty });
      setMessage({ type: 'err', text: `[Reject ${row.challan_no}] ${extractSupabaseError(err, `Rejection failed for ${row.challan_no}.`)}` });
    } finally {
      setBusyRowId(null);
    }
  }

  async function handleDirectDelete(row: RequisitionRow) {
    if (!isSuperAdmin) return;
    setDeletingRowId(row.id);
    setMessage(null);
    try {
      const client = requireSupabase();
      const { error } = await client.from('requisitions').delete().eq('id', row.id);
      if (error) throw error;

      await client.from('audit_log').insert({
        action: 'Requisition Deleted (Super Admin)',
        actor: currentUser.user_name,
        reference: row.challan_no,
        details: `Deleted Row #${row.id} | Order: ${row.allocated_order_wa} | ${row.physical_count} · ${row.physical_lot} | Status: ${row.status} | Req Qty: ${row.required_qty} | Issued Qty: ${row.issued_qty}`,
      });

      setRows((curr) => curr.filter((item) => item.id !== row.id));
      if (row.status === 'Pending Approval' || row.status === 'Approved') {
        onPatchCombination(row, { queuedDelta: -Number(row.required_qty) });
      }
      setMessage({ type: 'ok', text: `Deleted requisition ${row.challan_no} (${row.allocated_order_wa}).` });
    } catch (err) {
      setMessage({ type: 'err', text: `[Delete ${row.challan_no}] ${extractSupabaseError(err, 'Failed to delete requisition.')}` });
    } finally {
      setDeletingRowId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0F172A]">Queue &amp; Approvals</h1>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Review pending requisitions, adjust Required Qty if needed, approve, reject, filter, export Excel, or print challans.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchRequisitions()}
          className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0 active:scale-[0.98]"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          Refresh
        </button>
      </div>

      {message && (
        <div
          className={`flex items-start gap-2 rounded-md border px-3.5 py-2.5 text-xs ${
            message.type === 'ok'
              ? 'border-[#BBF7D0] bg-[#F0FDF4] text-[#166534]'
              : 'border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]'
          }`}
        >
          {message.type === 'ok' ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span>{message.text}</span>
        </div>
      )}

      <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-white">
        <RequisitionFilterBar
          idPrefix="apr"
          value={filters}
          onChange={setFilters}
          statusOptions={[
            { value: 'Pending Approval', label: 'Pending', count: counts['Pending Approval'] },
            { value: 'Approved', label: 'Approved', count: counts.Approved },
            { value: 'Issued', label: 'Issued', count: counts.Issued },
            { value: 'Rejected', label: 'Rejected', count: counts.Rejected },
            { value: 'All', label: 'All', count: counts.All },
          ]}
          orderSuggestions={orderSuggestions}
          countSuggestions={countSuggestions}
          fabricSuggestions={fabricSuggestions}
          onDownloadExcel={() => void handleExportExcel()}
          exportDisabled={filteredRows.length === 0}
          exporting={exporting}
        />

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569]">
                <th className="px-4 py-2.5 whitespace-nowrap">MRS No</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Date</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Requester / Unit</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Order WA</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Count · Lot · Spinner</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Fabric</th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">Required Qty</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Status</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Approver Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F1F5F9]">
              {loading ? (
                Array.from({ length: 5 }).map((_, i) => (
                  <tr key={i} className="animate-pulse">
                    <td className="px-4 py-3" colSpan={9}>
                      <div className="h-4 w-full rounded bg-[#E2E8F0]" />
                    </td>
                  </tr>
                ))
              ) : filteredRows.length === 0 ? (
                <tr>
                  <td colSpan={9} className="px-4 py-12 text-center text-sm text-[#64748B]">
                    No requisitions match the selected filters.
                  </td>
                </tr>
              ) : (
                filteredRows.map((row) => {
                  const draft = drafts[row.id] ?? { qty: String(row.required_qty), note: '' };
                  const isBusy = busyRowId === row.id;
                  const canApprove = row.status === 'Pending Approval';
                  const canReject = row.status === 'Pending Approval' || row.status === 'Approved';
                  const totalLines = challanTotals.get(row.challan_no) ?? 1;

                  return (
                    <tr key={row.id} className="hover:bg-[#F8FAFC] align-middle">
                      <td className="px-4 py-2.5 font-mono font-medium text-[#0F172A] whitespace-nowrap">
                        <div>{formatMrsNo(row.challan_no)}</div>
                        {totalLines > 1 && (
                          <div className="text-[10px] font-normal text-[#64748B] tabular-nums">
                            Line {row.line_no ?? 1}/{totalLines}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[#475569] tabular-nums whitespace-nowrap">
                        {row.created_date}
                      </td>
                      <td className="px-4 py-2.5 text-[#334155] whitespace-nowrap">
                        <div>{row.requester_name}</div>
                        <div className="text-[11px] text-[#64748B]">{row.assigned_unit || '—'}</div>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[#0F172A] whitespace-nowrap">
                        {row.allocated_order_wa}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <div className="font-mono text-[#334155]">
                          {row.physical_count} · {row.physical_lot}
                        </div>
                        <div className="text-[11px] text-[#64748B]">{row.spinner}</div>
                      </td>
                      <td className="px-4 py-2.5 text-[#475569] whitespace-nowrap">{row.fabric_type}</td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        {canApprove ? (
                          <input
                            type="number"
                            step="0.01"
                            min="0.01"
                            aria-label={`Edit required qty for ${row.challan_no} line ${row.line_no ?? 1}`}
                            value={draft.qty}
                            onChange={(e) =>
                              setDrafts((prev) => ({
                                ...prev,
                                [row.id]: { ...draft, qty: e.target.value },
                              }))
                            }
                            className="w-24 rounded border border-[#CBD5E1] bg-white px-2 py-1 text-right font-mono text-xs font-medium text-[#0F172A] tabular-nums focus:border-[#1E3A5F] focus:outline-none"
                          />
                        ) : (
                          <span className="font-mono font-medium text-[#0F172A] tabular-nums">
                            {formatQty(row.required_qty)}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <StatusText status={row.status} />
                        {row.approved_by && (
                          <div className="text-[11px] text-[#64748B]">{row.approved_by}</div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          {canReject && (
                            <input
                              type="text"
                              placeholder="Note"
                              aria-label={`Approver note for ${row.challan_no} line ${row.line_no ?? 1}`}
                              value={draft.note}
                              onChange={(e) =>
                                setDrafts((prev) => ({
                                  ...prev,
                                  [row.id]: { ...draft, note: e.target.value },
                                }))
                              }
                              className="w-24 rounded border border-[#CBD5E1] px-2 py-1 text-xs focus:border-[#1E3A5F] focus:outline-none"
                            />
                          )}
                          {canApprove && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleApprove(row)}
                              className="rounded bg-[#15803D] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#166534] disabled:opacity-50 active:scale-[0.97] transition-transform"
                            >
                              Approve
                            </button>
                          )}
                          {canReject && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleReject(row)}
                              className="rounded border border-[#FECACA] bg-white px-2.5 py-1 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50 active:scale-[0.97] transition-transform"
                            >
                              Reject
                            </button>
                          )}
                          {isSuperAdmin && (
                            <>
                              <button
                                type="button"
                                onClick={() => setEditingRow(row)}
                                className="inline-flex items-center gap-1 rounded border border-[#FDE68A] bg-[#FFFBEB] px-2 py-1 text-[11px] font-medium text-[#92400E] hover:bg-[#FEF3C7]"
                              >
                                <Pencil className="h-3 w-3" />
                                Edit
                              </button>
                              <InlineDeleteButton
                                busy={deletingRowId === row.id}
                                onConfirm={() => handleDirectDelete(row)}
                                title={`Delete ${row.challan_no} (${row.allocated_order_wa})`}
                              />
                            </>
                          )}
                          <button
                            type="button"
                            onClick={() => onPrintChallan(row)}
                            className="inline-flex items-center gap-1 rounded border border-[#CBD5E1] bg-white px-2 py-1 text-[11px] font-medium text-[#334155] hover:bg-[#F1F5F9] active:scale-[0.97]"
                          >
                            <Printer className="h-3 w-3" />
                            Print
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </section>

      {editingRow && isSuperAdmin && (
        <SuperAdminEditModal
          target={{ kind: 'requisition', row: editingRow }}
          currentUser={currentUser}
          onClose={() => setEditingRow(null)}
          onSaved={(_kind, updated) => {
            const r = updated as RequisitionRow;
            setRows((curr) => curr.map((item) => (item.id === r.id ? r : item)));
            setMessage({ type: 'ok', text: `Updated requisition ${r.challan_no} (${r.allocated_order_wa}).` });
          }}
          onDeleted={(_kind, id) => {
            const removed = rows.find((item) => item.id === id);
            setRows((curr) => curr.filter((item) => item.id !== id));
            if (
              removed &&
              (removed.status === 'Pending Approval' || removed.status === 'Approved')
            ) {
              onPatchCombination(removed, { queuedDelta: -Number(removed.required_qty) });
            }
            setMessage({ type: 'ok', text: `Deleted requisition row #${id}.` });
          }}
        />
      )}
    </div>
  );
}
