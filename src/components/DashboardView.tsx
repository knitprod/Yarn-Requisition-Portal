import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  LabelList,
  Legend,
  AreaChart,
  Area,
} from 'recharts';
import {
  RefreshCw,
  RotateCcw,
  Calendar,
  Building2,
  Printer,
  Database,
  AlertCircle,
  Lock,
} from 'lucide-react';
import { extractSupabaseError, requireSupabase } from '../lib/supabase';
import type { RequisitionRow, ReturnRow } from '../types';

interface DashboardViewProps {
  activeStockDate: string | null;
}

interface RankedItem {
  name: string;
  qty: number;
}

interface DashboardStockStats {
  active_date: string | null;
  total_stock_qty: number;
  total_rows: number;
  total_issued_in_stock: number;
  total_excess_issue: number;
  unique_orders: number;
  unique_spinners: number;
  spinner_top_10: RankedItem[];
  spinner_other_qty: number;
  order_top_10: RankedItem[];
}

interface UnitQtyItem {
  unit: string;
  qty: number;
}

interface UnitReturnItem {
  unit: string;
  good_qty: number;
  unusable_qty: number;
  total_qty: number;
}

interface DailyTrendItem {
  date: string;
  requisition_qty: number;
  issued_qty: number;
  return_qty: number;
}

interface StatusBreakdownItem {
  status: string;
  count: number;
  qty: number;
}

interface ReturnReasonItem {
  reason: string;
  count: number;
  qty: number;
  category: 'Good' | 'Unusable';
}

interface DashboardActivityStats {
  total_requisition_qty: number;
  requisition_count: number;
  pending_approval_count: number;
  pending_approval_qty: number;
  approved_not_issued_count: number;
  approved_not_issued_qty: number;
  rejected_count: number;
  rejected_qty: number;
  total_issued_qty: number;
  issued_count: number;
  total_return_received_qty: number;
  return_received_count: number;
  pending_return_count: number;
  pending_return_qty: number;
  good_return_qty: number;
  unusable_return_qty: number;
  unit_requisitions: UnitQtyItem[];
  unit_issued: UnitQtyItem[];
  unit_returns: UnitReturnItem[];
  daily_trend: DailyTrendItem[];
  status_breakdown: StatusBreakdownItem[];
  return_reasons: ReturnReasonItem[];
  available_units: string[];
}

const PIE_COLORS = [
  '#1E3A5F',
  '#2563EB',
  '#0F766E',
  '#3B82F6',
  '#D97706',
  '#475569',
  '#0284C7',
  '#059669',
  '#B45309',
  '#64748B',
];

const UNUSABLE_REASON_REGEX = /(damaged|unusable|rewinding|scrap|waste)/i;

function isUnusableReturnReason(reason: string): boolean {
  return UNUSABLE_REASON_REGEX.test(reason ?? '');
}

function fmtKg(val: number, decimals = 0): string {
  const num = Number.isFinite(val) ? val : 0;
  return num.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function fmtCompact(val: number): string {
  const num = Number.isFinite(val) ? val : 0;
  if (Math.abs(num) >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (Math.abs(num) >= 10_000) return `${(num / 1_000).toFixed(1)}k`;
  if (Number.isInteger(num)) return num.toLocaleString('en-US');
  return num.toLocaleString('en-US', { maximumFractionDigits: 1 });
}

function fmtBarTop(val: unknown): string {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num) || num === 0) return '';
  return fmtCompact(num);
}

function shortDateLabel(isoDate: string): string {
  if (!isoDate || isoDate.length < 10) return isoDate;
  const [, mm, dd] = isoDate.split('-');
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mIdx = Number(mm) - 1;
  return `${dd} ${months[mIdx] ?? mm}`;
}

