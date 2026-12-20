import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Upload, ChevronLeft, ChevronRight, RefreshCw, AlertCircle, CheckCircle2, FileSpreadsheet, Pencil } from 'lucide-react';
import { DependentYarnFilters } from './DependentYarnFilters';
import { SuperAdminEditModal } from './SuperAdminEditModal';
import { formatQty, getDhakaToday } from '../lib/date';
import { parseStockFile } from '../lib/sheetParser';
import { extractSupabaseError, requireSupabase } from '../lib/supabase';
import {
  isAdminRole,
  isSuperAdminUser,
  type AppUser,
  type StockCombination,
  type StockSummaryRow,
  type YarnFilterSelection,
} from '../types';
import type { ParsedStockInsertRow } from '../lib/sheetParser';

interface StockSummaryViewProps {
  currentUser: AppUser;
  combinations: StockCombination[];
  availableOrders?: string[];
  availableCounts?: string[];
  availableSpinners?: string[];
  loadingOrder?: boolean;
  onEnsureOrderLoaded?: (order: string) => Promise<void>;
  activeStockDate: string | null;
  onRefreshStockMeta: (includeAllDates?: boolean, forceNetwork?: boolean) => Promise<void>;
  onStockUploadedLocally: (uploadDate: string, uploadedRows: ParsedStockInsertRow[]) => Promise<void>;
}

const PAGE_SIZE = 100;
const UPLOAD_CHUNK_SIZE = 250;
const BLANK_STATUS_TOKEN = '__BLANK__';

const SELECT_WITH_RETURN =
  'id, upload_date, allocated_order_wa, spinner, physical_lot, physical_count, order_status, shipment_closed, issued_qty, excess_issue, return_received_qty, stock_qty, created_at';
const SELECT_WITHOUT_RETURN =
  'id, upload_date, allocated_order_wa, spinner, physical_lot, physical_count, order_status, shipment_closed, issued_qty, excess_issue, stock_qty, created_at';

interface StockSubtotals {
  issued_qty: number;
  excess_issue: number;
  return_received_qty: number;
  stock_qty: number;
  row_count: number;
  order_statuses: string[];
}

function isMissingColumnError(err: unknown, columnName: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; message?: string };
  return (
    e.code === '42703' ||
    e.code === 'PGRST204' ||
    new RegExp(columnName, 'i').test(e.message ?? '')
  );
}

