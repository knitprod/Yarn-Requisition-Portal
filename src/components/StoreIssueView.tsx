import { useCallback, useEffect, useMemo, useState } from 'react';
import { Printer, RefreshCw, AlertCircle, CheckCircle2, Pencil, Check, X } from 'lucide-react';
import { StatusText } from './StatusText';
import { InlineDeleteButton } from './InlineDeleteButton';
import { SuperAdminEditModal } from './SuperAdminEditModal';
import {
  EMPTY_REQ_FILTERS,
  RequisitionFilterBar,
  type RequisitionFilterState,
} from './RequisitionFilterBar';
import { exportRequisitionsToExcel } from '../lib/excelExport';
import { formatMrsNo, formatQty, getDhakaToday } from '../lib/date';
import { extractSupabaseError, requireSupabase } from '../lib/supabase';
import {
  isAdminRole,
  isSuperAdminUser,
  type AppUser,
  type RequisitionRow,
  type StockCombination,
} from '../types';

interface StoreIssueViewProps {
  currentUser: AppUser;
  combinations: StockCombination[];
  onPatchCombination: (
    key: { allocated_order_wa: string; physical_count: string; physical_lot: string; spinner: string },
    delta: { stockDelta?: number; queuedDelta?: number }
  ) => void;
  onPrintChallan: (req: RequisitionRow) => void;
}