function truncateLabel(text: string, max = 14): string {
  const clean = String(text ?? '').trim();
  if (clean.length <= max) return clean;
  return `${clean.slice(0, max - 1)}…`;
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

function parseStockStats(raw: unknown): DashboardStockStats {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const spinnerArr = Array.isArray(obj.spinner_top_10) ? obj.spinner_top_10 : [];
  const orderArr = Array.isArray(obj.order_top_10) ? obj.order_top_10 : [];
  return {
    active_date: obj.active_date ? String(obj.active_date) : null,
    total_stock_qty: Number(obj.total_stock_qty ?? 0),
    total_rows: Number(obj.total_rows ?? 0),
    total_issued_in_stock: Number(obj.total_issued_in_stock ?? 0),
    total_excess_issue: Number(obj.total_excess_issue ?? 0),
    unique_orders: Number(obj.unique_orders ?? 0),
    unique_spinners: Number(obj.unique_spinners ?? 0),
    spinner_top_10: spinnerArr.map((it) => {
      const r = it as Record<string, unknown>;
      return { name: String(r.name ?? ''), qty: Number(r.qty ?? 0) };
    }),
    spinner_other_qty: Number(obj.spinner_other_qty ?? 0),
    order_top_10: orderArr.map((it) => {
      const r = it as Record<string, unknown>;
      return { name: String(r.name ?? ''), qty: Number(r.qty ?? 0) };
    }),
  };
}

function parseActivityStats(raw: unknown): DashboardActivityStats {
  const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  return {
    total_requisition_qty: Number(obj.total_requisition_qty ?? 0),
    requisition_count: Number(obj.requisition_count ?? 0),
    pending_approval_count: Number(obj.pending_approval_count ?? 0),
    pending_approval_qty: Number(obj.pending_approval_qty ?? 0),
    approved_not_issued_count: Number(obj.approved_not_issued_count ?? 0),
    approved_not_issued_qty: Number(obj.approved_not_issued_qty ?? 0),
    rejected_count: Number(obj.rejected_count ?? 0),
    rejected_qty: Number(obj.rejected_qty ?? 0),
    total_issued_qty: Number(obj.total_issued_qty ?? 0),
    issued_count: Number(obj.issued_count ?? 0),
    total_return_received_qty: Number(obj.total_return_received_qty ?? 0),
    return_received_count: Number(obj.return_received_count ?? 0),
    pending_return_count: Number(obj.pending_return_count ?? 0),
    pending_return_qty: Number(obj.pending_return_qty ?? 0),
    good_return_qty: Number(obj.good_return_qty ?? 0),
    unusable_return_qty: Number(obj.unusable_return_qty ?? 0),
    unit_requisitions: (Array.isArray(obj.unit_requisitions) ? obj.unit_requisitions : []).map((x) => {
      const r = x as Record<string, unknown>;
      return { unit: String(r.unit ?? 'Unassigned'), qty: Number(r.qty ?? 0) };
    }),
    unit_issued: (Array.isArray(obj.unit_issued) ? obj.unit_issued : []).map((x) => {
      const r = x as Record<string, unknown>;
      return { unit: String(r.unit ?? 'Unassigned'), qty: Number(r.qty ?? 0) };
    }),
    unit_returns: (Array.isArray(obj.unit_returns) ? obj.unit_returns : []).map((x) => {
      const r = x as Record<string, unknown>;
      return {
        unit: String(r.unit ?? 'Unassigned'),
        good_qty: Number(r.good_qty ?? 0),
        unusable_qty: Number(r.unusable_qty ?? 0),
        total_qty: Number(r.total_qty ?? 0),
      };
    }),
    daily_trend: (Array.isArray(obj.daily_trend) ? obj.daily_trend : []).map((x) => {
      const r = x as Record<string, unknown>;
      return {
        date: String(r.date ?? ''),
        requisition_qty: Number(r.requisition_qty ?? 0),
        issued_qty: Number(r.issued_qty ?? 0),
        return_qty: Number(r.return_qty ?? 0),
      };
    }),
    status_breakdown: (Array.isArray(obj.status_breakdown) ? obj.status_breakdown : []).map((x) => {
      const r = x as Record<string, unknown>;
      return {
        status: String(r.status ?? ''),
        count: Number(r.count ?? 0),
        qty: Number(r.qty ?? 0),
      };
    }),
    return_reasons: (Array.isArray(obj.return_reasons) ? obj.return_reasons : []).map((x) => {
      const r = x as Record<string, unknown>;
      return {
        reason: String(r.reason ?? 'Other'),
        count: Number(r.count ?? 0),
        qty: Number(r.qty ?? 0),
        category: r.category === 'Unusable' ? 'Unusable' : 'Good',
      };
    }),
    available_units: (Array.isArray(obj.available_units) ? obj.available_units : []).map((x) => String(x)),
  };
}

function aggregateActivityClientSide(
  reqs: Pick<RequisitionRow, 'created_date' | 'issued_date' | 'assigned_unit' | 'required_qty' | 'issued_qty' | 'status'>[],
  rets: Pick<ReturnRow, 'return_date' | 'received_date' | 'assigned_unit' | 'return_qty' | 'received_qty' | 'reason' | 'status'>[],
  userUnits: string[],
  filterDate: string,
  filterMonth: string,
  filterUnit: string
): DashboardActivityStats {
  const unitKey = filterUnit.trim().toLowerCase();
  const activeMonth = filterDate ? '' : filterMonth.trim();

  const matchesDate = (d: string | null | undefined) => {
    const val = (d ?? '').slice(0, 10);
    if (filterDate) return val === filterDate;
    if (activeMonth) return val.startsWith(activeMonth);
    return true;
  };
  const matchesUnit = (u: string | null | undefined) => {
    if (!unitKey) return true;
    return (u ?? '').trim().toLowerCase() === unitKey;
  };

  const unitMap = new Map<string, string>();
  const addUnit = (raw: string | null | undefined) => {
    const clean = (raw ?? '').trim();
    if (clean && !unitMap.has(clean.toLowerCase())) {
      unitMap.set(clean.toLowerCase(), clean);
    }
  };
  reqs.forEach((r) => addUnit(r.assigned_unit));
  rets.forEach((r) => addUnit(r.assigned_unit));
  userUnits.forEach((u) => addUnit(u));

  let totalReqQty = 0;
  let reqCount = 0;
  let pendingAppCount = 0;
  let pendingAppQty = 0;
  let approvedCount = 0;
  let approvedQty = 0;
  let rejectedCount = 0;
  let rejectedQty = 0;
  let totalIssuedQty = 0;
  let issuedCount = 0;

  const unitReqMap = new Map<string, { unit: string; qty: number }>();
  const unitIssMap = new Map<string, { unit: string; qty: number }>();
  const statusMap = new Map<string, { count: number; qty: number }>([
    ['Pending Approval', { count: 0, qty: 0 }],
    ['Approved', { count: 0, qty: 0 }],
    ['Issued', { count: 0, qty: 0 }],
    ['Rejected', { count: 0, qty: 0 }],
  ]);
  const trendMap = new Map<string, DailyTrendItem>();

  const bumpTrend = (d: string, field: 'requisition_qty' | 'issued_qty' | 'return_qty', amount: number) => {
    if (!d) return;
    const key = d.slice(0, 10);
    const cur = trendMap.get(key) ?? { date: key, requisition_qty: 0, issued_qty: 0, return_qty: 0 };
    cur[field] += amount;
    trendMap.set(key, cur);
  };

  for (const r of reqs) {
    if (!matchesUnit(r.assigned_unit)) continue;
    const unitLabel = r.assigned_unit?.trim() || 'Unassigned';
    const unitNorm = unitLabel.toLowerCase();
    const rQty = Number(r.required_qty ?? 0);
    const iQty = Number(r.issued_qty ?? 0);

    if (matchesDate(r.created_date)) {
      const sb = statusMap.get(r.status);
      if (sb) {
        sb.count += 1;
        sb.qty += rQty;
      }
      if (r.status === 'Rejected') {
        rejectedCount += 1;
        rejectedQty += rQty;
      } else {
        totalReqQty += rQty;
        reqCount += 1;
        if (r.status === 'Pending Approval') {
          pendingAppCount += 1;
          pendingAppQty += rQty;
        } else if (r.status === 'Approved') {
          approvedCount += 1;
          approvedQty += rQty;
        }
        if (rQty > 0) {
          const entry = unitReqMap.get(unitNorm) ?? { unit: unitLabel, qty: 0 };
          entry.qty += rQty;
          unitReqMap.set(unitNorm, entry);
          bumpTrend(r.created_date, 'requisition_qty', rQty);
        }
      }
    }

    const effectiveIssueDate = r.issued_date || r.created_date;
    if (r.status === 'Issued' && matchesDate(effectiveIssueDate)) {
      totalIssuedQty += iQty;
      issuedCount += 1;
      if (iQty > 0) {
        const entry = unitIssMap.get(unitNorm) ?? { unit: unitLabel, qty: 0 };
        entry.qty += iQty;
        unitIssMap.set(unitNorm, entry);
        bumpTrend(effectiveIssueDate, 'issued_qty', iQty);
      }
    }
  }

  let totalReturnQty = 0;
  let returnCount = 0;
  let pendingReturnCount = 0;
  let pendingReturnQty = 0;
  let goodReturnQty = 0;
  let unusableReturnQty = 0;

  const unitRetMap = new Map<string, UnitReturnItem>();
  const reasonMap = new Map<string, ReturnReasonItem>();

  for (const ret of rets) {
    if (!matchesUnit(ret.assigned_unit)) continue;
    const unitLabel = ret.assigned_unit?.trim() || 'Unassigned';
    const unitNorm = unitLabel.toLowerCase();

    if (ret.status === 'Pending Receipt' && matchesDate(ret.return_date)) {
      pendingReturnCount += 1;
      pendingReturnQty += Number(ret.return_qty ?? 0);
    }

    const effectiveRetDate = ret.received_date || ret.return_date;
    if (ret.status === 'Received' && matchesDate(effectiveRetDate)) {
      const recQty = Number(ret.received_qty ?? 0);
      const unusable = isUnusableReturnReason(ret.reason);
      totalReturnQty += recQty;
      returnCount += 1;
      if (unusable) unusableReturnQty += recQty;
      else goodReturnQty += recQty;

      if (recQty > 0) {
        const uEntry = unitRetMap.get(unitNorm) ?? { unit: unitLabel, good_qty: 0, unusable_qty: 0, total_qty: 0 };
        if (unusable) uEntry.unusable_qty += recQty;
        else uEntry.good_qty += recQty;
        uEntry.total_qty += recQty;
        unitRetMap.set(unitNorm, uEntry);

        bumpTrend(effectiveRetDate, 'return_qty', recQty);
      }

      const rName = ret.reason?.trim() || 'Other';
      const rKey = `${rName.toLowerCase()}|${unusable ? 'u' : 'g'}`;
      const rEntry = reasonMap.get(rKey) ?? {
        reason: rName,
        count: 0,
        qty: 0,
        category: unusable ? 'Unusable' : 'Good',
      };
      rEntry.count += 1;
      rEntry.qty += recQty;
      reasonMap.set(rKey, rEntry);
    }
  }

  const maxTrendDays = !filterDate && !activeMonth ? 14 : 31;
  const dailyTrend = Array.from(trendMap.values())
    .sort((a, b) => a.date.localeCompare(b.date))
    .slice(-maxTrendDays);

  return {
    total_requisition_qty: Math.round(totalReqQty * 100) / 100,
    requisition_count: reqCount,
    pending_approval_count: pendingAppCount,
    pending_approval_qty: Math.round(pendingAppQty * 100) / 100,
    approved_not_issued_count: approvedCount,
    approved_not_issued_qty: Math.round(approvedQty * 100) / 100,
    rejected_count: rejectedCount,
    rejected_qty: Math.round(rejectedQty * 100) / 100,
    total_issued_qty: Math.round(totalIssuedQty * 100) / 100,
    issued_count: issuedCount,
    total_return_received_qty: Math.round(totalReturnQty * 100) / 100,
    return_received_count: returnCount,
    pending_return_count: pendingReturnCount,
    pending_return_qty: Math.round(pendingReturnQty * 100) / 100,
    good_return_qty: Math.round(goodReturnQty * 100) / 100,
    unusable_return_qty: Math.round(unusableReturnQty * 100) / 100,
    unit_requisitions: Array.from(unitReqMap.values()).sort((a, b) => b.qty - a.qty || a.unit.localeCompare(b.unit)),
    unit_issued: Array.from(unitIssMap.values()).sort((a, b) => b.qty - a.qty || a.unit.localeCompare(b.unit)),
    unit_returns: Array.from(unitRetMap.values()).sort((a, b) => b.total_qty - a.total_qty || a.unit.localeCompare(b.unit)),
    daily_trend: dailyTrend,
    status_breakdown: Array.from(statusMap.entries()).map(([status, v]) => ({ status, count: v.count, qty: v.qty })),
    return_reasons: Array.from(reasonMap.values()).sort((a, b) => b.qty - a.qty || a.reason.localeCompare(b.reason)),
    available_units: Array.from(unitMap.values()).sort((a, b) => a.localeCompare(b)),
  };
}

interface TooltipPayloadEntry {
  name?: string;
  value?: number;
  color?: string;
}

function ChartTooltip({
  active,
  payload,
  label,
  suffix = ' kg',
}: {
  active?: boolean;
  payload?: TooltipPayloadEntry[];
  label?: string;
  suffix?: string;
}) {
  if (!active || !payload || payload.length === 0) return null;
  return (
    <div className="rounded-md border border-[#CBD5E1] bg-white px-3 py-2 shadow-sm text-xs">
      {label && <div className="mb-1.5 font-semibold text-[#0F172A]">{label}</div>}
      <div className="space-y-1">
        {payload.map((entry, idx) => (
          <div key={`${entry.name ?? idx}`} className="flex items-center justify-between gap-4">
            <span className="flex items-center gap-1.5 text-[#475569]">
              <span
                className="inline-block h-2 w-2 rounded-xs shrink-0"
                style={{ backgroundColor: entry.color || '#1E3A5F' }}
              />
              {entry.name}
            </span>
            <span className="font-mono font-semibold text-[#0F172A] tabular-nums">
              {fmtKg(Number(entry.value ?? 0), 2)}{suffix}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function DashboardView({ activeStockDate }: DashboardViewProps) {
  const [filterDate, setFilterDate] = useState('');
  const [filterMonth, setFilterMonth] = useState('');
  const [filterUnit, setFilterUnit] = useState('');

  const [stockStats, setStockStats] = useState<DashboardStockStats | null>(null);
  const [stockLoading, setStockLoading] = useState(true);
  const [stockError, setStockError] = useState<string | null>(null);
  const [stockRpcMissing, setStockRpcMissing] = useState(false);

  const [activityStats, setActivityStats] = useState<DashboardActivityStats | null>(null);
  const [activityLoading, setActivityLoading] = useState(true);
  const [activityError, setActivityError] = useState<string | null>(null);

  const hasFilters = Boolean(filterDate || filterMonth || filterUnit);

  const loadStockStats = useCallback(async () => {
    setStockLoading(true);
    setStockError(null);
    setStockRpcMissing(false);
    try {
      const client = requireSupabase();
      const { data, error } = await client.rpc('get_dashboard_stock_stats');
      if (error) {
        if (isMissingFunctionError(error)) {
          setStockRpcMissing(true);
          setStockStats(null);
          return;
        }
        throw error;
      }
      setStockStats(parseStockStats(data));
    } catch (err) {
      setStockError(`[Load dashboard stock] ${extractSupabaseError(err, 'Failed to load stock summary.')}`);
    } finally {
      setStockLoading(false);
    }
  }, []);

  const loadActivityStats = useCallback(async () => {
    setActivityLoading(true);
    setActivityError(null);
    try {
      const client = requireSupabase();
      const rpcRes = await client.rpc('get_dashboard_activity', {
        p_date: filterDate || null,
        p_month: filterDate ? null : filterMonth || null,
        p_unit: filterUnit || null,
      });

      if (!rpcRes.error && rpcRes.data && typeof rpcRes.data === 'object') {
        setActivityStats(parseActivityStats(rpcRes.data));
        return;
      }

      if (rpcRes.error && !isMissingFunctionError(rpcRes.error)) {
        throw rpcRes.error;
      }

      // Client-side fallback for smaller requisitions & returns tables if RPC is not installed yet
      const [reqRes, retRes, usrRes] = await Promise.all([
        client
          .from('requisitions')
          .select('created_date, issued_date, assigned_unit, required_qty, issued_qty, status')
          .order('created_date', { ascending: false })
          .limit(5000),
        client
          .from('returns')
          .select('return_date, received_date, assigned_unit, return_qty, received_qty, reason, status')
          .order('return_date', { ascending: false })
          .limit(5000),
        client.from('app_users').select('assigned_unit'),
      ]);

      if (reqRes.error) throw reqRes.error;
      if (retRes.error) throw retRes.error;

      const userUnits = (usrRes.data ?? [])
        .map((u) => String(u.assigned_unit ?? '').trim())
        .filter(Boolean);

      setActivityStats(
        aggregateActivityClientSide(
          (reqRes.data ?? []) as Pick<RequisitionRow, 'created_date' | 'issued_date' | 'assigned_unit' | 'required_qty' | 'issued_qty' | 'status'>[],
          (retRes.data ?? []) as Pick<ReturnRow, 'return_date' | 'received_date' | 'assigned_unit' | 'return_qty' | 'received_qty' | 'reason' | 'status'>[],
          userUnits,
          filterDate,
          filterMonth,
          filterUnit
        )
      );
    } catch (err) {
      setActivityError(`[Load dashboard activity] ${extractSupabaseError(err, 'Failed to load requisition and return metrics.')}`);
    } finally {
      setActivityLoading(false);
    }
  }, [filterDate, filterMonth, filterUnit]);

  useEffect(() => {
    void loadStockStats();
  }, [loadStockStats]);

  useEffect(() => {
    void loadActivityStats();
  }, [loadActivityStats]);

  const handleRefreshAll = () => {
    void loadStockStats();
    void loadActivityStats();
  };

  const handleResetFilters = () => {
    setFilterDate('');
    setFilterMonth('');
    setFilterUnit('');
  };

  const handleDateChange = (val: string) => {
    setFilterDate(val);
    if (val) setFilterMonth('');
  };

  const handleMonthChange = (val: string) => {
    setFilterMonth(val);
    if (val) setFilterDate('');
  };

  const spinnerPieTotal = useMemo(() => {
    if (!stockStats) return 0;
    return stockStats.spinner_top_10.reduce((sum, s) => sum + s.qty, 0);
  }, [stockStats]);

  const spinnerAllPositiveTotal = useMemo(() => {
    if (!stockStats) return 0;
    return spinnerPieTotal + stockStats.spinner_other_qty;
  }, [spinnerPieTotal, stockStats]);

  const fulfillmentRate = useMemo(() => {
    if (!activityStats || activityStats.total_requisition_qty <= 0) return 0;
    return Math.min(999, Math.round((activityStats.total_issued_qty / activityStats.total_requisition_qty) * 1000) / 10);
  }, [activityStats]);

  const goodReturnShare = useMemo(() => {
    if (!activityStats || activityStats.total_return_received_qty <= 0) return 0;
    return Math.round((activityStats.good_return_qty / activityStats.total_return_received_qty) * 1000) / 10;
  }, [activityStats]);

  const resolvedStockDate = stockStats?.active_date || activeStockDate || '—';

  const activeFilterSummary = useMemo(() => {
    const parts: string[] = [];
    if (filterDate) parts.push(`Date: ${filterDate}`);
    else if (filterMonth) parts.push(`Month: ${filterMonth}`);
    else parts.push('All Dates');
    parts.push(filterUnit ? `Unit: ${filterUnit}` : 'All Units');
    return parts.join(' · ');
  }, [filterDate, filterMonth, filterUnit]);

  const trendChartData = useMemo(() => {
    return (activityStats?.daily_trend ?? []).map((item) => ({
      ...item,
      label: shortDateLabel(item.date),
    }));
  }, [activityStats]);

  const statusTotalCount = useMemo(() => {
    return (activityStats?.status_breakdown ?? []).reduce((sum, s) => sum + s.count, 0);
  }, [activityStats]);

  return (
    <div className="space-y-6">
      {/* Page Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-xl font-bold tracking-tight text-[#0F172A]">Operations Dashboard</h1>
          <p className="mt-1 text-xs text-[#64748B]">
            Active Stock Date:{' '}
            <span className="font-mono font-semibold text-[#0F172A] tabular-nums">{resolvedStockDate}</span>
            <span className="mx-2 text-[#CBD5E1]" aria-hidden="true">|</span>
            <span>Activity Scope: {activeFilterSummary}</span>
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0 no-print">
          <button
            type="button"
            onClick={() => window.print()}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#334155] transition-colors hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
          >
            <Printer className="h-3.5 w-3.5" />
            Print
          </button>
          <button
            type="button"
            onClick={handleRefreshAll}
            disabled={stockLoading || activityLoading}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#162C49] disabled:opacity-60 whitespace-nowrap shrink-0"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${stockLoading || activityLoading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {/* Filter Bar — affects Requisition, Issued, and Return ONLY (never Stock) */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white p-4 no-print">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-end lg:justify-between">
          <div className="grid flex-1 grid-cols-1 gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor="dash-date" className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#475569]">
                <Calendar className="h-3 w-3 text-[#64748B]" />
                Date-wise Filter
              </label>
              <input
                id="dash-date"
                type="date"
                value={filterDate}
                onChange={(e) => handleDateChange(e.target.value)}
                className="w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs text-[#0F172A] font-mono tabular-nums focus:border-[#1E3A5F] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="dash-month" className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#475569]">
                <Calendar className="h-3 w-3 text-[#64748B]" />
                Month-wise Filter
              </label>
              <input
                id="dash-month"
                type="month"
                value={filterMonth}
                onChange={(e) => handleMonthChange(e.target.value)}
                className="w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs text-[#0F172A] font-mono tabular-nums focus:border-[#1E3A5F] focus:outline-none"
              />
            </div>

            <div>
              <label htmlFor="dash-unit" className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wide text-[#475569]">
                <Building2 className="h-3 w-3 text-[#64748B]" />
                Unit-wise Filter
              </label>
              <select
                id="dash-unit"
                value={filterUnit}
                onChange={(e) => setFilterUnit(e.target.value)}
                className="w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none"
              >
                <option value="">All Units</option>
                {(activityStats?.available_units ?? []).map((u) => (
                  <option key={u} value={u}>
                    {u}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="flex items-center justify-between gap-3 lg:flex-col lg:items-end lg:justify-end">
            <button
              type="button"
              onClick={handleResetFilters}
              disabled={!hasFilters}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#334155] transition-colors hover:bg-[#F1F5F9] disabled:cursor-not-allowed disabled:opacity-45 whitespace-nowrap shrink-0"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset Filters
            </button>
          </div>
        </div>

        <div className="mt-3 flex items-center gap-1.5 border-t border-[#F1F5F9] pt-2.5 text-[11px] text-[#64748B]">
          <Lock className="h-3 w-3 text-[#64748B] shrink-0" />
          <span>
            Filters apply to <strong className="font-semibold text-[#334155]">Requisition</strong>,{' '}
            <strong className="font-semibold text-[#334155]">Issued</strong>, and{' '}
            <strong className="font-semibold text-[#334155]">Return</strong> metrics only. Yarn Stock KPI and Top 10 stock charts always show the full active stock snapshot.
          </span>
        </div>
      </section>

      {/* Setup / Error Notices */}
      {stockRpcMissing && (
        <div className="flex items-start gap-2.5 rounded-md border border-[#FDE68A] bg-[#FFFBEB] px-4 py-3 text-xs text-[#92400E]">
          <Database className="mt-0.5 h-4 w-4 shrink-0 text-[#B45309]" />
          <div>
            <span className="font-semibold">Stock chart SQL functions not installed yet.</span>{' '}
            Run the updated <span className="font-mono">supabase_schema.sql</span> once in Supabase SQL Editor (adds{' '}
            <span className="font-mono">get_dashboard_stock_stats</span> and{' '}
            <span className="font-mono">get_dashboard_activity</span>) and click Refresh to compute Total Yarn Stock, Spinner Top 10, and Order Top 10 instantly on the server.
          </div>
        </div>
      )}

      {stockError && (
        <div className="flex items-start gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#991B1B]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{stockError}</span>
        </div>
      )}

      {activityError && (
        <div className="flex items-start gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#991B1B]">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{activityError}</span>
        </div>
      )}

      {/* 4 Primary KPI Cards */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {/* Card 1: Total Yarn Stock (unaffected by filters) */}
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#64748B]">
              Total Yarn Stock
            </span>
            <span className="text-[10px] font-medium text-[#64748B] whitespace-nowrap">
              Full Snapshot
            </span>
          </div>
          {stockLoading ? (
            <div className="mt-3 space-y-2 animate-pulse">
              <div className="h-8 w-36 rounded bg-[#E2E8F0]" />
              <div className="h-3.5 w-44 rounded bg-[#F1F5F9]" />
            </div>
          ) : (
            <>
              <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-[#0F172A] tabular-nums">
                {stockStats ? `${fmtKg(stockStats.total_stock_qty, 0)}` : '—'}
                {stockStats && <span className="ml-1 text-xs font-sans font-medium text-[#64748B]">kg</span>}
              </div>
              <div className="mt-1.5 text-[11px] text-[#64748B] tabular-nums">
                {stockStats
                  ? `${fmtKg(stockStats.unique_orders)} orders · ${fmtKg(stockStats.unique_spinners)} spinners`
                  : 'Run updated SQL schema to load'}
              </div>
            </>
          )}
        </div>

        {/* Card 2: Total Yarn Requisition */}
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#64748B]">
              Total Yarn Requisition
            </span>
            {hasFilters && (
              <span className="text-[10px] font-medium text-[#1E3A5F] whitespace-nowrap">Filtered</span>
            )}
          </div>
          {activityLoading ? (
            <div className="mt-3 space-y-2 animate-pulse">
              <div className="h-8 w-32 rounded bg-[#E2E8F0]" />
              <div className="h-3.5 w-44 rounded bg-[#F1F5F9]" />
            </div>
          ) : (
            <>
              <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-[#1E3A5F] tabular-nums">
                {fmtKg(activityStats?.total_requisition_qty ?? 0, 2)}
                <span className="ml-1 text-xs font-sans font-medium text-[#64748B]">kg</span>
              </div>
              <div className="mt-1.5 text-[11px] text-[#64748B] tabular-nums">
                {fmtKg(activityStats?.requisition_count ?? 0)} active ·{' '}
                <span className={activityStats && activityStats.pending_approval_count > 0 ? 'font-medium text-[#B45309]' : ''}>
                  {fmtKg(activityStats?.pending_approval_count ?? 0)} pending approval
                </span>
              </div>
            </>
          )}
        </div>

        {/* Card 3: Total Yarn Issued */}
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#64748B]">
              Total Yarn Issued
            </span>
            {hasFilters && (
              <span className="text-[10px] font-medium text-[#1E3A5F] whitespace-nowrap">Filtered</span>
            )}
          </div>
          {activityLoading ? (
            <div className="mt-3 space-y-2 animate-pulse">
              <div className="h-8 w-32 rounded bg-[#E2E8F0]" />
              <div className="h-3.5 w-44 rounded bg-[#F1F5F9]" />
            </div>
          ) : (
            <>
              <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-[#0F766E] tabular-nums">
                {fmtKg(activityStats?.total_issued_qty ?? 0, 2)}
                <span className="ml-1 text-xs font-sans font-medium text-[#64748B]">kg</span>
              </div>
              <div className="mt-1.5 text-[11px] text-[#64748B] tabular-nums">
                {fmtKg(activityStats?.issued_count ?? 0)} issued · {fulfillmentRate.toFixed(1)}% of requisition
              </div>
            </>
          )}
        </div>

        {/* Card 4: Total Return Received */}
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[11px] font-semibold uppercase tracking-wide text-[#64748B]">
              Total Return Received
            </span>
            {hasFilters && (
              <span className="text-[10px] font-medium text-[#1E3A5F] whitespace-nowrap">Filtered</span>
            )}
          </div>
          {activityLoading ? (
            <div className="mt-3 space-y-2 animate-pulse">
              <div className="h-8 w-32 rounded bg-[#E2E8F0]" />
              <div className="h-3.5 w-44 rounded bg-[#F1F5F9]" />
            </div>
          ) : (
            <>
              <div className="mt-2 font-mono text-2xl font-bold tracking-tight text-[#15803D] tabular-nums">
                {fmtKg(activityStats?.total_return_received_qty ?? 0, 2)}
                <span className="ml-1 text-xs font-sans font-medium text-[#64748B]">kg</span>
              </div>
              <div className="mt-1.5 text-[11px] text-[#64748B] tabular-nums">
                Good {fmtKg(activityStats?.good_return_qty ?? 0, 0)} kg ·{' '}
                <span className={activityStats && activityStats.unusable_return_qty > 0 ? 'font-medium text-[#B91C1C]' : ''}>
                  Unusable {fmtKg(activityStats?.unusable_return_qty ?? 0, 0)} kg
                </span>
              </div>
            </>
          )}
        </div>
      </section>

      {/* Stock Snapshot Charts Row: Spinner Pie (Top 10) & Order Vertical Bar (Top 10) */}
      <section className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Pie Chart — Spinner wise Top 10 */}
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-5 xl:col-span-5">
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A]">Spinner-wise Top 10</h2>
              <p className="mt-0.5 text-[11px] text-[#64748B]">
                Active stock quantity by spinner (unaffected by filters)
              </p>
            </div>
            <span className="text-[11px] font-mono text-[#64748B] tabular-nums whitespace-nowrap">
              {stockStats ? `${fmtCompact(spinnerPieTotal)} kg` : '—'}
            </span>
          </div>

          {stockLoading ? (
            <div className="flex h-[320px] items-center justify-center">
              <div className="h-44 w-44 rounded-full bg-[#F1F5F9] animate-pulse" />
            </div>
          ) : !stockStats || stockStats.spinner_top_10.length === 0 ? (
            <div className="flex h-[320px] items-center justify-center rounded-md border border-dashed border-[#E2E8F0] text-xs text-[#64748B]">
              {stockRpcMissing ? 'Run updated supabase_schema.sql to display stock charts.' : 'No spinner stock data found.'}
            </div>
          ) : (
            <div className="grid grid-cols-1 items-center gap-3 sm:grid-cols-12">
              <div className="h-[270px] sm:col-span-6">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={stockStats.spinner_top_10}
                      dataKey="qty"
                      nameKey="name"
                      cx="50%"
                      cy="50%"
                      innerRadius={52}
                      outerRadius={92}
                      paddingAngle={1.5}
                      stroke="#FFFFFF"
                      strokeWidth={1.5}
                    >
                      {stockStats.spinner_top_10.map((entry, idx) => (
                        <Cell key={entry.name} fill={PIE_COLORS[idx % PIE_COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip content={<ChartTooltip />} />
                  </PieChart>
                </ResponsiveContainer>
              </div>

              <div className="sm:col-span-6 space-y-1.5 max-h-[290px] overflow-y-auto pr-1">
                {stockStats.spinner_top_10.map((item, idx) => {
                  const pct = spinnerAllPositiveTotal > 0 ? (item.qty / spinnerAllPositiveTotal) * 100 : 0;
                  return (
                    <div key={item.name} className="flex items-center justify-between gap-2 text-[11px]">
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className="h-2.5 w-2.5 rounded-xs shrink-0"
                          style={{ backgroundColor: PIE_COLORS[idx % PIE_COLORS.length] }}
                        />
                        <span className="truncate font-medium text-[#334155]" title={item.name}>
                          {item.name}
                        </span>
                      </div>
                      <div className="shrink-0 font-mono text-[#0F172A] tabular-nums whitespace-nowrap">
                        {fmtCompact(item.qty)}
                        <span className="ml-1 text-[#64748B]">({pct.toFixed(1)}%)</span>
                      </div>
                    </div>
                  );
                })}
                {stockStats.spinner_other_qty > 0 && (
                  <div className="border-t border-[#F1F5F9] pt-1.5 flex items-center justify-between text-[11px] text-[#64748B]">
                    <span>Other spinners</span>
                    <span className="font-mono tabular-nums">
                      {fmtCompact(stockStats.spinner_other_qty)} kg
                    </span>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Vertical Bar Chart — Orderwise Top 10 */}
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-5 xl:col-span-7">
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A]">Order-wise Top 10</h2>
              <p className="mt-0.5 text-[11px] text-[#64748B]">
                Highest yarn stock orders excluding (blank) · unaffected by filters
              </p>
            </div>
            <span className="text-[11px] font-mono text-[#64748B] whitespace-nowrap">Unit: kg</span>
          </div>

          {stockLoading ? (
            <div className="h-[320px] rounded-md bg-[#F1F5F9] animate-pulse" />
          ) : !stockStats || stockStats.order_top_10.length === 0 ? (
            <div className="flex h-[320px] items-center justify-center rounded-md border border-dashed border-[#E2E8F0] text-xs text-[#64748B]">
              {stockRpcMissing ? 'Run updated supabase_schema.sql to display order chart.' : 'No order stock data found.'}
            </div>
          ) : (
            <div className="h-[320px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={stockStats.order_top_10}
                  margin={{ top: 26, right: 12, left: 4, bottom: 56 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                  <XAxis
                    dataKey="name"
                    interval={0}
                    angle={-32}
                    textAnchor="end"
                    height={60}
                    tick={{ fontSize: 10.5, fill: '#475569' }}
                    tickFormatter={(v) => truncateLabel(String(v), 15)}
                    axisLine={{ stroke: '#CBD5E1' }}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fontSize: 10.5, fill: '#64748B' }}
                    tickFormatter={(v) => fmtCompact(Number(v))}
                    axisLine={false}
                    tickLine={false}
                    width={48}
                  />
                  <Tooltip content={<ChartTooltip />} cursor={{ fill: '#F1F5F9' }} />
                  <Bar dataKey="qty" name="Stock Qty" fill="#1E3A5F" radius={[4, 4, 0, 0]} maxBarSize={44}>
                    <LabelList
                      dataKey="qty"
                      position="top"
                      formatter={fmtBarTop}
                      style={{ fill: '#0F172A', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}
                    />
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </section>

      {/* Unit-wise Requisition & Unit-wise Issued Bar Charts (with Qty on top) */}
      <section className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Unitwise Yarn Requisition */}
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-5">
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A]">Unit-wise Yarn Requisition</h2>
              <p className="mt-0.5 text-[11px] text-[#64748B]">
                Active requisitioned qty (excludes rejected) · {activeFilterSummary}
              </p>
            </div>
            <span className="text-[11px] font-mono text-[#1E3A5F] font-semibold tabular-nums whitespace-nowrap">
              {fmtKg(activityStats?.total_requisition_qty ?? 0, 0)} kg
            </span>
          </div>

          {activityLoading ? (
            <div className="h-[300px] rounded-md bg-[#F1F5F9] animate-pulse" />
          ) : !activityStats || activityStats.unit_requisitions.length === 0 ? (
            <div className="flex h-[300px] items-center justify-center rounded-md border border-dashed border-[#E2E8F0] text-xs text-[#64748B]">
              No requisitions recorded for the selected filters.
            </div>
          ) : (
            <div className="h-[300px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={activityStats.unit_requisitions}
                  margin={{ top: 28, right: 12, left: 4, bottom: 32 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                  <XAxis
                    dataKey="unit"
                    interval={0}
                    tick={{ fontSize: 11, fill: '#475569' }}
                    tickFormatter={(v) => truncateLabel(String(v), 14)}
                    axisLine={{ stroke: '#CBD5E1' }}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fontSize: 10.5, fill: '#64748B' }}
                    tickFormatter={(v) => fmtCompact(Number(v))}
                    axisLine={false}
                    tickLine={false}
                    width={46}
                  />
                  <Tooltip content={<ChartTooltip />} cursor={{ fill: '#F1F5F9' }} />
                  <Bar dataKey="qty" name="Requisition Qty" fill="#2563EB" radius={[4, 4, 0, 0]} maxBarSize={56}>
                    <LabelList
                      dataKey="qty"
                      position="top"
                      formatter={fmtBarTop}
                      style={{ fill: '#0F172A', fontSize: 10.5, fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}
                    />
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Unitwise Yarn Issued */}
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-5">
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A]">Unit-wise Yarn Issued</h2>
              <p className="mt-0.5 text-[11px] text-[#64748B]">
                Actual store issued qty · {activeFilterSummary}
              </p>
            </div>
            <span className="text-[11px] font-mono text-[#0F766E] font-semibold tabular-nums whitespace-nowrap">
              {fmtKg(activityStats?.total_issued_qty ?? 0, 0)} kg
            </span>
          </div>

          {activityLoading ? (
            <div className="h-[300px] rounded-md bg-[#F1F5F9] animate-pulse" />
          ) : !activityStats || activityStats.unit_issued.length === 0 ? (
            <div className="flex h-[300px] items-center justify-center rounded-md border border-dashed border-[#E2E8F0] text-xs text-[#64748B]">
              No yarn issued for the selected filters.
            </div>
          ) : (
            <div className="h-[300px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart
                  data={activityStats.unit_issued}
                  margin={{ top: 28, right: 12, left: 4, bottom: 32 }}
                >
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                  <XAxis
                    dataKey="unit"
                    interval={0}
                    tick={{ fontSize: 11, fill: '#475569' }}
                    tickFormatter={(v) => truncateLabel(String(v), 14)}
                    axisLine={{ stroke: '#CBD5E1' }}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fontSize: 10.5, fill: '#64748B' }}
                    tickFormatter={(v) => fmtCompact(Number(v))}
                    axisLine={false}
                    tickLine={false}
                    width={46}
                  />
                  <Tooltip content={<ChartTooltip />} cursor={{ fill: '#F1F5F9' }} />
                  <Bar dataKey="qty" name="Issued Qty" fill="#0F766E" radius={[4, 4, 0, 0]} maxBarSize={56}>
                    <LabelList
                      dataKey="qty"
                      position="top"
                      formatter={fmtBarTop}
                      style={{ fill: '#0F172A', fontSize: 10.5, fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}
                    />
                  </Bar>
                </BarChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>
      </section>

      {/* Unit-wise Yarn Return (Good Yarn vs Unusable Yarn) with Qty on Top */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white p-5">
        <div className="mb-3 flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between">
          <div>
            <h2 className="text-sm font-semibold text-[#0F172A]">
              Unit-wise Yarn Return — Good Yarn vs Unusable Yarn
            </h2>
            <p className="mt-0.5 text-[11px] text-[#64748B]">
              Confirmed received returns split by usability (Rewinding / Damaged classified as Unusable) · {activeFilterSummary}
            </p>
          </div>
          <div className="flex items-center gap-4 text-[11px] font-mono tabular-nums whitespace-nowrap shrink-0">
            <span className="text-[#15803D] font-semibold">
              Good: {fmtKg(activityStats?.good_return_qty ?? 0, 0)} kg ({goodReturnShare.toFixed(0)}%)
            </span>
            <span className="text-[#B91C1C] font-semibold">
              Unusable: {fmtKg(activityStats?.unusable_return_qty ?? 0, 0)} kg
            </span>
          </div>
        </div>

        {activityLoading ? (
          <div className="h-[320px] rounded-md bg-[#F1F5F9] animate-pulse" />
        ) : !activityStats || activityStats.unit_returns.length === 0 ? (
          <div className="flex h-[320px] items-center justify-center rounded-md border border-dashed border-[#E2E8F0] text-xs text-[#64748B]">
            No confirmed yarn returns for the selected filters.
          </div>
        ) : (
          <div className="h-[320px] w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart
                data={activityStats.unit_returns}
                margin={{ top: 28, right: 16, left: 4, bottom: 28 }}
                barGap={6}
              >
                <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                <XAxis
                  dataKey="unit"
                  interval={0}
                  tick={{ fontSize: 11, fill: '#475569' }}
                  tickFormatter={(v) => truncateLabel(String(v), 16)}
                  axisLine={{ stroke: '#CBD5E1' }}
                  tickLine={false}
                />
                <YAxis
                  tick={{ fontSize: 10.5, fill: '#64748B' }}
                  tickFormatter={(v) => fmtCompact(Number(v))}
                  axisLine={false}
                  tickLine={false}
                  width={46}
                />
                <Tooltip content={<ChartTooltip />} cursor={{ fill: '#F1F5F9' }} />
                <Legend
                  verticalAlign="top"
                  align="right"
                  wrapperStyle={{ fontSize: 11, paddingBottom: 8 }}
                />
                <Bar dataKey="good_qty" name="Good Yarn" fill="#15803D" radius={[4, 4, 0, 0]} maxBarSize={42}>
                  <LabelList
                    dataKey="good_qty"
                    position="top"
                    formatter={fmtBarTop}
                    style={{ fill: '#14532D', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}
                  />
                </Bar>
                <Bar dataKey="unusable_qty" name="Unusable Yarn" fill="#DC2626" radius={[4, 4, 0, 0]} maxBarSize={42}>
                  <LabelList
                    dataKey="unusable_qty"
                    position="top"
                    formatter={fmtBarTop}
                    style={{ fill: '#7F1D1D', fontSize: 10, fontFamily: 'IBM Plex Mono, monospace', fontWeight: 600 }}
                  />
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        )}
      </section>

      {/* Extra Insights Row: Daily Flow Trend + Pipeline & Return Reason Tables */}
      <section className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* Daily Activity Trend */}
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-5 xl:col-span-7">
          <div className="mb-3 flex items-start justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A]">Daily Flow Trend</h2>
              <p className="mt-0.5 text-[11px] text-[#64748B]">
                Requisitioned vs Issued vs Return Received ({hasFilters ? activeFilterSummary : 'last 14 active dates'})
              </p>
            </div>
          </div>

          {activityLoading ? (
            <div className="h-[260px] rounded-md bg-[#F1F5F9] animate-pulse" />
          ) : trendChartData.length === 0 ? (
            <div className="flex h-[260px] items-center justify-center rounded-md border border-dashed border-[#E2E8F0] text-xs text-[#64748B]">
              No daily activity found for the selected filters.
            </div>
          ) : (
            <div className="h-[260px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={trendChartData} margin={{ top: 10, right: 14, left: 4, bottom: 8 }}>
                  <defs>
                    <linearGradient id="reqFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#2563EB" stopOpacity={0.18} />
                      <stop offset="95%" stopColor="#2563EB" stopOpacity={0} />
                    </linearGradient>
                    <linearGradient id="issFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="5%" stopColor="#0F766E" stopOpacity={0.18} />
                      <stop offset="95%" stopColor="#0F766E" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#E2E8F0" vertical={false} />
                  <XAxis
                    dataKey="label"
                    tick={{ fontSize: 10.5, fill: '#475569' }}
                    axisLine={{ stroke: '#CBD5E1' }}
                    tickLine={false}
                  />
                  <YAxis
                    tick={{ fontSize: 10.5, fill: '#64748B' }}
                    tickFormatter={(v) => fmtCompact(Number(v))}
                    axisLine={false}
                    tickLine={false}
                    width={46}
                  />
                  <Tooltip content={<ChartTooltip />} />
                  <Legend wrapperStyle={{ fontSize: 11, paddingTop: 6 }} />
                  <Area
                    type="monotone"
                    dataKey="requisition_qty"
                    name="Requisition"
                    stroke="#2563EB"
                    strokeWidth={2}
                    fill="url(#reqFill)"
                  />
                  <Area
                    type="monotone"
                    dataKey="issued_qty"
                    name="Issued"
                    stroke="#0F766E"
                    strokeWidth={2}
                    fill="url(#issFill)"
                  />
                  <Area
                    type="monotone"
                    dataKey="return_qty"
                    name="Return Received"
                    stroke="#15803D"
                    strokeWidth={1.75}
                    fill="none"
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </div>

        {/* Requisition Pipeline & Return Reasons */}
        <div className="space-y-4 xl:col-span-5">
          {/* Pipeline Table */}
          <div className="rounded-lg border border-[#E2E8F0] bg-white p-5">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[#0F172A]">Requisition Pipeline</h2>
              <span className="text-[11px] font-mono text-[#64748B] tabular-nums">
                {fmtKg(statusTotalCount)} total
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-[#E2E8F0] text-left text-[10.5px] font-semibold uppercase tracking-wide text-[#64748B]">
                    <th className="pb-2 pr-2">Status</th>
                    <th className="pb-2 pr-2 text-right">Count</th>
                    <th className="pb-2 text-right">Req. Qty (kg)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F5F9]">
                  {(activityStats?.status_breakdown ?? []).map((row) => {
                    const colorClass =
                      row.status === 'Issued'
                        ? 'text-[#15803D]'
                        : row.status === 'Approved'
                        ? 'text-[#1E3A5F]'
                        : row.status === 'Pending Approval'
                        ? 'text-[#B45309]'
                        : 'text-[#B91C1C]';
                    const barColor =
                      row.status === 'Issued'
                        ? 'bg-[#15803D]'
                        : row.status === 'Approved'
                        ? 'bg-[#1E3A5F]'
                        : row.status === 'Pending Approval'
                        ? 'bg-[#D97706]'
                        : 'bg-[#DC2626]';
                    const share = statusTotalCount > 0 ? (row.count / statusTotalCount) * 100 : 0;
                    return (
                      <tr key={row.status}>
                        <td className="py-2 pr-2">
                          <div className={`font-medium ${colorClass}`}>{row.status}</div>
                          <div className="mt-1 h-1 w-24 rounded-full bg-[#F1F5F9] overflow-hidden">
                            <div className={`h-full ${barColor}`} style={{ width: `${Math.min(100, share)}%` }} />
                          </div>
                        </td>
                        <td className="py-2 pr-2 text-right font-mono tabular-nums text-[#334155]">
                          {fmtKg(row.count)}
                        </td>
                        <td className="py-2 text-right font-mono font-semibold tabular-nums text-[#0F172A]">
                          {fmtKg(row.qty, 2)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Return Reasons Table */}
          <div className="rounded-lg border border-[#E2E8F0] bg-white p-5">
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-[#0F172A]">Return Breakdown by Reason</h2>
              {activityStats && activityStats.pending_return_count > 0 && (
                <span className="text-[11px] text-[#B45309] tabular-nums whitespace-nowrap">
                  {fmtKg(activityStats.pending_return_count)} pending receipt
                </span>
              )}
            </div>

            {!activityStats || activityStats.return_reasons.length === 0 ? (
              <div className="py-4 text-center text-xs text-[#64748B]">
                No confirmed returns in this period.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-[#E2E8F0] text-left text-[10.5px] font-semibold uppercase tracking-wide text-[#64748B]">
                      <th className="pb-2 pr-2">Reason</th>
                      <th className="pb-2 pr-2">Type</th>
                      <th className="pb-2 text-right">Qty (kg)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#F1F5F9]">
                    {activityStats.return_reasons.map((item) => (
                      <tr key={`${item.reason}-${item.category}`}>
                        <td className="py-2 pr-2 text-[#334155] font-medium">{item.reason}</td>
                        <td
                          className={`py-2 pr-2 font-medium whitespace-nowrap ${
                            item.category === 'Unusable' ? 'text-[#B91C1C]' : 'text-[#15803D]'
                          }`}
                        >
                          {item.category}
                        </td>
                        <td className="py-2 text-right font-mono font-semibold tabular-nums text-[#0F172A]">
                          {fmtKg(item.qty, 2)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