export function StockSummaryView({
  currentUser,
  combinations,
  availableOrders,
  availableCounts,
  availableSpinners,
  loadingOrder,
  onEnsureOrderLoaded,
  activeStockDate,
  onRefreshStockMeta,
  onStockUploadedLocally,
}: StockSummaryViewProps) {
  const todayDhaka = getDhakaToday();

  // Table & filter state
  const [showPreviousDates, setShowPreviousDates] = useState(false);
  const [filters, setFilters] = useState<YarnFilterSelection>({
    allocated_order_wa: '',
    physical_count: '',
    physical_lot: '',
    spinner: '',
  });
  const [orderStatusFilter, setOrderStatusFilter] = useState('');
  const [orderStatusOptions, setOrderStatusOptions] = useState<string[]>([]);
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState<StockSummaryRow[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [effectiveDate, setEffectiveDate] = useState<string | null>(activeStockDate);
  const [isFallbackDate, setIsFallbackDate] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasReturnReceivedCol, setHasReturnReceivedCol] = useState(true);
  const [serverSubtotals, setServerSubtotals] = useState<StockSubtotals | null>(null);
  const [loadingSubtotals, setLoadingSubtotals] = useState(false);
  const [statsRpcAvailable, setStatsRpcAvailable] = useState<boolean | null>(null);
  const [editingRow, setEditingRow] = useState<StockSummaryRow | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // Upload state
  const [showUploadPanel, setShowUploadPanel] = useState(false);
  const [uploadDate, setUploadDate] = useState(todayDhaka);
  const [replaceSameDate, setReplaceSameDate] = useState(true);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<{ done: number; total: number; phase: string } | null>(null);
  const [uploadResult, setUploadResult] = useState<{
    message: string;
    sheetName: string;
    headerRow: number;
    skipped: number;
    ignoredNames: string[];
    columns: Record<string, string>;
  } | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Strictly Admin / Super Admin only for Yarn Summary uploads
  const canUpload = isAdminRole(currentUser.user_type);
  const isSuperAdmin = isSuperAdminUser(currentUser);

  const fetchSubtotals = useCallback(
    async (targetDate: string | null) => {
      if (!showPreviousDates && !targetDate) {
        setServerSubtotals({
          issued_qty: 0,
          excess_issue: 0,
          return_received_qty: 0,
          stock_qty: 0,
          row_count: 0,
          order_statuses: [],
        });
        return;
      }
      setLoadingSubtotals(true);
      try {
        const client = requireSupabase();
        const { data, error: rpcErr } = await client.rpc('get_stock_summary_stats', {
          p_upload_date: showPreviousDates ? null : targetDate,
          p_include_all_dates: showPreviousDates,
          p_order: filters.allocated_order_wa.trim() || null,
          p_count: filters.physical_count.trim() || null,
          p_lot: filters.physical_lot.trim() || null,
          p_spinner: filters.spinner.trim() || null,
          p_order_status: orderStatusFilter || null,
        });
        if (rpcErr) {
          setStatsRpcAvailable(false);
          setServerSubtotals(null);
          return;
        }
        const payload = data as Partial<StockSubtotals> | null;
        if (payload) {
          const statuses = Array.isArray(payload.order_statuses)
            ? payload.order_statuses.filter((s): s is string => typeof s === 'string')
            : [];
          setStatsRpcAvailable(true);
          setServerSubtotals({
            issued_qty: Number(payload.issued_qty ?? 0),
            excess_issue: Number(payload.excess_issue ?? 0),
            return_received_qty: Number(payload.return_received_qty ?? 0),
            stock_qty: Number(payload.stock_qty ?? 0),
            row_count: Number(payload.row_count ?? 0),
            order_statuses: statuses,
          });
          setOrderStatusOptions((prev) => {
            const merged = new Set<string>(statuses);
            if (!orderStatusFilter) return Array.from(merged).sort();
            for (const p of prev) merged.add(p);
            return Array.from(merged).sort();
          });
        }
      } catch {
        setStatsRpcAvailable(false);
        setServerSubtotals(null);
      } finally {
        setLoadingSubtotals(false);
      }
    },
    [filters, orderStatusFilter, showPreviousDates]
  );

  const fetchStockRows = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const client = requireSupabase();

      // Determine effective upload date if not showing previous dates
      let targetDate: string | null = null;
      let fallbackUsed = false;

      if (!showPreviousDates) {
        const { data: todayCheck, error: todayErr } = await client
          .from('stock_summary')
          .select('id')
          .eq('upload_date', todayDhaka)
          .limit(1);
        if (todayErr) throw todayErr;

        if (todayCheck && todayCheck.length > 0) {
          targetDate = todayDhaka;
        } else {
          const { data: latestRow, error: latestErr } = await client
            .from('stock_summary')
            .select('upload_date')
            .order('upload_date', { ascending: false })
            .limit(1);
          if (latestErr) throw latestErr;

          if (latestRow && latestRow.length > 0) {
            targetDate = String(latestRow[0].upload_date);
            fallbackUsed = targetDate !== todayDhaka;
          } else {
            targetDate = null;
          }
        }
      }

      setEffectiveDate(targetDate);
      setIsFallbackDate(fallbackUsed);

      if (!showPreviousDates && !targetDate) {
        setRows([]);
        setTotalCount(0);
        setServerSubtotals({
          issued_qty: 0,
          excess_issue: 0,
          return_received_qty: 0,
          stock_qty: 0,
          row_count: 0,
          order_statuses: [],
        });
        setLoading(false);
        return;
      }

      // Kick off exact server-side subtotals in parallel (never fetches all 368k rows to browser)
      void fetchSubtotals(targetDate);

      const buildFilteredQuery = (selectCols: string, withCount: boolean) => {
        let q = withCount
          ? client
              .from('stock_summary')
              .select(selectCols, { count: showPreviousDates ? 'estimated' : 'exact' })
          : client.from('stock_summary').select(selectCols);
        if (!showPreviousDates && targetDate) {
          q = q.eq('upload_date', targetDate);
        }
        if (filters.allocated_order_wa.trim()) {
          q = q.eq('allocated_order_wa', filters.allocated_order_wa.trim());
        }
        if (filters.physical_count.trim()) {
          q = q.eq('physical_count', filters.physical_count.trim());
        }
        if (filters.physical_lot.trim()) {
          q = q.eq('physical_lot', filters.physical_lot.trim());
        }
        if (filters.spinner.trim()) {
          q = q.eq('spinner', filters.spinner.trim());
        }
        if (orderStatusFilter === BLANK_STATUS_TOKEN) {
          q = q.or('order_status.is.null,order_status.eq.');
        } else if (orderStatusFilter) {
          q = q.eq('order_status', orderStatusFilter);
        }
        return q;
      };

      const from = page * PAGE_SIZE;
      const to = from + PAGE_SIZE - 1;

      const runPagedQuery = async (selectCols: string) => {
        const query = buildFilteredQuery(selectCols, true);
        const orderedQuery = showPreviousDates
          ? query
              .order('upload_date', { ascending: false })
              .order('allocated_order_wa', { ascending: true })
              .order('physical_count', { ascending: true })
              .order('physical_lot', { ascending: true })
          : query
              .order('allocated_order_wa', { ascending: true })
              .order('physical_count', { ascending: true })
              .order('physical_lot', { ascending: true });
        return orderedQuery.range(from, to);
      };

      let useReturnCol = hasReturnReceivedCol;
      let res = await runPagedQuery(useReturnCol ? SELECT_WITH_RETURN : SELECT_WITHOUT_RETURN);

      if (res.error && useReturnCol && isMissingColumnError(res.error, 'return_received_qty')) {
        useReturnCol = false;
        setHasReturnReceivedCol(false);
        res = await runPagedQuery(SELECT_WITHOUT_RETURN);
      }

      if (res.error) {
        const isTimeout =
          res.error.code === '57014' || /statement timeout/i.test(res.error.message || '');
        if (isTimeout) {
          const fastCols = useReturnCol ? SELECT_WITH_RETURN : SELECT_WITHOUT_RETURN;
          const fastQuery = buildFilteredQuery(fastCols, false);
          const { data: fastData, error: fastErr } = await fastQuery
            .order('id', { ascending: true })
            .range(from, to + 1);
          if (fastErr) throw fastErr;
          const list = ((fastData as unknown as StockSummaryRow[]) ?? []);
          const sliced = list.slice(0, PAGE_SIZE);
          const hasMore = list.length > PAGE_SIZE;
          setRows(sliced);
          setTotalCount(from + sliced.length + (hasMore ? 1 : 0));
          return;
        }
        throw res.error;
      }

      const loadedRows = (res.data as unknown as StockSummaryRow[]) ?? [];
      setRows(loadedRows);
      setTotalCount(res.count ?? 0);

      // Keep distinct statuses populated even if stats RPC isn't installed yet
      if (loadedRows.length > 0) {
        setOrderStatusOptions((prev) => {
          const merged = new Set(prev);
          let changed = false;
          for (const r of loadedRows) {
            const val = (r.order_status ?? '').trim();
            if (val && !merged.has(val)) {
              merged.add(val);
              changed = true;
            }
          }
          return changed ? Array.from(merged).sort() : prev;
        });
      }
    } catch (err) {
      setError(`[Load stock table] ${extractSupabaseError(err, 'Failed to load stock summary rows.')}`);
    } finally {
      setLoading(false);
    }
  }, [fetchSubtotals, filters, hasReturnReceivedCol, orderStatusFilter, page, showPreviousDates, todayDhaka]);

  useEffect(() => {
    void fetchStockRows();
  }, [fetchStockRows]);

  // Only switch cache when showPreviousDates toggles (cached locally after first load)
  const prevShowPrevRef = useRef(showPreviousDates);
  useEffect(() => {
    if (prevShowPrevRef.current !== showPreviousDates) {
      prevShowPrevRef.current = showPreviousDates;
      void onRefreshStockMeta(showPreviousDates, false);
    }
  }, [showPreviousDates, onRefreshStockMeta]);

  function handleFiltersChange(next: YarnFilterSelection) {
    setFilters(next);
    setPage(0);
  }

  function clearAllFilters() {
    setFilters({
      allocated_order_wa: '',
      physical_count: '',
      physical_lot: '',
      spinner: '',
    });
    setOrderStatusFilter('');
    setPage(0);
  }

  async function handleUploadSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!selectedFile) {
      setUploadError('Select an .xlsx, .xls, .xlsb, or .csv stock summary file first.');
      return;
    }
    if (!uploadDate) {
      setUploadError('Select a valid Upload Date.');
      return;
    }

    setUploading(true);
    setUploadError(null);
    setUploadResult(null);
    setUploadProgress({ done: 0, total: 0, phase: 'Parsing workbook with SheetJS 0.20.3...' });

    try {
      const parsed = await parseStockFile(selectedFile, uploadDate);
      const client = requireSupabase();

      if (replaceSameDate) {
        // Delete existing rows for uploadDate in adaptive batches so large dates never hit 3s timeout
        let deletedTotal = 0;
        let deleteBatchSize = 500;
        while (true) {
          setUploadProgress({
            done: 0,
            total: parsed.rows.length,
            phase:
              deletedTotal > 0
                ? `Cleared ${deletedTotal.toLocaleString()} existing rows for ${uploadDate}...`
                : `Checking existing rows for ${uploadDate}...`,
          });

          const { data: idBatch, error: selectErr } = await client
            .from('stock_summary')
            .select('id')
            .eq('upload_date', uploadDate)
            .limit(deleteBatchSize);
          if (selectErr) {
            throw new Error(`[Clear date ${uploadDate}] ${selectErr.message}`);
          }
          if (!idBatch || idBatch.length === 0) break;

          const ids = idBatch.map((r) => r.id);
          const { error: delErr } = await client
            .from('stock_summary')
            .delete()
            .in('id', ids);

          if (delErr) {
            const isTimeout =
              delErr.code === '57014' || /statement timeout/i.test(delErr.message || '');
            if (isTimeout && deleteBatchSize > 100) {
              deleteBatchSize = 100;
              continue;
            }
            throw new Error(`[Delete batch for ${uploadDate}] ${delErr.message}`);
          }

          deletedTotal += ids.length;
          if (ids.length < deleteBatchSize) break;
        }
      }

      const total = parsed.rows.length;
      let inserted = 0;

      const insertChunkResilient = async (chunk: typeof parsed.rows) => {
        const { error: insErr } = await client.from('stock_summary').insert(chunk);
        if (!insErr) return;
        const isTimeout =
          insErr.code === '57014' || /statement timeout/i.test(insErr.message || '');
        if (isTimeout && chunk.length > 50) {
          const SUB_CHUNK = 50;
          for (let j = 0; j < chunk.length; j += SUB_CHUNK) {
            const sub = chunk.slice(j, j + SUB_CHUNK);
            const { error: subErr } = await client.from('stock_summary').insert(sub);
            if (subErr) throw new Error(`[Insert rows] ${subErr.message}`);
          }
          return;
        }
        throw new Error(`[Insert rows] ${insErr.message}`);
      };

      for (let i = 0; i < total; i += UPLOAD_CHUNK_SIZE) {
        const chunk = parsed.rows.slice(i, i + UPLOAD_CHUNK_SIZE);
        setUploadProgress({
          done: inserted,
          total,
          phase: `Uploading rows ${i + 1}–${Math.min(i + chunk.length, total)} of ${total}...`,
        });
        await insertChunkResilient(chunk);
        inserted += chunk.length;
        setUploadProgress({
          done: inserted,
          total,
          phase: `Inserted ${inserted.toLocaleString()} of ${total.toLocaleString()} rows`,
        });
      }

      await client.from('audit_log').insert({
        action: 'Stock Summary Uploaded',
        actor: currentUser.user_name,
        reference: uploadDate,
        details: `File: ${selectedFile.name} | Sheet: ${parsed.sheetName} | Rows: ${total} | Replaced existing: ${replaceSameDate ? 'Yes' : 'No'} | Stock deducted: Never`,
      });

      setUploadResult({
        message: `Uploaded ${total.toLocaleString()} rows for ${uploadDate} (${replaceSameDate ? 'replaced existing date rows' : 'appended'}). No stock was deducted.`,
        sheetName: parsed.sheetName,
        headerRow: parsed.headerRowIndex,
        skipped: parsed.skippedBlankRows,
        ignoredNames: parsed.ignoredDefinedNames,
        columns: parsed.detectedColumns,
      });

      setSelectedFile(null);
      if (fileInputRef.current) fileInputRef.current.value = '';
      setPage(0);
      // Rebuild dropdown cache directly in the browser from the uploaded rows (zero download egress!)
      await onStockUploadedLocally(uploadDate, parsed.rows);
      await fetchStockRows();
    } catch (err) {
      setUploadError(`[Stock upload] ${extractSupabaseError(err, 'Stock upload failed. Verify file format and try again.')}`);
    } finally {
      setUploading(false);
    }
  }

  const totalPages = Math.max(1, Math.ceil(totalCount / PAGE_SIZE));
  const startRow = totalCount === 0 ? 0 : page * PAGE_SIZE + 1;
  const endRow = Math.min((page + 1) * PAGE_SIZE, totalCount);
  const hasFilters = Boolean(
    filters.allocated_order_wa ||
      filters.physical_count ||
      filters.physical_lot ||
      filters.spinner ||
      orderStatusFilter
  );

  const pageSubtotals = useMemo<StockSubtotals>(() => {
    let issued = 0;
    let excess = 0;
    let retRecv = 0;
    let stock = 0;
    for (const r of rows) {
      issued += Number(r.issued_qty || 0);
      excess += Number(r.excess_issue || 0);
      retRecv += Number(r.return_received_qty || 0);
      stock += Number(r.stock_qty || 0);
    }
    return {
      issued_qty: Math.round(issued * 100) / 100,
      excess_issue: Math.round(excess * 100) / 100,
      return_received_qty: Math.round(retRecv * 100) / 100,
      stock_qty: Math.round(stock * 100) / 100,
      row_count: rows.length,
      order_statuses: [],
    };
  }, [rows]);

  const displayedSubtotals: StockSubtotals = serverSubtotals ?? pageSubtotals;
  const isPageFallbackSubtotal = serverSubtotals === null;
  const colSpanCount = 10 + (showPreviousDates ? 1 : 0) + (isSuperAdmin ? 1 : 0);
  const labelColSpan = 6 + (showPreviousDates ? 1 : 0);

  const progressPct =
    uploadProgress && uploadProgress.total > 0
      ? Math.round((uploadProgress.done / uploadProgress.total) * 100)
      : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0F172A]">
            Daily Yarn Stock Summary
          </h1>
          <p className="mt-0.5 text-xs text-[#64748B]">
            {showPreviousDates ? (
              <span>Showing all uploaded dates</span>
            ) : effectiveDate ? (
              <span>
                Active Date: <span className="font-mono font-medium text-[#0F172A]">{effectiveDate}</span>
                {isFallbackDate && (
                  <span className="text-[#B45309]">
                    {' '}· Fallback to most recent upload (no rows yet for {todayDhaka})
                  </span>
                )}
              </span>
            ) : (
              <span>No stock summary uploaded yet · Business Date: {todayDhaka}</span>
            )}
          </p>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              void onRefreshStockMeta(showPreviousDates, true);
              void fetchStockRows();
            }}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-xs font-medium text-[#334155] transition-colors hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          {canUpload && (
            <button
              type="button"
              onClick={() => setShowUploadPanel((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-[#162C49] whitespace-nowrap shrink-0"
            >
              <Upload className="h-3.5 w-3.5" />
              {showUploadPanel ? 'Hide Upload' : 'Upload Daily Stock'}
            </button>
          )}
        </div>
      </div>

      {/* Collapsible Upload Panel */}
      {showUploadPanel && canUpload && (
        <section className="rounded-lg border border-[#CBD5E1] bg-white p-5">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] pb-3">
            <div className="flex items-center gap-2">
              <FileSpreadsheet className="h-4 w-4 text-[#1E3A5F]" />
              <h2 className="text-sm font-semibold text-[#0F172A]">
                Upload Daily Yarn Stock File (.xlsx, .xls, .xlsb, .csv)
              </h2>
            </div>
            <span className="text-xs text-[#64748B]">
              Batch insert: 250 rows/chunk · Never deducts stock on upload
            </span>
          </div>

          <form onSubmit={handleUploadSubmit} className="mt-4 space-y-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
              <div>
                <label htmlFor="upload-date" className="block text-xs font-medium text-[#334155]">
                  Upload Date (Asia/Dhaka)
                </label>
                <input
                  id="upload-date"
                  type="date"
                  required
                  value={uploadDate}
                  onChange={(e) => setUploadDate(e.target.value)}
                  className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 font-mono text-sm text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                />
              </div>

              <div className="md:col-span-2">
                <label htmlFor="stock-file" className="block text-xs font-medium text-[#334155]">
                  Workbook or CSV File
                </label>
                <input
                  ref={fileInputRef}
                  id="stock-file"
                  type="file"
                  accept=".xlsx,.xls,.xlsb,.csv"
                  onChange={(e) => {
                    setSelectedFile(e.target.files?.[0] ?? null);
                    setUploadError(null);
                    setUploadResult(null);
                  }}
                  className="mt-1.5 block w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs text-[#334155] file:mr-3 file:rounded file:border-0 file:bg-[#F1F5F9] file:px-3 file:py-1 file:text-xs file:font-medium file:text-[#0F172A] hover:file:bg-[#E2E8F0]"
                />
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4">
              <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#334155]">
                <input
                  type="checkbox"
                  checked={replaceSameDate}
                  onChange={(e) => setReplaceSameDate(e.target.checked)}
                  className="h-4 w-4 rounded border-[#CBD5E1] text-[#1E3A5F] focus:ring-[#1E3A5F]"
                />
                <span>Replace existing rows for the same Upload Date</span>
              </label>

              <button
                type="submit"
                disabled={uploading || !selectedFile}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-4 py-2 text-xs font-medium text-white transition-colors hover:bg-[#162C49] disabled:opacity-50 whitespace-nowrap shrink-0"
              >
                <Upload className="h-3.5 w-3.5" />
                {uploading ? 'Uploading...' : 'Parse & Upload'}
              </button>
            </div>

            {uploading && uploadProgress && (
              <div className="space-y-1.5 rounded-md border border-[#E2E8F0] bg-[#F8FAFC] p-3">
                <div className="flex items-center justify-between text-xs text-[#334155]">
                  <span>{uploadProgress.phase}</span>
                  <span className="font-mono tabular-nums">
                    {uploadProgress.total > 0 ? `${progressPct}%` : '...'}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded bg-[#E2E8F0]">
                  <div
                    className="h-full bg-[#1E3A5F] transition-all duration-150"
                    style={{ width: `${Math.max(progressPct, uploadProgress.total === 0 ? 15 : 0)}%` }}
                  />
                </div>
              </div>
            )}

            {uploadError && (
              <div className="flex items-start gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#991B1B]">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{uploadError}</span>
              </div>
            )}

            {uploadResult && (
              <div className="space-y-1.5 rounded-md border border-[#BBF7D0] bg-[#F0FDF4] px-3 py-2.5 text-xs text-[#166534]">
                <div className="flex items-center gap-1.5 font-medium">
                  <CheckCircle2 className="h-4 w-4 shrink-0" />
                  <span>{uploadResult.message}</span>
                </div>
                <div className="text-[11px] text-[#15803D]">
                  Sheet: <span className="font-mono">{uploadResult.sheetName}</span> · Header row:{' '}
                  <span className="font-mono">{uploadResult.headerRow}</span> · Blank rows skipped:{' '}
                  <span className="font-mono">{uploadResult.skipped}</span>
                </div>
                <div className="text-[11px] text-[#15803D]">
                  Mapped columns:{' '}
                  {Object.entries(uploadResult.columns)
                    .map(([k, v]) => `${k}←"${v}"`)
                    .join(', ')}
                </div>
                {uploadResult.ignoredNames.length > 0 && (
                  <div className="text-[11px] text-[#15803D]">
                    Skipped unused Excel defined names: <span className="font-mono">{uploadResult.ignoredNames.join(', ')}</span>
                  </div>
                )}
              </div>
            )}
          </form>
        </section>
      )}

      {/* Searchable Dependent Filter Bar */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white p-5">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs font-semibold text-[#334155]">
            Search &amp; Filter Stock (Dependent Dropdowns)
          </span>
          <div className="flex flex-wrap items-center gap-4">
            <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-[#334155]">
              <input
                type="checkbox"
                checked={showPreviousDates}
                onChange={(e) => {
                  setShowPreviousDates(e.target.checked);
                  setPage(0);
                }}
                className="h-4 w-4 rounded border-[#CBD5E1] text-[#1E3A5F] focus:ring-[#1E3A5F]"
              />
              <span>Show previous upload dates</span>
            </label>
            {hasFilters && (
              <button
                type="button"
                onClick={clearAllFilters}
                className="text-xs font-medium text-[#1E3A5F] hover:underline"
              >
                Reset filters
              </button>
            )}
          </div>
        </div>

        <DependentYarnFilters
          idPrefix="summary"
          combinations={combinations}
          availableOrders={availableOrders}
          availableCounts={availableCounts}
          availableSpinners={availableSpinners}
          loadingOrder={loadingOrder}
          onOrderSelected={onEnsureOrderLoaded}
          value={filters}
          onChange={handleFiltersChange}
        />

        {/* Order Status Filter */}
        <div className="mt-4 grid grid-cols-1 gap-4 border-t border-[#F1F5F9] pt-4 sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <label htmlFor="summary-order-status" className="mb-1.5 flex items-center justify-between text-xs font-medium text-[#334155]">
              <span>Order Status</span>
              <span className="font-mono text-[10px] font-normal text-[#64748B] tabular-nums">
                {orderStatusOptions.length}
              </span>
            </label>
            <select
              id="summary-order-status"
              value={orderStatusFilter}
              onChange={(e) => {
                setOrderStatusFilter(e.target.value);
                setPage(0);
              }}
              className="w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-xs text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
            >
              <option value="">All Order Statuses</option>
              <option value={BLANK_STATUS_TOKEN}>(blank)</option>
              {orderStatusOptions.map((st) => (
                <option key={st} value={st}>
                  {st}
                </option>
              ))}
            </select>
          </div>
        </div>
      </section>

      {/* Schema migration notice if return_received_qty or stats RPC isn't installed yet */}
      {(!hasReturnReceivedCol || statsRpcAvailable === false) && (
        <div className="flex items-start gap-2 rounded-md border border-[#FDE68A] bg-[#FFFBEB] px-4 py-2.5 text-xs text-[#92400E]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {!hasReturnReceivedCol
              ? 'The return_received_qty column is not in Supabase yet. Run the updated supabase_schema.sql once in Supabase SQL Editor to track Return Received quantities and full-dataset subtotals.'
              : 'Subtotals currently show the loaded page only. Run the updated supabase_schema.sql once in Supabase SQL Editor to enable full-dataset server subtotals.'}
          </span>
        </div>
      )}

      {/* Action notice */}
      {notice && (
        <div className="flex items-center gap-2 rounded-md border border-[#BBF7D0] bg-[#F0FDF4] px-4 py-2.5 text-xs text-[#166534]">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          <span>{notice}</span>
        </div>
      )}

      {/* Error State */}
      {error && (
        <div className="flex items-start gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-4 py-3 text-xs text-[#991B1B]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Filtered Subtotals Bar */}
      <section className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-lg border border-[#E2E8F0] bg-white px-4 py-3">
          <div className="text-[11px] font-medium text-[#64748B]">
            Subtotal · Issued Qty
          </div>
          <div className="mt-1 font-mono text-base font-semibold text-[#0F172A] tabular-nums">
            {loadingSubtotals && isPageFallbackSubtotal ? '...' : `${formatQty(displayedSubtotals.issued_qty)} kg`}
          </div>
          <div className="mt-0.5 text-[10px] text-[#94A3B8]">
            {isPageFallbackSubtotal ? 'Current page subtotal' : `All ${displayedSubtotals.row_count.toLocaleString()} filtered rows`}
          </div>
        </div>
        <div className="rounded-lg border border-[#E2E8F0] bg-white px-4 py-3">
          <div className="text-[11px] font-medium text-[#64748B]">
            Subtotal · Excess Issue
          </div>
          <div className={`mt-1 font-mono text-base font-semibold tabular-nums ${displayedSubtotals.excess_issue > 0 ? 'text-[#B45309]' : 'text-[#0F172A]'}`}>
            {loadingSubtotals && isPageFallbackSubtotal ? '...' : `${formatQty(displayedSubtotals.excess_issue)} kg`}
          </div>
          <div className="mt-0.5 text-[10px] text-[#94A3B8]">
            {isPageFallbackSubtotal ? 'Current page subtotal' : `All ${displayedSubtotals.row_count.toLocaleString()} filtered rows`}
          </div>
        </div>
        <div className="rounded-lg border border-[#E2E8F0] bg-white px-4 py-3">
          <div className="text-[11px] font-medium text-[#64748B]">
            Subtotal · Return Received
          </div>
          <div className={`mt-1 font-mono text-base font-semibold tabular-nums ${displayedSubtotals.return_received_qty > 0 ? 'text-[#15803D]' : 'text-[#0F172A]'}`}>
            {loadingSubtotals && isPageFallbackSubtotal ? '...' : `${formatQty(displayedSubtotals.return_received_qty)} kg`}
          </div>
          <div className="mt-0.5 text-[10px] text-[#94A3B8]">
            {hasReturnReceivedCol ? 'Added back to stock' : 'Pending SQL migration'}
          </div>
        </div>
        <div className="rounded-lg border border-[#E2E8F0] bg-white px-4 py-3">
          <div className="text-[11px] font-medium text-[#64748B]">
            Subtotal · Stock Qty
          </div>
          <div className={`mt-1 font-mono text-base font-semibold tabular-nums ${displayedSubtotals.stock_qty <= 0 ? 'text-[#B91C1C]' : 'text-[#1E3A5F]'}`}>
            {loadingSubtotals && isPageFallbackSubtotal ? '...' : `${formatQty(displayedSubtotals.stock_qty)} kg`}
          </div>
          <div className="mt-0.5 text-[10px] text-[#94A3B8]">
            {isPageFallbackSubtotal ? 'Current page subtotal' : `All ${displayedSubtotals.row_count.toLocaleString()} filtered rows`}
          </div>
        </div>
      </section>

      {/* Paginated Stock Table */}
      <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#E2E8F0] px-5 py-3">
          <div className="font-mono text-xs text-[#475569] tabular-nums">
            Showing {startRow.toLocaleString()}–{endRow.toLocaleString()} of {totalCount.toLocaleString()} rows
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={page === 0 || loading}
              onClick={() => setPage((p) => Math.max(0, p - 1))}
              className="inline-flex items-center gap-1 rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              <ChevronLeft className="h-3.5 w-3.5" />
              Prev
            </button>
            <span className="font-mono text-xs text-[#475569] tabular-nums px-1">
              Page {totalCount === 0 ? 0 : page + 1} / {totalCount === 0 ? 0 : totalPages}
            </span>
            <button
              type="button"
              disabled={page + 1 >= totalPages || loading}
              onClick={() => setPage((p) => p + 1)}
              className="inline-flex items-center gap-1 rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] disabled:opacity-40 whitespace-nowrap shrink-0"
            >
              Next
              <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569]">
                {showPreviousDates && <th className="px-4 py-2.5 whitespace-nowrap">Upload Date</th>}
                <th className="px-4 py-2.5 whitespace-nowrap">Order Number (WA)</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Yarn Count</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Yarn Lot</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Spinner</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Order Status</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Ship. Closed</th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">Issued Qty</th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">Excess Issue</th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">Return Received</th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">Stock Qty</th>
                {isSuperAdmin && <th className="px-4 py-2.5 text-right whitespace-nowrap">Action</th>}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F1F5F9]">
              {loading ? (
                Array.from({ length: 8 }).map((_, i) => (
                  <tr key={i} className="animate-pulse">
                    {showPreviousDates && (
                      <td className="px-4 py-2.5"><div className="h-3.5 w-20 rounded bg-[#E2E8F0]" /></td>
                    )}
                    <td className="px-4 py-2.5"><div className="h-3.5 w-28 rounded bg-[#E2E8F0]" /></td>
                    <td className="px-4 py-2.5"><div className="h-3.5 w-20 rounded bg-[#E2E8F0]" /></td>
                    <td className="px-4 py-2.5"><div className="h-3.5 w-20 rounded bg-[#E2E8F0]" /></td>
                    <td className="px-4 py-2.5"><div className="h-3.5 w-28 rounded bg-[#E2E8F0]" /></td>
                    <td className="px-4 py-2.5"><div className="h-3.5 w-16 rounded bg-[#E2E8F0]" /></td>
                    <td className="px-4 py-2.5"><div className="h-3.5 w-12 rounded bg-[#E2E8F0]" /></td>
                    <td className="px-4 py-2.5 text-right"><div className="ml-auto h-3.5 w-16 rounded bg-[#E2E8F0]" /></td>
                    <td className="px-4 py-2.5 text-right"><div className="ml-auto h-3.5 w-14 rounded bg-[#E2E8F0]" /></td>
                    <td className="px-4 py-2.5 text-right"><div className="ml-auto h-3.5 w-14 rounded bg-[#E2E8F0]" /></td>
                    <td className="px-4 py-2.5 text-right"><div className="ml-auto h-3.5 w-16 rounded bg-[#E2E8F0]" /></td>
                    {isSuperAdmin && (
                      <td className="px-4 py-2.5 text-right"><div className="ml-auto h-3.5 w-12 rounded bg-[#E2E8F0]" /></td>
                    )}
                  </tr>
                ))
              ) : rows.length === 0 ? (
                <tr>
                  <td
                    colSpan={colSpanCount}
                    className="px-4 py-12 text-center text-sm text-[#64748B]"
                  >
                    {hasFilters
                      ? 'No stock rows match your selected Order / Count / Lot / Spinner / Status filters.'
                      : 'No stock summary rows available yet. Upload a daily stock file (.xlsx, .xls, .xlsb, or .csv) to begin.'}
                  </td>
                </tr>
              ) : (
                rows.map((row) => (
                  <tr key={row.id} className="hover:bg-[#F8FAFC] transition-colors">
                    {showPreviousDates && (
                      <td className="px-4 py-2.5 font-mono text-[#475569] tabular-nums whitespace-nowrap">
                        {row.upload_date}
                      </td>
                    )}
                    <td className="px-4 py-2.5 font-mono font-medium text-[#0F172A] whitespace-nowrap">
                      {row.allocated_order_wa}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[#334155] whitespace-nowrap">
                      {row.physical_count || '—'}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-[#334155] whitespace-nowrap">
                      {row.physical_lot || '—'}
                    </td>
                    <td className="px-4 py-2.5 text-[#334155] whitespace-nowrap">
                      {row.spinner || '—'}
                    </td>
                    <td className="px-4 py-2.5 text-[#475569] whitespace-nowrap">
                      {row.order_status || '—'}
                    </td>
                    <td className="px-4 py-2.5 text-[#475569] whitespace-nowrap">
                      {row.shipment_closed || '—'}
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-[#334155] tabular-nums whitespace-nowrap">
                      {formatQty(row.issued_qty)}
                    </td>
                    <td
                      className={`px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap ${
                        Number(row.excess_issue) > 0 ? 'font-medium text-[#B45309]' : 'text-[#64748B]'
                      }`}
                    >
                      {formatQty(row.excess_issue)}
                    </td>
                    <td
                      className={`px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap ${
                        Number(row.return_received_qty ?? 0) > 0
                          ? 'font-medium text-[#15803D]'
                          : 'text-[#64748B]'
                      }`}
                    >
                      {formatQty(row.return_received_qty ?? 0)}
                    </td>
                    <td
                      className={`px-4 py-2.5 text-right font-mono font-semibold tabular-nums whitespace-nowrap ${
                        Number(row.stock_qty) <= 0 ? 'text-[#B91C1C]' : 'text-[#0F172A]'
                      }`}
                    >
                      {formatQty(row.stock_qty)}
                    </td>
                    {isSuperAdmin && (
                      <td className="px-4 py-2.5 text-right whitespace-nowrap">
                        <button
                          type="button"
                          onClick={() => {
                            setNotice(null);
                            setEditingRow(row);
                          }}
                          className="inline-flex items-center gap-1 rounded border border-[#CBD5E1] bg-white px-2 py-1 text-[11px] font-medium text-[#334155] hover:bg-[#F1F5F9]"
                        >
                          <Pencil className="h-3 w-3" />
                          Edit
                        </button>
                      </td>
                    )}
                  </tr>
                ))
              )}
            </tbody>
            {!loading && rows.length > 0 && (
              <tfoot>
                <tr className="border-t-2 border-[#CBD5E1] bg-[#F8FAFC] text-xs font-semibold text-[#0F172A]">
                  <td colSpan={labelColSpan} className="px-4 py-2.5 text-right text-[11px] text-[#475569]">
                    {isPageFallbackSubtotal
                      ? `Page Subtotal (${rows.length} rows)`
                      : `Filtered Subtotal (${displayedSubtotals.row_count.toLocaleString()} rows)`}
                  </td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                    {formatQty(displayedSubtotals.issued_qty)}
                  </td>
                  <td
                    className={`px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap ${
                      displayedSubtotals.excess_issue > 0 ? 'text-[#B45309]' : 'text-[#334155]'
                    }`}
                  >
                    {formatQty(displayedSubtotals.excess_issue)}
                  </td>
                  <td
                    className={`px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap ${
                      displayedSubtotals.return_received_qty > 0 ? 'text-[#15803D]' : 'text-[#334155]'
                    }`}
                  >
                    {formatQty(displayedSubtotals.return_received_qty)}
                  </td>
                  <td
                    className={`px-4 py-2.5 text-right font-mono tabular-nums whitespace-nowrap ${
                      displayedSubtotals.stock_qty <= 0 ? 'text-[#B91C1C]' : 'text-[#1E3A5F]'
                    }`}
                  >
                    {formatQty(displayedSubtotals.stock_qty)}
                  </td>
                  {isSuperAdmin && <td className="px-4 py-2.5" />}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </section>

      {editingRow && isSuperAdmin && (
        <SuperAdminEditModal
          target={{ kind: 'stock', row: editingRow, hasReturnReceivedCol }}
          currentUser={currentUser}
          onClose={() => setEditingRow(null)}
          onSaved={(_kind, updated) => {
            const s = updated as StockSummaryRow;
            setRows((curr) => curr.map((r) => (r.id === s.id ? s : r)));
            setNotice(`Updated stock row #${s.id} (${s.allocated_order_wa}).`);
            void fetchSubtotals(effectiveDate);
          }}
          onDeleted={(_kind, id) => {
            setRows((curr) => curr.filter((r) => r.id !== id));
            setTotalCount((c) => Math.max(0, c - 1));
            setNotice(`Deleted stock row #${id}.`);
            void fetchSubtotals(effectiveDate);
          }}
        />
      )}
    </div>
  );
}