export function StoreIssueView({
  currentUser,
  combinations,
  onPatchCombination,
  onPrintChallan,
}: StoreIssueViewProps) {
  const [rows, setRows] = useState<RequisitionRow[]>([]);
  const [filters, setFilters] = useState<RequisitionFilterState>({
    ...EMPTY_REQ_FILTERS,
    status: 'Approved',
  });
  const [loading, setLoading] = useState(true);
  const [exporting, setExporting] = useState(false);
  const [busyRowId, setBusyRowId] = useState<number | null>(null);
  const [drafts, setDrafts] = useState<Record<number, { qty: string; note: string }>>({});
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [editingRow, setEditingRow] = useState<RequisitionRow | null>(null);
  const [deletingRowId, setDeletingRowId] = useState<number | null>(null);
  const [lotBrandEditId, setLotBrandEditId] = useState<number | null>(null);
  const [lotBrandDraft, setLotBrandDraft] = useState<{ lot: string; spinner: string }>({ lot: '', spinner: '' });
  const [savingLotBrandId, setSavingLotBrandId] = useState<number | null>(null);
  const [confirmRejectId, setConfirmRejectId] = useState<number | null>(null);
  const [rejectingRowId, setRejectingRowId] = useState<number | null>(null);
  const isSuperAdmin = isSuperAdminUser(currentUser);
  const isSystemOrSuperAdmin = isAdminRole(currentUser.user_type) || isSuperAdmin;
  const canEditLotBrand = isSystemOrSuperAdmin;
  const todayDhaka = getDhakaToday();

  const fetchStoreQueue = useCallback(async () => {
    setLoading(true);
    try {
      const client = requireSupabase();
      const { data, error } = await client
        .from('requisitions')
        .select('*')
        .in('status', ['Approved', 'Issued'])
        .order('id', { ascending: false })
        .limit(500);
      if (error) throw error;

      const list = (data as RequisitionRow[]) ?? [];
      setRows(list);
      setDrafts((prev) => {
        const next = { ...prev };
        for (const r of list) {
          if (r.status === 'Approved' && !next[r.id]) {
            next[r.id] = { qty: String(r.required_qty), note: '' };
          }
        }
        return next;
      });
    } catch (err) {
      setMessage({ type: 'err', text: `[Load store queue] ${extractSupabaseError(err, 'Failed to load store issue queue.')}` });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void fetchStoreQueue();
  }, [fetchStoreQueue]);

  const readyCount = useMemo(() => rows.filter((r) => r.status === 'Approved').length, [rows]);
  const issuedCount = useMemo(() => rows.filter((r) => r.status === 'Issued').length, [rows]);

  const challanTotals = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of rows) {
      map.set(r.challan_no, (map.get(r.challan_no) ?? 0) + 1);
    }
    return map;
  }, [rows]);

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

  const filtered = useMemo(() => {
    const fChallan = filters.challan.trim().toLowerCase();
    const fOrder = filters.order.trim().toLowerCase();
    const fCount = filters.count.trim().toLowerCase();
    const fFabric = filters.fabric.trim().toLowerCase();

    return rows.filter((r) => {
      if (filters.status !== 'All' && r.status !== filters.status) return false;
      if (filters.date && r.created_date !== filters.date && r.issued_date !== filters.date) return false;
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
      await exportRequisitionsToExcel(filtered, 'yarn_store_issue');
    } catch (err) {
      setMessage({ type: 'err', text: extractSupabaseError(err, 'Failed to export Excel file.') });
    } finally {
      setExporting(false);
    }
  }

  async function handleSetIssued(row: RequisitionRow) {
    const draft = drafts[row.id] ?? { qty: String(row.required_qty), note: '' };
    const issuedNum = Number.parseFloat(draft.qty);
    if (!Number.isFinite(issuedNum) || issuedNum <= 0) {
      setMessage({ type: 'err', text: `Enter a valid Issued Qty greater than 0 for ${row.challan_no} (${row.allocated_order_wa}).` });
      return;
    }

    const prevRows = rows;
    const reqQty = Number(row.required_qty);
    const excessPreview = issuedNum > reqQty ? Math.round((issuedNum - reqQty) * 100) / 100 : 0;

    setBusyRowId(row.id);
    setMessage({
      type: 'ok',
      text: `${row.challan_no} (${row.allocated_order_wa}) marked Issued (${formatQty(issuedNum)} kg) — syncing database...`,
    });
    setRows((curr) =>
      curr.map((r) =>
        r.id === row.id
          ? {
              ...r,
              status: 'Issued',
              issued_qty: issuedNum,
              issued_by: currentUser.user_name,
              issued_date: todayDhaka,
            }
          : r
      )
    );
    onPatchCombination(row, { stockDelta: -issuedNum, queuedDelta: -reqQty });

    try {
      const client = requireSupabase();
      const { data, error } = await client.rpc('issue_from_store', {
        p_challan_no: row.challan_no,
        p_store_user: currentUser.user_name,
        p_issued_qty: issuedNum,
        p_note: draft.note.trim(),
        p_id: row.id,
      });
      if (error) throw error;

      const info = data as { excess_issue_added?: number; stock_date?: string } | null;
      const excess = Number(info?.excess_issue_added ?? excessPreview);

      setMessage({
        type: 'ok',
        text: `${row.challan_no} (${row.allocated_order_wa}) marked Issued (${formatQty(issuedNum)} kg). Deducted from ${info?.stock_date ?? todayDhaka} stock${excess > 0 ? ` · Excess recorded: ${formatQty(excess)} kg` : ''}.`,
      });
    } catch (err) {
      setRows(prevRows);
      onPatchCombination(row, { stockDelta: issuedNum, queuedDelta: reqQty });
      setMessage({ type: 'err', text: `[Issue ${row.challan_no}] ${extractSupabaseError(err, `Failed to issue ${row.challan_no}.`)}` });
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

  async function handleReject(row: RequisitionRow) {
    if (!isSystemOrSuperAdmin || row.status !== 'Approved') return;
    const draft = drafts[row.id] ?? { qty: String(row.required_qty), note: '' };
    setRejectingRowId(row.id);
    setConfirmRejectId(null);
    setMessage(null);
    try {
      const client = requireSupabase();
      const { error } = await client.rpc('reject_requisition', {
        p_challan_no: row.challan_no,
        p_approver_name: currentUser.user_name,
        p_note: draft.note.trim(),
        p_id: row.id,
      });
      if (error) throw error;

      setRows((curr) => curr.filter((item) => item.id !== row.id));
      onPatchCombination(row, { queuedDelta: -Number(row.required_qty) });
      setMessage({
        type: 'ok',
        text: `Rejected ${row.challan_no} (${row.allocated_order_wa}). Queued stock has been released.`,
      });
    } catch (err) {
      setMessage({
        type: 'err',
        text: `[Reject ${row.challan_no}] ${extractSupabaseError(err, `Failed to reject ${row.challan_no}.`)}`,
      });
    } finally {
      setRejectingRowId(null);
    }
  }

  function startLotBrandEdit(row: RequisitionRow) {
    setLotBrandEditId(row.id);
    setLotBrandDraft({
      lot: row.physical_lot ?? '',
      spinner: row.spinner ?? '',
    });
    setMessage(null);
  }

  async function handleSaveLotBrand(row: RequisitionRow) {
    if (!canEditLotBrand) return;
    const nextLot = lotBrandDraft.lot.trim();
    const nextSpinner = lotBrandDraft.spinner.trim();
    if (!nextLot || !nextSpinner) {
      setMessage({ type: 'err', text: 'Both Yarn Lot and Brand / Spinner are required.' });
      return;
    }

    setSavingLotBrandId(row.id);
    setMessage(null);
    try {
      const client = requireSupabase();
      const { error } = await client
        .from('requisitions')
        .update({
          physical_lot: nextLot,
          spinner: nextSpinner,
        })
        .eq('id', row.id);
      if (error) throw error;

      await client.from('audit_log').insert({
        action: 'Lot / Brand Edited (Store Issue)',
        actor: currentUser.user_name,
        reference: row.challan_no,
        details: `Row #${row.id} | Order: ${row.allocated_order_wa} | Lot: ${row.physical_lot} -> ${nextLot} | Spinner/Brand: ${row.spinner} -> ${nextSpinner}`,
      });

      setRows((curr) =>
        curr.map((item) =>
          item.id === row.id
            ? { ...item, physical_lot: nextLot, spinner: nextSpinner }
            : item
        )
      );
      setLotBrandEditId(null);
      setMessage({
        type: 'ok',
        text: `Updated Lot / Brand for ${row.challan_no} (${row.allocated_order_wa}) to ${nextLot} · ${nextSpinner}.`,
      });
    } catch (err) {
      setMessage({
        type: 'err',
        text: `[Edit Lot/Brand] ${extractSupabaseError(err, 'Failed to update Lot and Brand.')}`,
      });
    } finally {
      setSavingLotBrandId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0F172A]">Yarn Store Issue</h1>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Issuing matches Order, Count, Lot &amp; Spinner against the latest uploaded <span className="font-mono">stock_summary</span> row (regardless of upload date). Any over-issue is recorded in <span className="font-mono">excess_issue</span>.
          </p>
        </div>

        <button
          type="button"
          onClick={() => void fetchStoreQueue()}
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
          idPrefix="str"
          value={filters}
          onChange={setFilters}
          statusOptions={[
            { value: 'Approved', label: 'Ready to Issue', count: readyCount },
            { value: 'Issued', label: 'Issued History', count: issuedCount },
            { value: 'All', label: 'All', count: rows.length },
          ]}
          orderSuggestions={orderSuggestions}
          countSuggestions={countSuggestions}
          fabricSuggestions={fabricSuggestions}
          onDownloadExcel={() => void handleExportExcel()}
          exportDisabled={filtered.length === 0}
          exporting={exporting}
        />

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569]">
                <th className="px-4 py-2.5 whitespace-nowrap">MRS No</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Req. Date</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Requester / Unit</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Order WA</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Count · Lot · Spinner</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Fabric</th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">Req. Qty</th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">Issued Qty</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Status</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Store Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F1F5F9]">
              {loading ? (
                Array.from({ length: 5 }).map((_, i) => (
                  <tr key={i} className="animate-pulse">
                    <td className="px-4 py-3" colSpan={10}>
                      <div className="h-4 w-full rounded bg-[#E2E8F0]" />
                    </td>
                  </tr>
                ))
              ) : filtered.length === 0 ? (
                <tr>
                  <td colSpan={10} className="px-4 py-12 text-center text-sm text-[#64748B]">
                    No challans match the selected filters.
                  </td>
                </tr>
              ) : (
                filtered.map((row) => {
                  const draft = drafts[row.id] ?? { qty: String(row.required_qty), note: '' };
                  const parsedIssued = Number.parseFloat(draft.qty);
                  const excessPreview =
                    Number.isFinite(parsedIssued) && parsedIssued > Number(row.required_qty)
                      ? Math.round((parsedIssued - Number(row.required_qty)) * 100) / 100
                      : 0;
                  const isBusy = busyRowId === row.id;
                  const totalLines = challanTotals.get(row.challan_no) ?? 1;

                  return (
                    <tr key={row.id} className="hover:bg-[#F8FAFC]">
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
                        {lotBrandEditId === row.id && canEditLotBrand ? (
                          <div className="space-y-1.5 min-w-[165px]">
                            <div className="font-mono text-[10px] text-[#64748B]">{row.physical_count}</div>
                            <input
                              type="text"
                              value={lotBrandDraft.lot}
                              onChange={(e) =>
                                setLotBrandDraft((p) => ({ ...p, lot: e.target.value }))
                              }
                              placeholder="Yarn Lot"
                              aria-label={`Yarn Lot for ${row.challan_no}`}
                              className="w-full rounded border border-[#1E3A5F] bg-white px-2 py-1 font-mono text-[11px] text-[#0F172A] focus:outline-none"
                            />
                            <input
                              type="text"
                              value={lotBrandDraft.spinner}
                              onChange={(e) =>
                                setLotBrandDraft((p) => ({ ...p, spinner: e.target.value }))
                              }
                              placeholder="Brand / Spinner"
                              aria-label={`Brand / Spinner for ${row.challan_no}`}
                              className="w-full rounded border border-[#1E3A5F] bg-white px-2 py-1 text-[11px] text-[#0F172A] focus:outline-none"
                            />
                            <div className="flex items-center gap-1 pt-0.5">
                              <button
                                type="button"
                                disabled={savingLotBrandId === row.id}
                                onClick={() => void handleSaveLotBrand(row)}
                                className="inline-flex items-center gap-0.5 rounded bg-[#15803D] px-2 py-0.5 text-[10px] font-medium text-white hover:bg-[#166534] disabled:opacity-50"
                              >
                                <Check className="h-3 w-3" />
                                {savingLotBrandId === row.id ? 'Saving...' : 'Save'}
                              </button>
                              <button
                                type="button"
                                disabled={savingLotBrandId === row.id}
                                onClick={() => setLotBrandEditId(null)}
                                className="inline-flex items-center gap-0.5 rounded border border-[#CBD5E1] bg-white px-2 py-0.5 text-[10px] font-medium text-[#334155] hover:bg-[#F1F5F9]"
                              >
                                <X className="h-3 w-3" />
                                Cancel
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div>
                            <div className="font-mono text-[#334155]">
                              {row.physical_count} · {row.physical_lot}
                            </div>
                            <div className="flex items-center gap-2 text-[11px] text-[#64748B]">
                              <span>{row.spinner}</span>
                              {canEditLotBrand && !isSuperAdmin && (
                                <button
                                  type="button"
                                  onClick={() => startLotBrandEdit(row)}
                                  className="inline-flex items-center gap-0.5 text-[10px] font-medium text-[#1E3A5F] hover:underline"
                                >
                                  <Pencil className="h-2.5 w-2.5" />
                                  Edit Lot/Brand
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-[#475569] whitespace-nowrap">{row.fabric_type}</td>
                      <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                        {formatQty(row.required_qty)}
                      </td>
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        {row.status === 'Approved' ? (
                          <div className="inline-flex flex-col items-end">
                            <input
                              type="number"
                              step="0.01"
                              min="0.01"
                              aria-label={`Issued qty for ${row.challan_no} line ${row.line_no ?? 1}`}
                              value={draft.qty}
                              onChange={(e) =>
                                setDrafts((prev) => ({
                                  ...prev,
                                  [row.id]: { ...draft, qty: e.target.value },
                                }))
                              }
                              className="w-24 rounded border border-[#CBD5E1] bg-white px-2 py-1 text-right font-mono text-xs font-medium text-[#0F172A] tabular-nums focus:border-[#1E3A5F] focus:outline-none"
                            />
                            {excessPreview > 0 && (
                              <span className="mt-0.5 font-mono text-[10px] font-medium text-[#B45309] tabular-nums">
                                +{formatQty(excessPreview)} excess
                              </span>
                            )}
                          </div>
                        ) : (
                          <div>
                            <div className="font-mono font-semibold text-[#0F172A] tabular-nums">
                              {formatQty(row.issued_qty)}
                            </div>
                            {Number(row.issued_qty) > Number(row.required_qty) && (
                              <div className="font-mono text-[10px] text-[#B45309] tabular-nums">
                                +{formatQty(Number(row.issued_qty) - Number(row.required_qty))} excess
                              </div>
                            )}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <StatusText status={row.status} />
                        {row.issued_by && (
                          <div className="text-[11px] text-[#64748B]">
                            {row.issued_by} {row.issued_date ? `· ${row.issued_date}` : ''}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-2.5 whitespace-nowrap">
                        <div className="flex items-center gap-1.5">
                          {row.status === 'Approved' && (
                            <>
                              <input
                                type="text"
                                placeholder="Store note"
                                aria-label={`Store note for ${row.challan_no} line ${row.line_no ?? 1}`}
                                value={draft.note}
                                onChange={(e) =>
                                  setDrafts((prev) => ({
                                    ...prev,
                                    [row.id]: { ...draft, note: e.target.value },
                                  }))
                                }
                                className="w-24 rounded border border-[#CBD5E1] px-2 py-1 text-xs focus:border-[#1E3A5F] focus:outline-none"
                              />
                              <button
                                type="button"
                                disabled={isBusy || rejectingRowId === row.id}
                                onClick={() => void handleSetIssued(row)}
                                className="rounded bg-[#1E3A5F] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#162C49] disabled:opacity-50 active:scale-[0.97] transition-transform"
                              >
                                {isBusy ? 'Issuing...' : 'Set Issued'}
                              </button>
                              {isSystemOrSuperAdmin &&
                                (confirmRejectId === row.id ? (
                                  <span className="inline-flex items-center gap-1">
                                    <button
                                      type="button"
                                      disabled={rejectingRowId === row.id}
                                      onClick={() => void handleReject(row)}
                                      className="rounded bg-[#B91C1C] px-2 py-1 text-[11px] font-medium text-white hover:bg-[#991B1B] disabled:opacity-50 whitespace-nowrap shrink-0"
                                    >
                                      {rejectingRowId === row.id ? 'Rejecting...' : 'Confirm Reject'}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={rejectingRowId === row.id}
                                      onClick={() => setConfirmRejectId(null)}
                                      className="rounded border border-[#CBD5E1] bg-white px-2 py-1 text-[11px] font-medium text-[#334155] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
                                    >
                                      No
                                    </button>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    disabled={isBusy || rejectingRowId === row.id}
                                    onClick={() => setConfirmRejectId(row.id)}
                                    className="rounded border border-[#FECACA] bg-[#FEF2F2] px-2 py-1 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEE2E2] disabled:opacity-50 whitespace-nowrap shrink-0"
                                  >
                                    Reject
                                  </button>
                                ))}
                            </>
                          )}
                          {canEditLotBrand && !isSuperAdmin && lotBrandEditId !== row.id && (
                            <button
                              type="button"
                              onClick={() => startLotBrandEdit(row)}
                              className="inline-flex items-center gap-1 rounded border border-[#CBD5E1] bg-white px-2 py-1 text-[11px] font-medium text-[#1E3A5F] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
                            >
                              <Pencil className="h-3 w-3" />
                              Lot/Brand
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
