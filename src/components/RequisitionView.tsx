import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Printer, AlertCircle, CheckCircle2, RefreshCw, Plus, Trash2, Pencil } from 'lucide-react';
import { DependentYarnFilters } from './DependentYarnFilters';
import { InlineDeleteButton } from './InlineDeleteButton';
import { SuperAdminEditModal, type SuperAdminEditTarget } from './SuperAdminEditModal';
import { StatusText } from './StatusText';
import {
  EMPTY_REQ_FILTERS,
  RequisitionFilterBar,
  type RequisitionFilterState,
} from './RequisitionFilterBar';
import { exportRequisitionsToExcel } from '../lib/excelExport';
import { formatMrsNo, formatQty, getDhakaToday } from '../lib/date';
import { extractSupabaseError, requireSupabase } from '../lib/supabase';
import {
  isSuperAdminUser,
  MAX_LINES_PER_CHALLAN,
  RETURN_REASONS,
  type AppUser,
  type RequisitionRow,
  type ReturnReason,
  type ReturnRow,
  type StockCombination,
  type YarnFilterSelection,
} from '../types';

interface RequisitionViewProps {
  currentUser: AppUser;
  combinations: StockCombination[];
  availableOrders?: string[];
  availableCounts?: string[];
  availableSpinners?: string[];
  loadingOrder?: boolean;
  onEnsureOrderLoaded?: (order: string) => Promise<void>;
  activeStockDate: string | null;
  onRefreshDropdowns?: () => Promise<void>;
  onPatchCombination: (
    key: { allocated_order_wa: string; physical_count: string; physical_lot: string; spinner: string },
    delta: { stockDelta?: number; queuedDelta?: number }
  ) => void;
  onPrintChallan: (req: RequisitionRow) => void;
}

type SubTab = 'requisition' | 'return';

interface RequisitionDraftLine {
  uid: number;
  filters: YarnFilterSelection;
  fabricType: string;
  requiredQty: string;
  note: string;
}

interface ReturnDraftLine {
  uid: number;
  filters: YarnFilterSelection;
  fabricType: string;
  reason: ReturnReason;
  returnQty: string;
  note: string;
}

function emptyFilters(): YarnFilterSelection {
  return {
    allocated_order_wa: '',
    physical_count: '',
    physical_lot: '',
    spinner: '',
  };
}

function makeReqLine(uid: number): RequisitionDraftLine {
  return { uid, filters: emptyFilters(), fabricType: '', requiredQty: '', note: '' };
}

function makeRtnLine(uid: number): ReturnDraftLine {
  return { uid, filters: emptyFilters(), fabricType: '', reason: 'Excess Yarn Return', returnQty: '', note: '' };
}

function comboKey(f: YarnFilterSelection): string {
  return [
    f.allocated_order_wa.trim().toLowerCase(),
    f.physical_count.trim().toLowerCase(),
    f.physical_lot.trim().toLowerCase(),
    f.spinner.trim().toLowerCase(),
  ].join('|');
}

function isMissingFunctionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  return (
    e.code === 'PGRST202' ||
    e.code === '42883' ||
    /could not find the function/i.test(e.message ?? '') ||
    /function .* does not exist/i.test(e.message ?? '')
  );
}

export function RequisitionView({
  currentUser,
  combinations,
  availableOrders,
  availableCounts,
  availableSpinners,
  loadingOrder,
  onEnsureOrderLoaded,
  activeStockDate,
  onRefreshDropdowns,
  onPatchCombination,
  onPrintChallan,
}: RequisitionViewProps) {
  const [subTab, setSubTab] = useState<SubTab>('requisition');
  const [refreshingStock, setRefreshingStock] = useState(false);
  const nextUidRef = useRef(2);

  const allocUid = () => {
    const id = nextUidRef.current;
    nextUidRef.current += 1;
    return id;
  };

  // Option 1: Multi-order Yarn Requisition state (1..10 lines under one Challan Number)
  const [reqLines, setReqLines] = useState<RequisitionDraftLine[]>(() => [makeReqLine(1)]);
  const [reqHeaderNotes, setReqHeaderNotes] = useState('');
  const [submittingReq, setSubmittingReq] = useState(false);
  const [reqError, setReqError] = useState<string | null>(null);
  const [reqSuccess, setReqSuccess] = useState<{ challanNo: string; count: number; totalQty: number; firstRow: RequisitionRow } | null>(null);
  const [recentReqs, setRecentReqs] = useState<RequisitionRow[]>([]);
  const [loadingReqs, setLoadingReqs] = useState(false);
  const [reqTableFilters, setReqTableFilters] = useState<RequisitionFilterState>(EMPTY_REQ_FILTERS);
  const [exportingReqs, setExportingReqs] = useState(false);

  // Option 2: Multi-order Return Received state (1..10 lines under one Return Number)
  const [rtnLines, setRtnLines] = useState<ReturnDraftLine[]>(() => [makeRtnLine(1001)]);
  const [rtnHeaderNotes, setRtnHeaderNotes] = useState('');
  const [submittingRtn, setSubmittingRtn] = useState(false);
  const [rtnError, setRtnError] = useState<string | null>(null);
  const [rtnSuccess, setRtnSuccess] = useState<string | null>(null);
  const [returnRows, setReturnRows] = useState<ReturnRow[]>([]);
  const [loadingReturns, setLoadingReturns] = useState(false);

  // Inline Confirm Received drafts keyed by unique row.id (safe for multi-line return_no)
  const [receivedDrafts, setReceivedDrafts] = useState<Record<number, { qty: string; note: string }>>({});
  const [confirmingReturnId, setConfirmingReturnId] = useState<number | null>(null);
  const [returnActionMsg, setReturnActionMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [superAdminTarget, setSuperAdminTarget] = useState<SuperAdminEditTarget | null>(null);
  const [deletingKey, setDeletingKey] = useState<string | null>(null);
  const isSuperAdmin = isSuperAdminUser(currentUser);

  const fetchRecentRequisitions = useCallback(async () => {
    setLoadingReqs(true);
    try {
      const client = requireSupabase();
      const { data, error } = await client
        .from('requisitions')
        .select('*')
        .order('id', { ascending: false })
        .limit(300);
      if (error) throw error;
      setRecentReqs((data as RequisitionRow[]) ?? []);
    } catch (err) {
      setReqError(`[Load requisitions] ${extractSupabaseError(err, 'Failed to load recent requisitions.')}`);
    } finally {
      setLoadingReqs(false);
    }
  }, []);

  const fetchReturns = useCallback(async () => {
    setLoadingReturns(true);
    try {
      const client = requireSupabase();
      const { data, error } = await client
        .from('returns')
        .select('*')
        .order('id', { ascending: false })
        .limit(200);
      if (error) throw error;
      const list = (data as ReturnRow[]) ?? [];
      setReturnRows(list);
      setReceivedDrafts((prev) => {
        const next = { ...prev };
        for (const r of list) {
          if (r.status === 'Pending Receipt' && !next[r.id]) {
            next[r.id] = { qty: String(r.return_qty), note: '' };
          }
        }
        return next;
      });
    } catch (err) {
      setRtnError(`[Load returns] ${extractSupabaseError(err, 'Failed to load return received log.')}`);
    } finally {
      setLoadingReturns(false);
    }
  }, []);

  useEffect(() => {
    void fetchRecentRequisitions();
    void fetchReturns();
  }, [fetchRecentRequisitions, fetchReturns]);

  const reqStatusCounts = useMemo(() => {
    const map = { All: recentReqs.length, 'Pending Approval': 0, Approved: 0, Issued: 0, Rejected: 0 };
    for (const r of recentReqs) map[r.status] = (map[r.status] ?? 0) + 1;
    return map;
  }, [recentReqs]);

  const challanTotals = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of recentReqs) {
      map.set(r.challan_no, (map.get(r.challan_no) ?? 0) + 1);
    }
    return map;
  }, [recentReqs]);

  const returnTotals = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of returnRows) {
      map.set(r.return_no, (map.get(r.return_no) ?? 0) + 1);
    }
    return map;
  }, [returnRows]);

  const { orderSuggestions, countSuggestions, fabricSuggestions } = useMemo(() => {
    const orders = new Set<string>();
    const countsSet = new Set<string>();
    const fabrics = new Set<string>();
    for (const r of recentReqs) {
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
  }, [recentReqs, combinations]);

  const filteredRecentReqs = useMemo(() => {
    const fChallan = reqTableFilters.challan.trim().toLowerCase();
    const fOrder = reqTableFilters.order.trim().toLowerCase();
    const fCount = reqTableFilters.count.trim().toLowerCase();
    const fFabric = reqTableFilters.fabric.trim().toLowerCase();

    return recentReqs.filter((r) => {
      if (reqTableFilters.status !== 'All' && r.status !== reqTableFilters.status) return false;
      if (reqTableFilters.date && r.created_date !== reqTableFilters.date) return false;
      if (fChallan && !r.challan_no.toLowerCase().includes(fChallan)) return false;
      if (fOrder && !r.allocated_order_wa.toLowerCase().includes(fOrder)) return false;
      if (fCount && !r.physical_count.toLowerCase().includes(fCount)) return false;
      if (fFabric && !r.fabric_type.toLowerCase().includes(fFabric)) return false;
      return true;
    });
  }, [recentReqs, reqTableFilters]);

  async function handleExportRecentReqs() {
    setExportingReqs(true);
    try {
      await exportRequisitionsToExcel(filteredRecentReqs, 'recent_requisitions');
    } catch (err) {
      setReqError(extractSupabaseError(err, 'Failed to export Excel file.'));
    } finally {
      setExportingReqs(false);
    }
  }

  // Per-line Stock / Que / Max calculation accounting for duplicate yarn keys across lines in same draft
  const lineStatsMap = useMemo(() => {
    const draftQtyByKey = new Map<string, number>();
    for (const line of reqLines) {
      if (
        line.filters.allocated_order_wa &&
        line.filters.physical_count &&
        line.filters.physical_lot &&
        line.filters.spinner
      ) {
        const q = Number.parseFloat(line.requiredQty);
        if (Number.isFinite(q) && q > 0) {
          const k = comboKey(line.filters);
          draftQtyByKey.set(k, (draftQtyByKey.get(k) ?? 0) + q);
        }
      }
    }

    const result = new Map<number, { isComplete: boolean; matchedCount: number; stock: number; queued: number; max: number; otherDraftQty: number }>();

    for (const line of reqLines) {
      const f = line.filters;
      const matches = f.allocated_order_wa
        ? combinations.filter((c) => {
            if (f.allocated_order_wa && c.allocated_order_wa.toLowerCase() !== f.allocated_order_wa.toLowerCase()) return false;
            if (f.physical_count && c.physical_count.toLowerCase() !== f.physical_count.toLowerCase()) return false;
            if (f.physical_lot && c.physical_lot.toLowerCase() !== f.physical_lot.toLowerCase()) return false;
            if (f.spinner && c.spinner.toLowerCase() !== f.spinner.toLowerCase()) return false;
            return true;
          })
        : [];

      const isComplete = Boolean(f.allocated_order_wa && f.physical_count && f.physical_lot && f.spinner);
      const stock = matches.reduce((sum, r) => sum + Number(r.stock_qty || 0), 0);
      const queued = matches.reduce((sum, r) => sum + Number(r.queued_qty || 0), 0);

      let otherDraftQty = 0;
      if (isComplete) {
        const ownQty = Number.parseFloat(line.requiredQty);
        const totalDraft = draftQtyByKey.get(comboKey(f)) ?? 0;
        otherDraftQty = Math.max(0, Math.round((totalDraft - (Number.isFinite(ownQty) && ownQty > 0 ? ownQty : 0)) * 100) / 100);
      }

      const max = Math.max(0, stock - queued - otherDraftQty);

      result.set(line.uid, {
        isComplete,
        matchedCount: matches.length,
        stock: Math.round(stock * 100) / 100,
        queued: Math.round(queued * 100) / 100,
        max: Math.round(max * 100) / 100,
        otherDraftQty,
      });
    }
    return result;
  }, [combinations, reqLines]);

  const totalReqDraftQty = useMemo(() => {
    return reqLines.reduce((sum, l) => {
      const n = Number.parseFloat(l.requiredQty);
      return sum + (Number.isFinite(n) && n > 0 ? n : 0);
    }, 0);
  }, [reqLines]);

  const totalRtnDraftQty = useMemo(() => {
    return rtnLines.reduce((sum, l) => {
      const n = Number.parseFloat(l.returnQty);
      return sum + (Number.isFinite(n) && n > 0 ? n : 0);
    }, 0);
  }, [rtnLines]);

  function addReqLine() {
    if (reqLines.length >= MAX_LINES_PER_CHALLAN) return;
    setReqLines((prev) => [...prev, makeReqLine(allocUid())]);
    setReqError(null);
  }

  function removeReqLine(uid: number) {
    setReqLines((prev) => (prev.length <= 1 ? prev : prev.filter((l) => l.uid !== uid)));
    setReqError(null);
  }

  function updateReqLine(uid: number, patch: Partial<RequisitionDraftLine>) {
    setReqLines((prev) => prev.map((l) => (l.uid === uid ? { ...l, ...patch } : l)));
  }

  function addRtnLine() {
    if (rtnLines.length >= MAX_LINES_PER_CHALLAN) return;
    setRtnLines((prev) => [...prev, makeRtnLine(allocUid())]);
    setRtnError(null);
  }

  function removeRtnLine(uid: number) {
    setRtnLines((prev) => (prev.length <= 1 ? prev : prev.filter((l) => l.uid !== uid)));
    setRtnError(null);
  }

  function updateRtnLine(uid: number, patch: Partial<ReturnDraftLine>) {
    setRtnLines((prev) => prev.map((l) => (l.uid === uid ? { ...l, ...patch } : l)));
  }

  async function handleSubmitRequisition(e: React.FormEvent) {
    e.preventDefault();
    setReqError(null);
    setReqSuccess(null);

    if (reqLines.length < 1 || reqLines.length > MAX_LINES_PER_CHALLAN) {
      setReqError(`A challan must contain between 1 and ${MAX_LINES_PER_CHALLAN} order lines.`);
      return;
    }

    const itemsPayload: Array<{
      allocated_order_wa: string;
      fabric_type: string;
      physical_count: string;
      physical_lot: string;
      spinner: string;
      required_qty: number;
      notes: string;
    }> = [];

    for (let i = 0; i < reqLines.length; i++) {
      const line = reqLines[i];
      const lineLabel = `Line ${i + 1}`;
      const stats = lineStatsMap.get(line.uid);

      if (!stats?.isComplete) {
        setReqError(`${lineLabel}: Select Order Number, Yarn Count, Yarn Lot, and Spinner from the dropdowns.`);
        return;
      }
      if (!line.fabricType.trim()) {
        setReqError(`${lineLabel}: Fabric Type is required.`);
        return;
      }
      const qtyNum = Number.parseFloat(line.requiredQty);
      if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
        setReqError(`${lineLabel}: Enter a valid Required Qty greater than 0.`);
        return;
      }
      if (stats.matchedCount > 0 && qtyNum > stats.max) {
        setReqError(
          `${lineLabel}: Required Qty (${formatQty(qtyNum)}) exceeds available Max Qty (${formatQty(stats.max)})${
            stats.otherDraftQty > 0 ? ` after ${formatQty(stats.otherDraftQty)} kg reserved on other lines in this challan` : ''
          }.`
        );
        return;
      }

      itemsPayload.push({
        allocated_order_wa: line.filters.allocated_order_wa.trim(),
        fabric_type: line.fabricType.trim(),
        physical_count: line.filters.physical_count.trim(),
        physical_lot: line.filters.physical_lot.trim(),
        spinner: line.filters.spinner.trim(),
        required_qty: Math.round(qtyNum * 100) / 100,
        notes: line.note.trim(),
      });
    }

    setSubmittingReq(true);
    try {
      const client = requireSupabase();
      const batchRes = await client.rpc('submit_requisition_batch', {
        p_requester_name: currentUser.user_name,
        p_assigned_unit: currentUser.assigned_unit,
        p_items: itemsPayload,
        p_notes: reqHeaderNotes.trim(),
      });

      if (!batchRes.error && batchRes.data) {
        const payload = batchRes.data as {
          challan_no?: string;
          count?: number;
          total_qty?: number;
          requisitions?: RequisitionRow[];
        };
        const createdRows = Array.isArray(payload.requisitions) ? payload.requisitions : [];
        if (createdRows.length > 0) {
          for (const row of createdRows) {
            onPatchCombination(row, { queuedDelta: Number(row.required_qty) });
          }
          setRecentReqs((prev) => [...createdRows.slice().reverse(), ...prev]);
          setReqSuccess({
            challanNo: payload.challan_no || createdRows[0].challan_no,
            count: Number(payload.count ?? createdRows.length),
            totalQty: Number(payload.total_qty ?? totalReqDraftQty),
            firstRow: createdRows[0],
          });
        }
        setReqLines([makeReqLine(allocUid())]);
        setReqHeaderNotes('');
        return;
      }

      if (batchRes.error && isMissingFunctionError(batchRes.error)) {
        if (itemsPayload.length === 1) {
          const single = itemsPayload[0];
          const combinedNote = reqHeaderNotes.trim() && single.notes
            ? `${reqHeaderNotes.trim()} | ${single.notes}`
            : single.notes || reqHeaderNotes.trim();
          const { data, error } = await client.rpc('submit_requisition', {
            p_requester_name: currentUser.user_name,
            p_assigned_unit: currentUser.assigned_unit,
            p_allocated_order_wa: single.allocated_order_wa,
            p_fabric_type: single.fabric_type,
            p_physical_count: single.physical_count,
            p_physical_lot: single.physical_lot,
            p_spinner: single.spinner,
            p_required_qty: single.required_qty,
            p_notes: combinedNote,
          });
          if (error) throw error;
          const created = (data as { requisition?: RequisitionRow } | null)?.requisition ?? null;
          if (created) {
            onPatchCombination(created, { queuedDelta: Number(created.required_qty) });
            setRecentReqs((prev) => [created, ...prev]);
            setReqSuccess({
              challanNo: created.challan_no,
              count: 1,
              totalQty: Number(created.required_qty),
              firstRow: created,
            });
          }
          setReqLines([makeReqLine(allocUid())]);
          setReqHeaderNotes('');
          return;
        }
        setReqError(
          'Multi-order challan SQL function is not installed yet. Run the updated supabase_schema.sql once in Supabase SQL Editor and try again.'
        );
        return;
      }

      throw batchRes.error;
    } catch (err) {
      setReqError(`[Submit requisition] ${extractSupabaseError(err, 'Failed to submit requisition challan.')}`);
    } finally {
      setSubmittingReq(false);
    }
  }

  async function handleSubmitReturn(e: React.FormEvent) {
    e.preventDefault();
    setRtnError(null);
    setRtnSuccess(null);

    if (rtnLines.length < 1 || rtnLines.length > MAX_LINES_PER_CHALLAN) {
      setRtnError(`A return challan must contain between 1 and ${MAX_LINES_PER_CHALLAN} order lines.`);
      return;
    }

    const itemsPayload: Array<{
      allocated_order_wa: string;
      fabric_type: string;
      physical_count: string;
      physical_lot: string;
      spinner: string;
      return_qty: number;
      reason: string;
      notes: string;
    }> = [];

    for (let i = 0; i < rtnLines.length; i++) {
      const line = rtnLines[i];
      const lineLabel = `Line ${i + 1}`;
      if (
        !line.filters.allocated_order_wa.trim() ||
        !line.filters.physical_count.trim() ||
        !line.filters.physical_lot.trim() ||
        !line.filters.spinner.trim()
      ) {
        setRtnError(`${lineLabel}: Select Order Number, Yarn Count, Yarn Lot, and Spinner.`);
        return;
      }
      if (!line.fabricType.trim()) {
        setRtnError(`${lineLabel}: Fabric Type is required.`);
        return;
      }
      const qtyNum = Number.parseFloat(line.returnQty);
      if (!Number.isFinite(qtyNum) || qtyNum <= 0) {
        setRtnError(`${lineLabel}: Enter a valid Return Qty greater than 0.`);
        return;
      }

      itemsPayload.push({
        allocated_order_wa: line.filters.allocated_order_wa.trim(),
        fabric_type: line.fabricType.trim(),
        physical_count: line.filters.physical_count.trim(),
        physical_lot: line.filters.physical_lot.trim(),
        spinner: line.filters.spinner.trim(),
        return_qty: Math.round(qtyNum * 100) / 100,
        reason: line.reason,
        notes: line.note.trim(),
      });
    }

    setSubmittingRtn(true);
    try {
      const client = requireSupabase();
      const batchRes = await client.rpc('submit_return_batch', {
        p_returned_by: currentUser.user_name,
        p_assigned_unit: currentUser.assigned_unit,
        p_items: itemsPayload,
        p_notes: rtnHeaderNotes.trim(),
      });

      if (!batchRes.error && batchRes.data) {
        const payload = batchRes.data as {
          return_no?: string;
          count?: number;
          total_qty?: number;
          return_entries?: ReturnRow[];
        };
        const createdRows = Array.isArray(payload.return_entries) ? payload.return_entries : [];
        if (createdRows.length > 0) {
          setReturnRows((prev) => [...createdRows.slice().reverse(), ...prev]);
          setReceivedDrafts((prev) => {
            const next = { ...prev };
            for (const row of createdRows) {
              next[row.id] = { qty: String(row.return_qty), note: '' };
            }
            return next;
          });
        }
        setRtnSuccess(
          `Return ${payload.return_no ?? ''} logged with ${payload.count ?? createdRows.length} order line(s) (${formatQty(Number(payload.total_qty ?? totalRtnDraftQty))} kg total).`
        );
        setRtnLines([makeRtnLine(allocUid())]);
        setRtnHeaderNotes('');
        return;
      }

      if (batchRes.error && isMissingFunctionError(batchRes.error)) {
        if (itemsPayload.length === 1) {
          const single = itemsPayload[0];
          const combinedNote = rtnHeaderNotes.trim() && single.notes
            ? `${rtnHeaderNotes.trim()} | ${single.notes}`
            : single.notes || rtnHeaderNotes.trim();
          const { data, error } = await client.rpc('submit_return', {
            p_returned_by: currentUser.user_name,
            p_assigned_unit: currentUser.assigned_unit,
            p_allocated_order_wa: single.allocated_order_wa,
            p_fabric_type: single.fabric_type,
            p_physical_count: single.physical_count,
            p_physical_lot: single.physical_lot,
            p_spinner: single.spinner,
            p_return_qty: single.return_qty,
            p_reason: single.reason,
            p_notes: combinedNote,
          });
          if (error) throw error;
          const created = (data as { return_entry?: ReturnRow } | null)?.return_entry;
          if (created) {
            setReturnRows((prev) => [created, ...prev]);
            setReceivedDrafts((prev) => ({
              ...prev,
              [created.id]: { qty: String(created.return_qty), note: '' },
            }));
          }
          setRtnSuccess(
            `Return ${created?.return_no ?? ''} logged for receipt confirmation (${formatQty(single.return_qty)} kg).`
          );
          setRtnLines([makeRtnLine(allocUid())]);
          setRtnHeaderNotes('');
          return;
        }
        setRtnError(
          'Multi-order return SQL function is not installed yet. Run the updated supabase_schema.sql once in Supabase SQL Editor and try again.'
        );
        return;
      }

      throw batchRes.error;
    } catch (err) {
      setRtnError(`[Submit return] ${extractSupabaseError(err, 'Failed to submit yarn return.')}`);
    } finally {
      setSubmittingRtn(false);
    }
  }

  async function handleConfirmReceived(row: ReturnRow) {
    const draft = receivedDrafts[row.id] ?? { qty: String(row.return_qty), note: '' };
    const receivedNum = Number.parseFloat(draft.qty);
    if (!Number.isFinite(receivedNum) || receivedNum <= 0) {
      setReturnActionMsg({ type: 'err', text: `Enter a valid Received Qty for ${row.return_no} (${row.allocated_order_wa}).` });
      return;
    }

    const prevReturns = returnRows;
    const todayDhaka = getDhakaToday();
    setConfirmingReturnId(row.id);
    setReturnActionMsg({
      type: 'ok',
      text: `${row.return_no} (${row.allocated_order_wa}) confirmed received (${formatQty(receivedNum)} kg) — syncing DB...`,
    });
    setReturnRows((curr) =>
      curr.map((r) =>
        r.id === row.id
          ? {
              ...r,
              status: 'Received',
              received_qty: receivedNum,
              received_by: currentUser.user_name,
              received_date: todayDhaka,
            }
          : r
      )
    );
    onPatchCombination(row, { stockDelta: receivedNum });

    try {
      const client = requireSupabase();
      const { data, error } = await client.rpc('confirm_return_received', {
        p_return_no: row.return_no,
        p_receiver_name: currentUser.user_name,
        p_received_qty: receivedNum,
        p_note: draft.note.trim(),
        p_id: row.id,
      });
      if (error) throw error;

      const info = data as { stock_date?: string; created_new_stock_row?: boolean } | null;
      setReturnActionMsg({
        type: 'ok',
        text: `${row.return_no} (${row.allocated_order_wa}) confirmed received (${formatQty(receivedNum)} kg) and added back to today's stock (${info?.stock_date ?? 'today'})${info?.created_new_stock_row ? ' (new row created)' : ''}.`,
      });
    } catch (err) {
      setReturnRows(prevReturns);
      onPatchCombination(row, { stockDelta: -receivedNum });
      setReturnActionMsg({
        type: 'err',
        text: `[Confirm return] ${extractSupabaseError(err, `Failed to confirm receipt for ${row.return_no}.`)}`,
      });
    } finally {
      setConfirmingReturnId(null);
    }
  }

  async function handleDirectDeleteReq(req: RequisitionRow) {
    if (!isSuperAdmin) return;
    setDeletingKey(`req-${req.id}`);
    setReqError(null);
    try {
      const client = requireSupabase();
      const { error } = await client.from('requisitions').delete().eq('id', req.id);
      if (error) throw error;

      await client.from('audit_log').insert({
        action: 'Requisition Deleted (Super Admin)',
        actor: currentUser.user_name,
        reference: req.challan_no,
        details: `Deleted Row #${req.id} | Order: ${req.allocated_order_wa} | ${req.physical_count} · ${req.physical_lot} | Status: ${req.status} | Req Qty: ${req.required_qty} | Issued Qty: ${req.issued_qty}`,
      });

      setRecentReqs((curr) => curr.filter((item) => item.id !== req.id));
      if (req.status === 'Pending Approval' || req.status === 'Approved') {
        onPatchCombination(req, { queuedDelta: -Number(req.required_qty) });
      }
    } catch (err) {
      setReqError(`[Delete requisition] ${extractSupabaseError(err, `Failed to delete ${req.challan_no}.`)}`);
    } finally {
      setDeletingKey(null);
    }
  }

  async function handleDirectDeleteReturn(row: ReturnRow) {
    if (!isSuperAdmin) return;
    setDeletingKey(`rtn-${row.id}`);
    setReturnActionMsg(null);
    try {
      const client = requireSupabase();
      const { error } = await client.from('returns').delete().eq('id', row.id);
      if (error) throw error;

      await client.from('audit_log').insert({
        action: 'Return Entry Deleted (Super Admin)',
        actor: currentUser.user_name,
        reference: row.return_no,
        details: `Deleted Row #${row.id} | Order: ${row.allocated_order_wa} | Status: ${row.status} | Return Qty: ${row.return_qty} | Received Qty: ${row.received_qty}`,
      });

      setReturnRows((curr) => curr.filter((item) => item.id !== row.id));
      setReturnActionMsg({ type: 'ok', text: `Deleted return entry ${row.return_no} (${row.allocated_order_wa}).` });
    } catch (err) {
      setReturnActionMsg({
        type: 'err',
        text: `[Delete return] ${extractSupabaseError(err, `Failed to delete ${row.return_no}.`)}`,
      });
    } finally {
      setDeletingKey(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0F172A]">Requisition Module</h1>
          <div className="mt-0.5 flex flex-wrap items-center gap-3 text-xs text-[#64748B]">
            <span>
              Active Stock Date:{' '}
              <span className="font-mono font-medium text-[#0F172A]">{activeStockDate ?? 'None uploaded'}</span>
            </span>
            {onRefreshDropdowns && (
              <button
                type="button"
                disabled={refreshingStock}
                onClick={async () => {
                  setRefreshingStock(true);
                  try {
                    await onRefreshDropdowns();
                  } finally {
                    setRefreshingStock(false);
                  }
                }}
                className="inline-flex items-center gap-1 font-medium text-[#1E3A5F] hover:underline disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${refreshingStock ? 'animate-spin' : ''}`} />
                {refreshingStock ? 'Syncing...' : 'Refresh Stock'}
              </button>
            )}
          </div>
        </div>

        {/* Clean segmented control for the 2 sub-options */}
        <div className="inline-flex rounded-lg border border-[#CBD5E1] bg-[#F1F5F9] p-1">
          <button
            type="button"
            onClick={() => setSubTab('requisition')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'requisition'
                ? 'bg-white text-[#0F172A] shadow-sm'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            1. Yarn Requisition
          </button>
          <button
            type="button"
            onClick={() => setSubTab('return')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              subTab === 'return'
                ? 'bg-white text-[#0F172A] shadow-sm'
                : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            2. Return Received
          </button>
        </div>
      </div>

      {subTab === 'requisition' ? (
        <div className="space-y-6">
          <section className="rounded-lg border border-[#E2E8F0] bg-white p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-[#0F172A]">1. Yarn Requisition</h2>
                <p className="mt-0.5 text-xs text-[#64748B]">
                  Add up to {MAX_LINES_PER_CHALLAN} orders under a single Challan Number. Atomic validation prevents over-booking.
                </p>
              </div>
              <span className="font-mono text-xs font-medium text-[#475569] tabular-nums whitespace-nowrap">
                Orders: {reqLines.length} / {MAX_LINES_PER_CHALLAN}
              </span>
            </div>

            <form onSubmit={handleSubmitRequisition} className="mt-5 space-y-5">
              {/* Shared Challan Header */}
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label className="block text-xs font-medium text-[#334155]">Requester Name</label>
                  <input
                    type="text"
                    readOnly
                    value={currentUser.user_name}
                    className="mt-1.5 w-full rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 text-sm text-[#334155]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#334155]">Assigned Unit</label>
                  <input
                    type="text"
                    readOnly
                    value={currentUser.assigned_unit || 'Unassigned'}
                    className="mt-1.5 w-full rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 text-sm text-[#334155]"
                  />
                </div>
                <div>
                  <label htmlFor="req-header-notes" className="block text-xs font-medium text-[#334155]">
                    Challan Remarks (optional)
                  </label>
                  <input
                    id="req-header-notes"
                    type="text"
                    value={reqHeaderNotes}
                    onChange={(e) => setReqHeaderNotes(e.target.value)}
                    placeholder="Shared remarks for all orders in this challan"
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  />
                </div>
              </div>

              {/* Dynamic Order Lines (1..10) */}
              <div className="space-y-4">
                {reqLines.map((line, index) => {
                  const stats = lineStatsMap.get(line.uid);
                  const hasOrder = Boolean(line.filters.allocated_order_wa);
                  return (
                    <div
                      key={line.uid}
                      className="rounded-lg border border-[#CBD5E1] bg-[#F8FAFC]/60 p-4 space-y-4"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] pb-2.5">
                        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
                          <span className="font-semibold text-[#0F172A]">Order Line {index + 1}</span>
                          {hasOrder && (
                            <span className="font-mono text-[11px] tabular-nums text-[#475569]">
                              Stock:{' '}
                              <strong className="text-[#0F172A]">
                                {loadingOrder && stats?.matchedCount === 0 ? '...' : formatQty(stats?.stock ?? 0)}
                              </strong>
                              {' · '}Que:{' '}
                              <strong className="text-[#B45309]">
                                {loadingOrder && stats?.matchedCount === 0 ? '...' : formatQty(stats?.queued ?? 0)}
                              </strong>
                              {' · '}Max:{' '}
                              <strong className={(stats?.max ?? 0) > 0 ? 'text-[#15803D]' : 'text-[#B91C1C]'}>
                                {loadingOrder && stats?.matchedCount === 0 ? '...' : formatQty(stats?.max ?? 0)}
                              </strong>
                            </span>
                          )}
                        </div>
                        {reqLines.length > 1 && (
                          <button
                            type="button"
                            onClick={() => removeReqLine(line.uid)}
                            className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEF2F2] whitespace-nowrap shrink-0"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Remove
                          </button>
                        )}
                      </div>

                      <DependentYarnFilters
                        idPrefix={`req-${line.uid}`}
                        combinations={combinations}
                        availableOrders={availableOrders}
                        availableCounts={availableCounts}
                        availableSpinners={availableSpinners}
                        loadingOrder={loadingOrder}
                        onOrderSelected={onEnsureOrderLoaded}
                        value={line.filters}
                        onChange={(next) => {
                          updateReqLine(line.uid, { filters: next });
                          setReqError(null);
                        }}
                        required
                        resetChildrenOnOrderClear
                      />

                      <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                        <div>
                          <label htmlFor={`req-fabric-${line.uid}`} className="block text-xs font-medium text-[#334155]">
                            Fabric Type <span className="text-[#B91C1C]">*</span>
                          </label>
                          <input
                            id={`req-fabric-${line.uid}`}
                            type="text"
                            required
                            value={line.fabricType}
                            onChange={(e) => updateReqLine(line.uid, { fabricType: e.target.value })}
                            placeholder="e.g. Single Jersey 160 GSM"
                            className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                          />
                        </div>
                        <div>
                          <label htmlFor={`req-qty-${line.uid}`} className="block text-xs font-medium text-[#334155]">
                            Required Qty (kg) <span className="text-[#B91C1C]">*</span>
                          </label>
                          <input
                            id={`req-qty-${line.uid}`}
                            type="number"
                            step="0.01"
                            min="0.01"
                            required
                            value={line.requiredQty}
                            onChange={(e) => updateReqLine(line.uid, { requiredQty: e.target.value })}
                            placeholder="0.00"
                            className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 font-mono text-sm text-[#0F172A] tabular-nums focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                          />
                        </div>
                        <div>
                          <label htmlFor={`req-note-${line.uid}`} className="block text-xs font-medium text-[#334155]">
                            Line Remark
                          </label>
                          <input
                            id={`req-note-${line.uid}`}
                            type="text"
                            value={line.note}
                            onChange={(e) => updateReqLine(line.uid, { note: e.target.value })}
                            placeholder="Optional machine / batch note"
                            className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                          />
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={addReqLine}
                  disabled={reqLines.length >= MAX_LINES_PER_CHALLAN}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-medium text-[#1E3A5F] hover:bg-[#F1F5F9] disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Another Order ({reqLines.length}/{MAX_LINES_PER_CHALLAN})
                </button>

                {reqLines.length >= MAX_LINES_PER_CHALLAN && (
                  <span className="text-[11px] text-[#B45309]">
                    Maximum {MAX_LINES_PER_CHALLAN} orders per challan reached.
                  </span>
                )}
              </div>

              {reqError && (
                <div className="flex items-start gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#991B1B]">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{reqError}</span>
                </div>
              )}

              {reqSuccess && (
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-[#BBF7D0] bg-[#F0FDF4] px-3.5 py-3 text-xs text-[#166534]">
                  <div className="flex items-center gap-2 font-medium">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>
                      Submitted <span className="font-mono font-semibold">{formatMrsNo(reqSuccess.challanNo)}</span> with{' '}
                      <span className="font-mono">{reqSuccess.count}</span> order line{reqSuccess.count === 1 ? '' : 's'} · Total{' '}
                      <span className="font-mono">{formatQty(reqSuccess.totalQty)} kg</span> (Pending Approval).
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => onPrintChallan(reqSuccess.firstRow)}
                    className="inline-flex items-center gap-1.5 rounded-md bg-white px-3 py-1.5 text-xs font-medium text-[#166534] border border-[#86EFAC] hover:bg-[#DCFCE7] whitespace-nowrap shrink-0"
                  >
                    <Printer className="h-3.5 w-3.5" />
                    Print MRS
                  </button>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E8F0] pt-4">
                <div className="text-xs text-[#475569] tabular-nums">
                  Total Lines: <span className="font-mono font-semibold text-[#0F172A]">{reqLines.length}</span>
                  {' · '}Total Qty:{' '}
                  <span className="font-mono font-semibold text-[#0F172A]">{formatQty(totalReqDraftQty)} kg</span>
                </div>

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setReqLines([makeReqLine(allocUid())]);
                      setReqHeaderNotes('');
                      setReqError(null);
                    }}
                    className="rounded-md border border-[#CBD5E1] bg-white px-4 py-2 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
                  >
                    Clear All
                  </button>
                  <button
                    type="submit"
                    disabled={submittingReq}
                    className="rounded-md bg-[#1E3A5F] px-5 py-2 text-xs font-medium text-white transition-colors hover:bg-[#162C49] disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {submittingReq
                      ? 'Submitting...'
                      : reqLines.length > 1
                      ? `Submit Challan (${reqLines.length} Orders)`
                      : 'Submit Requisition'}
                  </button>
                </div>
              </div>
            </form>
          </section>

          {/* Recent Requisitions */}
          <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-white">
            <div className="flex items-center justify-between border-b border-[#E2E8F0] px-5 py-3">
              <h3 className="text-xs font-semibold text-[#334155]">
                Recent Requisitions ({filteredRecentReqs.length})
              </h3>
              <button
                type="button"
                onClick={() => void fetchRecentRequisitions()}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#475569] hover:text-[#0F172A] active:scale-[0.98]"
              >
                <RefreshCw className={`h-3 w-3 ${loadingReqs ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            <RequisitionFilterBar
              idPrefix="rec"
              value={reqTableFilters}
              onChange={setReqTableFilters}
              statusOptions={[
                { value: 'All', label: 'All', count: reqStatusCounts.All },
                { value: 'Pending Approval', label: 'Pending', count: reqStatusCounts['Pending Approval'] },
                { value: 'Approved', label: 'Approved', count: reqStatusCounts.Approved },
                { value: 'Issued', label: 'Issued', count: reqStatusCounts.Issued },
                { value: 'Rejected', label: 'Rejected', count: reqStatusCounts.Rejected },
              ]}
              orderSuggestions={orderSuggestions}
              countSuggestions={countSuggestions}
              fabricSuggestions={fabricSuggestions}
              onDownloadExcel={() => void handleExportRecentReqs()}
              exportDisabled={filteredRecentReqs.length === 0}
              exporting={exportingReqs}
            />

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569]">
                    <th className="px-4 py-2.5 whitespace-nowrap">MRS No</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Date</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Order WA</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Count / Lot</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Spinner</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Fabric</th>
                    <th className="px-4 py-2.5 text-right whitespace-nowrap">Req. Qty</th>
                    <th className="px-4 py-2.5 text-right whitespace-nowrap">Issued Qty</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Status</th>
                    <th className="px-4 py-2.5 text-right whitespace-nowrap">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F5F9]">
                  {filteredRecentReqs.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="px-4 py-8 text-center text-[#64748B]">
                        {loadingReqs
                          ? 'Loading requisitions...'
                          : recentReqs.length === 0
                          ? 'No requisitions submitted yet.'
                          : 'No requisitions match the selected filters.'}
                      </td>
                    </tr>
                  ) : (
                    filteredRecentReqs.map((req) => {
                      const totalLines = challanTotals.get(req.challan_no) ?? 1;
                      return (
                        <tr key={req.id} className="hover:bg-[#F8FAFC]">
                          <td className="px-4 py-2.5 font-mono font-medium text-[#0F172A] whitespace-nowrap">
                            <div>{formatMrsNo(req.challan_no)}</div>
                            {totalLines > 1 && (
                              <div className="text-[10px] font-normal text-[#64748B] tabular-nums">
                                Line {req.line_no ?? 1}/{totalLines}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-[#475569] tabular-nums whitespace-nowrap">
                            {req.created_date}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-[#334155] whitespace-nowrap">
                            {req.allocated_order_wa}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-[#334155] whitespace-nowrap">
                            {req.physical_count} · {req.physical_lot}
                          </td>
                          <td className="px-4 py-2.5 text-[#334155] whitespace-nowrap">{req.spinner}</td>
                          <td className="px-4 py-2.5 text-[#475569] whitespace-nowrap">{req.fabric_type}</td>
                          <td className="px-4 py-2.5 text-right font-mono font-medium tabular-nums whitespace-nowrap">
                            {formatQty(req.required_qty)}
                          </td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap text-[#334155]">
                            {Number(req.issued_qty) > 0 ? formatQty(req.issued_qty) : '—'}
                          </td>
                          <td className="px-4 py-2.5">
                            <StatusText status={req.status} />
                          </td>
                          <td className="px-4 py-2.5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center justify-end gap-1.5">
                              {isSuperAdmin && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => setSuperAdminTarget({ kind: 'requisition', row: req })}
                                    className="inline-flex items-center gap-1 rounded border border-[#FDE68A] bg-[#FFFBEB] px-2 py-1 text-[11px] font-medium text-[#92400E] hover:bg-[#FEF3C7]"
                                  >
                                    <Pencil className="h-3 w-3" />
                                    Edit
                                  </button>
                                  <InlineDeleteButton
                                    busy={deletingKey === `req-${req.id}`}
                                    onConfirm={() => handleDirectDeleteReq(req)}
                                    title={`Delete ${req.challan_no} (${req.allocated_order_wa})`}
                                  />
                                </>
                              )}
                              <button
                                type="button"
                                onClick={() => onPrintChallan(req)}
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
        </div>
      ) : (
        <div className="space-y-6">
          {/* Option 2: Multi-order Return Received Entry Form */}
          <section className="rounded-lg border border-[#E2E8F0] bg-white p-5 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h2 className="text-sm font-semibold text-[#0F172A]">2. Return Received</h2>
                <p className="mt-0.5 text-xs text-[#64748B]">
                  Log up to {MAX_LINES_PER_CHALLAN} returned yarn orders under one Return Challan Number. Stock is credited back once confirmed received.
                </p>
              </div>
              <span className="font-mono text-xs font-medium text-[#475569] tabular-nums whitespace-nowrap">
                Orders: {rtnLines.length} / {MAX_LINES_PER_CHALLAN}
              </span>
            </div>

            <form onSubmit={handleSubmitReturn} className="mt-5 space-y-5">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                <div>
                  <label className="block text-xs font-medium text-[#334155]">Returned By</label>
                  <input
                    type="text"
                    readOnly
                    value={currentUser.user_name}
                    className="mt-1.5 w-full rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 text-sm text-[#334155]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[#334155]">Assigned Unit</label>
                  <input
                    type="text"
                    readOnly
                    value={currentUser.assigned_unit || 'Unassigned'}
                    className="mt-1.5 w-full rounded-md border border-[#E2E8F0] bg-[#F8FAFC] px-3 py-2 text-sm text-[#334155]"
                  />
                </div>
                <div>
                  <label htmlFor="rtn-header-notes" className="block text-xs font-medium text-[#334155]">
                    Return Challan Remarks (optional)
                  </label>
                  <input
                    id="rtn-header-notes"
                    type="text"
                    value={rtnHeaderNotes}
                    onChange={(e) => setRtnHeaderNotes(e.target.value)}
                    placeholder="Shared remarks for all return lines"
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  />
                </div>
              </div>

              <div className="space-y-4">
                {rtnLines.map((line, index) => (
                  <div
                    key={line.uid}
                    className="rounded-lg border border-[#CBD5E1] bg-[#F8FAFC]/60 p-4 space-y-4"
                  >
                    <div className="flex items-center justify-between gap-2 border-b border-[#E2E8F0] pb-2.5">
                      <span className="text-xs font-semibold text-[#0F172A]">Order Line {index + 1}</span>
                      {rtnLines.length > 1 && (
                        <button
                          type="button"
                          onClick={() => removeRtnLine(line.uid)}
                          className="inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEF2F2] whitespace-nowrap shrink-0"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                          Remove
                        </button>
                      )}
                    </div>

                    <DependentYarnFilters
                      idPrefix={`rtn-${line.uid}`}
                      combinations={combinations}
                      availableOrders={availableOrders}
                      availableCounts={availableCounts}
                      availableSpinners={availableSpinners}
                      loadingOrder={loadingOrder}
                      onOrderSelected={onEnsureOrderLoaded}
                      value={line.filters}
                      onChange={(next) => {
                        updateRtnLine(line.uid, { filters: next });
                        setRtnError(null);
                      }}
                      required
                      resetChildrenOnOrderClear
                    />

                    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                      <div>
                        <label htmlFor={`rtn-fabric-${line.uid}`} className="block text-xs font-medium text-[#334155]">
                          Fabric Type <span className="text-[#B91C1C]">*</span>
                        </label>
                        <input
                          id={`rtn-fabric-${line.uid}`}
                          type="text"
                          required
                          value={line.fabricType}
                          onChange={(e) => updateRtnLine(line.uid, { fabricType: e.target.value })}
                          placeholder="e.g. Rib 1x1 210 GSM"
                          className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                        />
                      </div>
                      <div>
                        <label htmlFor={`rtn-reason-${line.uid}`} className="block text-xs font-medium text-[#334155]">
                          Reason <span className="text-[#B91C1C]">*</span>
                        </label>
                        <select
                          id={`rtn-reason-${line.uid}`}
                          value={line.reason}
                          onChange={(e) => updateRtnLine(line.uid, { reason: e.target.value as ReturnReason })}
                          className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                        >
                          {RETURN_REASONS.map((r) => (
                            <option key={r} value={r}>
                              {r}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div>
                        <label htmlFor={`rtn-qty-${line.uid}`} className="block text-xs font-medium text-[#334155]">
                          Return Qty (kg) <span className="text-[#B91C1C]">*</span>
                        </label>
                        <input
                          id={`rtn-qty-${line.uid}`}
                          type="number"
                          step="0.01"
                          min="0.01"
                          required
                          value={line.returnQty}
                          onChange={(e) => updateRtnLine(line.uid, { returnQty: e.target.value })}
                          placeholder="0.00"
                          className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 font-mono text-sm text-[#0F172A] tabular-nums focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                        />
                      </div>
                      <div>
                        <label htmlFor={`rtn-note-${line.uid}`} className="block text-xs font-medium text-[#334155]">
                          Line Remark
                        </label>
                        <input
                          id={`rtn-note-${line.uid}`}
                          type="text"
                          value={line.note}
                          onChange={(e) => updateRtnLine(line.uid, { note: e.target.value })}
                          placeholder="Cone condition or note"
                          className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                        />
                      </div>
                    </div>
                  </div>
                ))}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <button
                  type="button"
                  onClick={addRtnLine}
                  disabled={rtnLines.length >= MAX_LINES_PER_CHALLAN}
                  className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3.5 py-2 text-xs font-medium text-[#1E3A5F] hover:bg-[#F1F5F9] disabled:cursor-not-allowed disabled:opacity-50 whitespace-nowrap shrink-0"
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add Another Order ({rtnLines.length}/{MAX_LINES_PER_CHALLAN})
                </button>

                {rtnLines.length >= MAX_LINES_PER_CHALLAN && (
                  <span className="text-[11px] text-[#B45309]">
                    Maximum {MAX_LINES_PER_CHALLAN} orders per return challan reached.
                  </span>
                )}
              </div>

              {rtnError && (
                <div className="flex items-start gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#991B1B]">
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{rtnError}</span>
                </div>
              )}

              {rtnSuccess && (
                <div className="flex items-center gap-2 rounded-md border border-[#BBF7D0] bg-[#F0FDF4] px-3 py-2.5 text-xs font-medium text-[#166534]">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{rtnSuccess}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#E2E8F0] pt-4">
                <div className="text-xs text-[#475569] tabular-nums">
                  Total Lines: <span className="font-mono font-semibold text-[#0F172A]">{rtnLines.length}</span>
                  {' · '}Total Return Qty:{' '}
                  <span className="font-mono font-semibold text-[#0F172A]">{formatQty(totalRtnDraftQty)} kg</span>
                </div>

                <div className="flex items-center gap-3">
                  <button
                    type="button"
                    onClick={() => {
                      setRtnLines([makeRtnLine(allocUid())]);
                      setRtnHeaderNotes('');
                      setRtnError(null);
                    }}
                    className="rounded-md border border-[#CBD5E1] bg-white px-4 py-2 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
                  >
                    Clear All
                  </button>
                  <button
                    type="submit"
                    disabled={submittingRtn}
                    className="rounded-md bg-[#1E3A5F] px-5 py-2 text-xs font-medium text-white transition-colors hover:bg-[#162C49] disabled:opacity-50 whitespace-nowrap shrink-0"
                  >
                    {submittingRtn
                      ? 'Saving Return...'
                      : rtnLines.length > 1
                      ? `Submit Return (${rtnLines.length} Orders)`
                      : 'Submit Return Entry'}
                  </button>
                </div>
              </div>
            </form>
          </section>

          {/* Return Received Log with Confirm Received Action */}
          <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-white">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] px-5 py-3">
              <h3 className="text-xs font-semibold text-[#334155]">Return Received Log</h3>
              <button
                type="button"
                onClick={() => void fetchReturns()}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#475569] hover:text-[#0F172A]"
              >
                <RefreshCw className={`h-3 w-3 ${loadingReturns ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            {returnActionMsg && (
              <div
                className={`border-b px-5 py-2.5 text-xs ${
                  returnActionMsg.type === 'ok'
                    ? 'border-[#BBF7D0] bg-[#F0FDF4] text-[#166534]'
                    : 'border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]'
                }`}
              >
                {returnActionMsg.text}
              </div>
            )}

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569]">
                    <th className="px-4 py-2.5 whitespace-nowrap">Return No</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Date</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Returned By</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Order WA</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Count / Lot</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Spinner</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Reason</th>
                    <th className="px-4 py-2.5 text-right whitespace-nowrap">Return Qty</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Status</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Confirm Receipt</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F5F9]">
                  {returnRows.length === 0 ? (
                    <tr>
                      <td colSpan={10} className="px-4 py-8 text-center text-[#64748B]">
                        {loadingReturns ? 'Loading return log...' : 'No yarn return entries logged yet.'}
                      </td>
                    </tr>
                  ) : (
                    returnRows.map((row) => {
                      const draft = receivedDrafts[row.id] ?? { qty: String(row.return_qty), note: '' };
                      const isBusy = confirmingReturnId === row.id;
                      const totalLines = returnTotals.get(row.return_no) ?? 1;
                      return (
                        <tr key={row.id} className="hover:bg-[#F8FAFC]">
                          <td className="px-4 py-2.5 font-mono font-medium text-[#0F172A] whitespace-nowrap">
                            <div>{row.return_no}</div>
                            {totalLines > 1 && (
                              <div className="text-[10px] font-normal text-[#64748B] tabular-nums">
                                Line {row.line_no ?? 1}/{totalLines}
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-[#475569] tabular-nums whitespace-nowrap">
                            {row.return_date}
                          </td>
                          <td className="px-4 py-2.5 text-[#334155] whitespace-nowrap">
                            {row.returned_by}
                            {row.assigned_unit ? ` · ${row.assigned_unit}` : ''}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-[#334155] whitespace-nowrap">
                            {row.allocated_order_wa}
                          </td>
                          <td className="px-4 py-2.5 font-mono text-[#334155] whitespace-nowrap">
                            {row.physical_count} · {row.physical_lot}
                          </td>
                          <td className="px-4 py-2.5 text-[#334155] whitespace-nowrap">{row.spinner}</td>
                          <td className="px-4 py-2.5 text-[#475569] whitespace-nowrap">{row.reason}</td>
                          <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                            {formatQty(row.return_qty)}
                          </td>
                          <td className="px-4 py-2.5">
                            <StatusText status={row.status} />
                          </td>
                          <td className="px-4 py-2.5 whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              {row.status === 'Pending Receipt' ? (
                                <>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0.01"
                                    aria-label={`Received qty for ${row.return_no} line ${row.line_no ?? 1}`}
                                    value={draft.qty}
                                    onChange={(e) =>
                                      setReceivedDrafts((prev) => ({
                                        ...prev,
                                        [row.id]: { ...draft, qty: e.target.value },
                                      }))
                                    }
                                    className="w-20 rounded border border-[#CBD5E1] px-2 py-1 font-mono text-xs tabular-nums focus:border-[#1E3A5F] focus:outline-none"
                                  />
                                  <input
                                    type="text"
                                    placeholder="Note"
                                    aria-label={`Receipt note for ${row.return_no} line ${row.line_no ?? 1}`}
                                    value={draft.note}
                                    onChange={(e) =>
                                      setReceivedDrafts((prev) => ({
                                        ...prev,
                                        [row.id]: { ...draft, note: e.target.value },
                                      }))
                                    }
                                    className="w-24 rounded border border-[#CBD5E1] px-2 py-1 text-xs focus:border-[#1E3A5F] focus:outline-none"
                                  />
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => void handleConfirmReceived(row)}
                                    className="rounded bg-[#15803D] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#166534] disabled:opacity-50 whitespace-nowrap shrink-0"
                                  >
                                    {isBusy ? 'Saving...' : 'Confirm Received'}
                                  </button>
                                </>
                              ) : (
                                <span className="text-[11px] text-[#64748B] font-mono tabular-nums">
                                  {formatQty(row.received_qty)} kg · {row.received_by}
                                </span>
                              )}
                              {isSuperAdmin && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => setSuperAdminTarget({ kind: 'return', row })}
                                    className="inline-flex items-center gap-1 rounded border border-[#FDE68A] bg-[#FFFBEB] px-2 py-1 text-[11px] font-medium text-[#92400E] hover:bg-[#FEF3C7]"
                                  >
                                    <Pencil className="h-3 w-3" />
                                    Edit
                                  </button>
                                  <InlineDeleteButton
                                    busy={deletingKey === `rtn-${row.id}`}
                                    onConfirm={() => handleDirectDeleteReturn(row)}
                                    title={`Delete ${row.return_no} (${row.allocated_order_wa})`}
                                  />
                                </>
                              )}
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
        </div>
      )}

      {superAdminTarget && isSuperAdmin && (
        <SuperAdminEditModal
          target={superAdminTarget}
          currentUser={currentUser}
          onClose={() => setSuperAdminTarget(null)}
          onSaved={(kind, updated) => {
            if (kind === 'requisition') {
              const r = updated as RequisitionRow;
              setRecentReqs((curr) => curr.map((item) => (item.id === r.id ? r : item)));
              setReqSuccess(null);
              setReqError(null);
            } else if (kind === 'return') {
              const r = updated as ReturnRow;
              setReturnRows((curr) => curr.map((item) => (item.id === r.id ? r : item)));
              setReturnActionMsg({
                type: 'ok',
                text: `Updated return entry ${r.return_no} (${r.allocated_order_wa}).`,
              });
            }
          }}
          onDeleted={(kind, id) => {
            if (kind === 'requisition') {
              const removed = recentReqs.find((item) => item.id === id);
              setRecentReqs((curr) => curr.filter((item) => item.id !== id));
              if (
                removed &&
                (removed.status === 'Pending Approval' || removed.status === 'Approved')
              ) {
                onPatchCombination(removed, { queuedDelta: -Number(removed.required_qty) });
              }
            } else if (kind === 'return') {
              setReturnRows((curr) => curr.filter((item) => item.id !== id));
              setReturnActionMsg({ type: 'ok', text: `Deleted return entry #${id}.` });
            }
          }}
        />
      )}
    </div>
  );
}
