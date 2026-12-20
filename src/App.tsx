import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  LayoutDashboard,
  FileSpreadsheet,
  ClipboardList,
  CheckSquare,
  PackageCheck,
  Shield,
  Activity,
  LogOut,
  Menu,
  X,
} from 'lucide-react';
import { LoginView } from './components/LoginView';
import { DashboardView } from './components/DashboardView';
import { StockSummaryView } from './components/StockSummaryView';
import { RequisitionView } from './components/RequisitionView';
import { ApprovalsView } from './components/ApprovalsView';
import { StoreIssueView } from './components/StoreIssueView';
import { AdminPanelView } from './components/AdminPanelView';
import { DatabaseStatusView } from './components/DatabaseStatusView';
import { ChallanPrintModal } from './components/ChallanPrintModal';
import { getDhakaToday } from './lib/date';
import { clearStockCache, readStockCache, writeStockCache } from './lib/stockCache';
import { extractSupabaseError, requireSupabase } from './lib/supabase';
import type { ParsedStockInsertRow } from './lib/sheetParser';
import type { AppUser, ModuleKey, RequisitionRow, StockCombination } from './types';

type ActiveRouteKey = ModuleKey | 'dashboard' | 'db_status';

interface NavItem {
  key: ActiveRouteKey;
  label: string;
  icon: typeof FileSpreadsheet;
  rootAdminOnly?: boolean;
  alwaysVisible?: boolean;
}

const NAV_ITEMS: NavItem[] = [
  { key: 'dashboard', label: 'Dashboard', icon: LayoutDashboard, alwaysVisible: true },
  { key: 'summary', label: 'Stock Summary', icon: FileSpreadsheet },
  { key: 'requisition', label: 'Requisition', icon: ClipboardList },
  { key: 'approvals', label: 'Approvals', icon: CheckSquare },
  { key: 'store', label: 'Store Issue', icon: PackageCheck },
  { key: 'admin', label: 'Admin Panel', icon: Shield },
  { key: 'db_status', label: 'DB Status', icon: Activity, rootAdminOnly: true },
];

function isBlankOrder(val: string): boolean {
  const t = val.trim().toLowerCase();
  return t === '' || t === '(blank)' || t === 'blank';
}

function isLikelyTruncatedCache(items: StockCombination[]): boolean {
  if (items.length === 0) return true;
  if (items.length === 1000) return true;
  // Detect old bug where PostgREST's 1000-row cap filled cache exclusively with (blank) rows
  return items.every((c) => isBlankOrder(c.allocated_order_wa));
}

interface CombosJsonPayload {
  active_date?: string | null;
  total_count?: number;
  truncated?: boolean;
  rows?: unknown[];
}

interface DistinctOrdersJsonPayload {
  active_date?: string | null;
  orders?: unknown[];
  counts?: unknown[];
  spinners?: unknown[];
}

function fastOrderSort(a: string, b: string): number {
  const al = a.trim().toLowerCase();
  const bl = b.trim().toLowerCase();
  const aBlank = al === '(blank)' || al === 'blank';
  const bBlank = bl === '(blank)' || bl === 'blank';
  if (aBlank !== bBlank) return aBlank ? 1 : -1;
  if (al < bl) return -1;
  if (al > bl) return 1;
  return 0;
}

function fastTextSort(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al < bl) return -1;
  if (al > bl) return 1;
  return 0;
}

function parseComboTuples(rawRows: unknown[], fallbackDate: string | null): StockCombination[] {
  return rawRows
    .filter((entry): entry is unknown[] => Array.isArray(entry))
    .map((tuple) => {
      const sQty = Math.round(Number(tuple[4] ?? 0) * 100) / 100;
      const qQty = Math.round(Number(tuple[5] ?? 0) * 100) / 100;
      return {
        allocated_order_wa: String(tuple[0] ?? ''),
        physical_count: String(tuple[1] ?? ''),
        physical_lot: String(tuple[2] ?? ''),
        spinner: String(tuple[3] ?? ''),
        stock_qty: sQty,
        queued_qty: qQty,
        max_qty: Math.max(Math.round((sQty - qQty) * 100) / 100, 0),
        upload_date: String(tuple[6] ?? fallbackDate ?? ''),
      };
    });
}

const SESSION_STORAGE_KEY = 'yarn_portal_session_v1';

interface StoredSession {
  user: AppUser;
  activeTab: ActiveRouteKey;
}

function readStoredSession(): StoredSession | null {
  try {
    const raw = window.localStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession>;
    if (!parsed?.user?.user_id || !parsed.user.user_name) return null;
    const validTabs = new Set<ActiveRouteKey>(NAV_ITEMS.map((n) => n.key));
    const user = parsed.user;
    const isAdminUser = (user.user_id ?? '').trim().toLowerCase() === 'admin';
    const perms = new Set(Array.isArray(user.permissions) ? user.permissions : []);
    let tab: ActiveRouteKey =
      parsed.activeTab && validTabs.has(parsed.activeTab) ? parsed.activeTab : 'dashboard';
    if (tab === 'db_status' && !isAdminUser) tab = 'dashboard';
    if (tab !== 'db_status' && tab !== 'dashboard' && perms.size > 0 && !perms.has(tab)) {
      const firstAllowed = NAV_ITEMS.find((item) => item.alwaysVisible || (!item.rootAdminOnly && perms.has(item.key as ModuleKey)));
      tab = firstAllowed?.key ?? 'dashboard';
    }
    return {
      user: {
        id: String(user.id ?? ''),
        user_id: String(user.user_id),
        user_name: String(user.user_name),
        designation: String(user.designation ?? ''),
        assigned_unit: String(user.assigned_unit ?? ''),
        user_type: user.user_type ?? 'Requester',
        phone_number: String(user.phone_number ?? ''),
        status: user.status ?? 'Active',
        permissions: Array.isArray(user.permissions) ? user.permissions : [],
        created_at: String(user.created_at ?? ''),
      },
      activeTab: tab,
    };
  } catch {
    return null;
  }
}

function writeStoredSession(user: AppUser, activeTab: ActiveRouteKey) {
  try {
    const safeUser: AppUser = {
      id: user.id,
      user_id: user.user_id,
      user_name: user.user_name,
      designation: user.designation,
      assigned_unit: user.assigned_unit,
      user_type: user.user_type,
      phone_number: user.phone_number,
      status: user.status,
      permissions: user.permissions,
      created_at: user.created_at,
    };
    window.localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ user: safeUser, activeTab }));
  } catch {
    // Ignore storage quota/privacy mode errors
  }
}

function clearStoredSession() {
  try {
    window.localStorage.removeItem(SESSION_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }
}

export default function App() {
  const [initialSession] = useState<StoredSession | null>(() => readStoredSession());
  const [currentUser, setCurrentUser] = useState<AppUser | null>(initialSession?.user ?? null);
  const [activeTab, setActiveTab] = useState<ActiveRouteKey>(initialSession?.activeTab ?? 'dashboard');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Two-tier browser-cached stock index:
  // Tier 1 (IndexedDB, ~25 KB): full distinct orders, counts, spinners even on 368k+ row sheets
  // Tier 2 (in-memory, on-demand per order): exact combinations (count/lot/spinner/stock/que) for selected orders
  const [combinations, setCombinations] = useState<StockCombination[]>([]);
  const [availableOrders, setAvailableOrders] = useState<string[]>([]);
  const [availableCounts, setAvailableCounts] = useState<string[]>([]);
  const [availableSpinners, setAvailableSpinners] = useState<string[]>([]);
  const [stockIndexMode, setStockIndexMode] = useState<'full' | 'orders_index'>('orders_index');
  const [loadingOrder, setLoadingOrder] = useState(false);
  const loadedOrdersRef = useRef<Set<string>>(new Set());

  const [activeStockDate, setActiveStockDate] = useState<string | null>(null);
  const [cacheUpdatedAt, setCacheUpdatedAt] = useState<string | null>(null);
  const [cacheSource, setCacheSource] = useState<'indexeddb' | 'upload' | 'database' | 'none'>('none');
  const [includeAllCached, setIncludeAllCached] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);

  // On-demand printable challan modal
  const [printingChallan, setPrintingChallan] = useState<RequisitionRow | null>(null);

  const todayDhaka = getDhakaToday();

  const isRootAdmin = (currentUser?.user_id ?? '').trim().toLowerCase() === 'admin';

  const authorizedNav = useMemo(() => {
    if (!currentUser) return [];
    const perms = new Set(currentUser.permissions ?? []);
    const isAdminUser = (currentUser.user_id ?? '').trim().toLowerCase() === 'admin';
    return NAV_ITEMS.filter((item) => {
      if (item.alwaysVisible) return true;
      if (item.rootAdminOnly) return isAdminUser;
      return perms.has(item.key as ModuleKey);
    });
  }, [currentUser]);

  const currentUserId = currentUser?.user_id ?? null;

  const refreshStockMeta = useCallback(
    async (includeAllDates = false, forceNetwork = false) => {
      if (!currentUserId) return;
      setMetaError(null);
      setIncludeAllCached(includeAllDates);

      // 1. Check browser IndexedDB cache first unless user explicitly requested a network sync
      if (!forceNetwork) {
        const cached = await readStockCache(includeAllDates);
        const hasOrdersCache =
          cached?.mode === 'orders_index' && Array.isArray(cached.orders) && cached.orders.length > 0;
        const hasFullCache =
          cached &&
          cached.mode !== 'orders_index' &&
          cached.combinations.length > 0 &&
          cached.combinations.length < 50000 &&
          !isLikelyTruncatedCache(cached.combinations);

        if (hasOrdersCache || hasFullCache) {
          if (hasOrdersCache && cached) {
            setStockIndexMode('orders_index');
            setAvailableOrders(cached.orders ?? []);
            setAvailableCounts(cached.counts ?? []);
            setAvailableSpinners(cached.spinners ?? []);
            setCombinations([]);
            loadedOrdersRef.current.clear();
          } else if (cached) {
            setStockIndexMode('full');
            setCombinations(cached.combinations);
            setAvailableOrders([]);
            setAvailableCounts([]);
            setAvailableSpinners([]);
          }
          setActiveStockDate(cached!.activeStockDate);
          setCacheUpdatedAt(cached!.updatedAt);
          setCacheSource('indexeddb');

          // Tiny ~20-byte check so non-admin users automatically receive new uploads from other devices
          try {
            const client = requireSupabase();
            const dateRes = await client.rpc('get_active_stock_date');
            const latestDate = !dateRes.error && dateRes.data ? String(dateRes.data) : null;
            if (!latestDate || latestDate === cached!.activeStockDate) {
              return;
            }
          } catch {
            // Stay on cached data if offline or check fails transiently
            return;
          }
        }
      }

      // 2. Fetch from Supabase only when cache is empty/stale or user clicks Refresh/Sync
      try {
        const client = requireSupabase();
        loadedOrdersRef.current.clear();

        // Primary path (Tier 1): ultra-lightweight distinct orders/counts/spinners (~25 KB even on 368k+ rows)
        const ordersRes = await client.rpc('get_stock_distinct_orders_json', {
          p_include_all_dates: includeAllDates,
        });

        if (!ordersRes.error && ordersRes.data && typeof ordersRes.data === 'object') {
          const payload = ordersRes.data as DistinctOrdersJsonPayload;
          const resolvedDate = payload.active_date ? String(payload.active_date) : null;
          const orders = Array.isArray(payload.orders) ? payload.orders.map((v) => String(v)) : [];
          const counts = Array.isArray(payload.counts) ? payload.counts.map((v) => String(v)) : [];
          const spinners = Array.isArray(payload.spinners) ? payload.spinners.map((v) => String(v)) : [];
          const nowIso = new Date().toISOString();

          setStockIndexMode('orders_index');
          setActiveStockDate(resolvedDate);
          setAvailableOrders(orders);
          setAvailableCounts(counts);
          setAvailableSpinners(spinners);
          setCombinations([]);
          setCacheUpdatedAt(nowIso);
          setCacheSource('database');

          await writeStockCache({
            activeStockDate: resolvedDate,
            includeAllDates,
            updatedAt: nowIso,
            mode: 'orders_index',
            orders,
            counts,
            spinners,
            combinations: [],
          });
          return;
        }

        // Secondary fallback: single-row JSONB combinations RPC (if new Tier-1 RPC hasn't been run yet)
        let resolvedDate: string | null = null;
        let finalCombos: StockCombination[] = [];
        let truncatedNotice: string | null = null;

        const jsonRes = await client.rpc('get_stock_combinations_json', {
          p_include_all_dates: includeAllDates,
        });

        if (!jsonRes.error && jsonRes.data && typeof jsonRes.data === 'object') {
          const payload = jsonRes.data as CombosJsonPayload;
          resolvedDate = payload.active_date ? String(payload.active_date) : null;
          const rawRows = Array.isArray(payload.rows) ? payload.rows : [];
          finalCombos = parseComboTuples(rawRows, resolvedDate);

          if (payload.truncated) {
            // Do NOT show a scary 50k red banner; keep unique lists and let per-order on-demand lookup handle any order!
            const ordSet = new Set<string>();
            const cntSet = new Set<string>();
            const spnSet = new Set<string>();
            for (const row of finalCombos) {
              if (row.allocated_order_wa.trim()) ordSet.add(row.allocated_order_wa.trim());
              if (row.physical_count.trim()) cntSet.add(row.physical_count.trim());
              if (row.spinner.trim()) spnSet.add(row.spinner.trim());
            }
            const orders = Array.from(ordSet).sort(fastOrderSort);
            const counts = Array.from(cntSet).sort(fastTextSort);
            const spinners = Array.from(spnSet).sort(fastTextSort);
            const nowIso = new Date().toISOString();

            setStockIndexMode('orders_index');
            setActiveStockDate(resolvedDate);
            setAvailableOrders(orders);
            setAvailableCounts(counts);
            setAvailableSpinners(spinners);
            setCombinations(finalCombos);
            setCacheUpdatedAt(nowIso);
            setCacheSource('database');

            await writeStockCache({
              activeStockDate: resolvedDate,
              includeAllDates,
              updatedAt: nowIso,
              mode: 'orders_index',
              orders,
              counts,
              spinners,
              combinations: [],
            });
            return;
          }
        } else {
          // Legacy fallback when get_stock_combinations_json has not been run in Supabase yet
          const dateRes = await client.rpc('get_active_stock_date');
          resolvedDate = dateRes.error ? null : dateRes.data ? String(dateRes.data) : null;

          if (!resolvedDate) {
            const latestRes = await client
              .from('stock_summary')
              .select('upload_date')
              .order('upload_date', { ascending: false })
              .limit(1);
            if (latestRes.data && latestRes.data.length > 0) {
              resolvedDate = String(latestRes.data[0].upload_date);
            }
          }

          // Exclude literal "(blank)" first so PostgREST's 1,000-row cap never hides real orders
          const combosRes = await client
            .rpc('get_stock_combinations', { p_include_all_dates: includeAllDates })
            .neq('allocated_order_wa', '(blank)');

          if (!combosRes.error) {
            const fetched = ((combosRes.data as StockCombination[]) ?? []).map((row) => ({
              ...row,
              stock_qty: Number(row.stock_qty ?? 0),
              queued_qty: Number(row.queued_qty ?? 0),
              max_qty: Number(row.max_qty ?? 0),
            }));
            finalCombos = fetched;
            if (fetched.length >= 1000) {
              truncatedNotice =
                'Dropdown list hit Supabase’s 1,000-row API limit. Re-run the updated supabase_schema.sql in Supabase SQL Editor (adds get_stock_combinations_json) and tap Refresh to load every order number.';
            }
          } else {
            const isTimeout =
              combosRes.error.code === '57014' || /statement timeout/i.test(combosRes.error.message || '');
            if (!isTimeout || !resolvedDate) throw combosRes.error;

            const reqRes = await client
              .from('requisitions')
              .select('allocated_order_wa, physical_count, physical_lot, spinner, required_qty')
              .in('status', ['Pending Approval', 'Approved']);

            const queueMap = new Map<string, number>();
            if (!reqRes.error && Array.isArray(reqRes.data)) {
              for (const r of reqRes.data) {
                const k = [
                  String(r.allocated_order_wa ?? '').trim().toLowerCase(),
                  String(r.physical_count ?? '').trim().toLowerCase(),
                  String(r.physical_lot ?? '').trim().toLowerCase(),
                  String(r.spinner ?? '').trim().toLowerCase(),
                ].join('|');
                queueMap.set(k, (queueMap.get(k) ?? 0) + Number(r.required_qty ?? 0));
              }
            }

            const aggMap = new Map<string, StockCombination>();
            let lastId = 0;
            const BATCH = 1000;
            const MAX_BATCHES = 30;

            for (let b = 0; b < MAX_BATCHES; b++) {
              let q = client
                .from('stock_summary')
                .select('id, upload_date, allocated_order_wa, physical_count, physical_lot, spinner, stock_qty')
                .neq('allocated_order_wa', '(blank)')
                .gt('id', lastId)
                .order('id', { ascending: true })
                .limit(BATCH);

              if (!includeAllDates) q = q.eq('upload_date', resolvedDate);

              const { data: pageData, error: pageErr } = await q;
              if (pageErr) throw pageErr;
              if (!pageData || pageData.length === 0) break;

              for (const row of pageData) {
                const order = String(row.allocated_order_wa ?? '').trim();
                if (!order) continue;
                const count = String(row.physical_count ?? '').trim();
                const lot = String(row.physical_lot ?? '').trim();
                const spinner = String(row.spinner ?? '').trim();
                const key = `${order.toLowerCase()}|${count.toLowerCase()}|${lot.toLowerCase()}|${spinner.toLowerCase()}`;
                const existing = aggMap.get(key);
                if (existing) {
                  existing.stock_qty += Number(row.stock_qty ?? 0);
                  if (String(row.upload_date) > existing.upload_date) {
                    existing.upload_date = String(row.upload_date);
                  }
                } else {
                  aggMap.set(key, {
                    allocated_order_wa: order,
                    physical_count: count,
                    physical_lot: lot,
                    spinner,
                    stock_qty: Number(row.stock_qty ?? 0),
                    queued_qty: 0,
                    max_qty: 0,
                    upload_date: String(row.upload_date ?? resolvedDate),
                  });
                }
              }

              lastId = Number(pageData[pageData.length - 1].id);
              if (pageData.length < BATCH) break;
            }

            finalCombos = Array.from(aggMap.values()).map((c) => {
              const k = `${c.allocated_order_wa.toLowerCase()}|${c.physical_count.toLowerCase()}|${c.physical_lot.toLowerCase()}|${c.spinner.toLowerCase()}`;
              const qQty = Math.round((queueMap.get(k) ?? 0) * 100) / 100;
              const sQty = Math.round(c.stock_qty * 100) / 100;
              return {
                ...c,
                stock_qty: sQty,
                queued_qty: qQty,
                max_qty: Math.max(Math.round((sQty - qQty) * 100) / 100, 0),
              };
            });
          }
        }

        setStockIndexMode('full');
        setAvailableOrders([]);
        setAvailableCounts([]);
        setAvailableSpinners([]);
        setActiveStockDate(resolvedDate);
        const nowIso = new Date().toISOString();
        setCombinations(finalCombos);
        setCacheUpdatedAt(nowIso);
        setCacheSource('database');
        if (truncatedNotice) setMetaError(truncatedNotice);

        await writeStockCache({
          activeStockDate: resolvedDate,
          includeAllDates,
          updatedAt: nowIso,
          mode: 'full',
          combinations: finalCombos,
        });
      } catch (err) {
        setMetaError(`[Load stock filter index] ${extractSupabaseError(err, 'Unable to load stock combination index.')}`);
      }
    },
    [currentUserId]
  );

  // Tier 2: load exact combinations (count/lot/spinner/stock/queued) for a single selected Order Number
  const ensureOrderLoaded = useCallback(
    async (rawOrder: string) => {
      const orderTrim = rawOrder.trim();
      if (!orderTrim) return;
      const orderKey = orderTrim.toLowerCase();
      if (stockIndexMode === 'full' && combinations.length > 0 && combinations.length < 50000) return;
      if (loadedOrdersRef.current.has(orderKey)) return;

      setLoadingOrder(true);
      try {
        const client = requireSupabase();
        let fetchedRows: StockCombination[] = [];

        const rpcRes = await client.rpc('get_stock_combinations_for_order', {
          p_order: orderTrim,
          p_include_all_dates: includeAllCached,
        });

        if (!rpcRes.error && rpcRes.data && typeof rpcRes.data === 'object') {
          const payload = rpcRes.data as CombosJsonPayload;
          const resolvedDate = payload.active_date ? String(payload.active_date) : activeStockDate;
          const rawRows = Array.isArray(payload.rows) ? payload.rows : [];
          fetchedRows = parseComboTuples(rawRows, resolvedDate);
        } else {
          // Direct indexed fallback when get_stock_combinations_for_order hasn't been executed in SQL yet
          let stockQ = client
            .from('stock_summary')
            .select('upload_date, allocated_order_wa, physical_count, physical_lot, spinner, stock_qty')
            .eq('allocated_order_wa', orderTrim)
            .limit(1000);
          if (!includeAllCached && activeStockDate) {
            stockQ = stockQ.eq('upload_date', activeStockDate);
          }

          const [stockRes, reqRes] = await Promise.all([
            stockQ,
            client
              .from('requisitions')
              .select('allocated_order_wa, physical_count, physical_lot, spinner, required_qty')
              .eq('allocated_order_wa', orderTrim)
              .in('status', ['Pending Approval', 'Approved']),
          ]);

          if (stockRes.error) throw stockRes.error;

          const queueMap = new Map<string, number>();
          if (!reqRes.error && Array.isArray(reqRes.data)) {
            for (const r of reqRes.data) {
              const k = [
                String(r.allocated_order_wa ?? '').trim().toLowerCase(),
                String(r.physical_count ?? '').trim().toLowerCase(),
                String(r.physical_lot ?? '').trim().toLowerCase(),
                String(r.spinner ?? '').trim().toLowerCase(),
              ].join('|');
              queueMap.set(k, (queueMap.get(k) ?? 0) + Number(r.required_qty ?? 0));
            }
          }

          const aggMap = new Map<string, StockCombination>();
          for (const row of stockRes.data ?? []) {
            const o = String(row.allocated_order_wa ?? '').trim();
            const c = String(row.physical_count ?? '').trim();
            const l = String(row.physical_lot ?? '').trim();
            const s = String(row.spinner ?? '').trim();
            const k = `${o.toLowerCase()}|${c.toLowerCase()}|${l.toLowerCase()}|${s.toLowerCase()}`;
            const existing = aggMap.get(k);
            if (existing) {
              existing.stock_qty += Number(row.stock_qty ?? 0);
              if (String(row.upload_date) > existing.upload_date) {
                existing.upload_date = String(row.upload_date);
              }
            } else {
              aggMap.set(k, {
                allocated_order_wa: o,
                physical_count: c,
                physical_lot: l,
                spinner: s,
                stock_qty: Number(row.stock_qty ?? 0),
                queued_qty: 0,
                max_qty: 0,
                upload_date: String(row.upload_date ?? activeStockDate ?? ''),
              });
            }
          }

          fetchedRows = Array.from(aggMap.values()).map((item) => {
            const k = `${item.allocated_order_wa.toLowerCase()}|${item.physical_count.toLowerCase()}|${item.physical_lot.toLowerCase()}|${item.spinner.toLowerCase()}`;
            const sQty = Math.round(item.stock_qty * 100) / 100;
            const qQty = Math.round((queueMap.get(k) ?? 0) * 100) / 100;
            return {
              ...item,
              stock_qty: sQty,
              queued_qty: qQty,
              max_qty: Math.max(Math.round((sQty - qQty) * 100) / 100, 0),
            };
          });
        }

        loadedOrdersRef.current.add(orderKey);
        setCombinations((prev) => {
          const withoutOrder = prev.filter((r) => r.allocated_order_wa.trim().toLowerCase() !== orderKey);
          return [...withoutOrder, ...fetchedRows];
        });
      } catch (err) {
        setMetaError(`[Load order ${orderTrim}] ${extractSupabaseError(err, 'Failed to load yarn lots for selected order.')}`);
      } finally {
        setLoadingOrder(false);
      }
    },
    [activeStockDate, combinations.length, includeAllCached, stockIndexMode]
  );

  // Rebuild dropdown cache straight from newly uploaded Excel/CSV rows (ZERO DB download egress!)
  const handleStockUploadedLocally = useCallback(
    async (uploadDate: string, uploadedRows: ParsedStockInsertRow[]) => {
      const client = requireSupabase();
      const reqRes = await client
        .from('requisitions')
        .select('allocated_order_wa, physical_count, physical_lot, spinner, required_qty')
        .in('status', ['Pending Approval', 'Approved']);

      const queueMap = new Map<string, number>();
      if (!reqRes.error && Array.isArray(reqRes.data)) {
        for (const r of reqRes.data) {
          const k = [
            String(r.allocated_order_wa ?? '').trim().toLowerCase(),
            String(r.physical_count ?? '').trim().toLowerCase(),
            String(r.physical_lot ?? '').trim().toLowerCase(),
            String(r.spinner ?? '').trim().toLowerCase(),
          ].join('|');
          queueMap.set(k, (queueMap.get(k) ?? 0) + Number(r.required_qty ?? 0));
        }
      }

      const aggMap = new Map<string, StockCombination>();
      for (const row of uploadedRows) {
        const order = row.allocated_order_wa.trim();
        if (!order) continue;
        const count = row.physical_count.trim();
        const lot = row.physical_lot.trim();
        const spinner = row.spinner.trim();
        const key = `${order.toLowerCase()}|${count.toLowerCase()}|${lot.toLowerCase()}|${spinner.toLowerCase()}`;
        const existing = aggMap.get(key);
        if (existing) {
          existing.stock_qty += Number(row.stock_qty ?? 0);
        } else {
          aggMap.set(key, {
            allocated_order_wa: order,
            physical_count: count,
            physical_lot: lot,
            spinner,
            stock_qty: Number(row.stock_qty ?? 0),
            queued_qty: 0,
            max_qty: 0,
            upload_date: uploadDate,
          });
        }
      }

      const builtList = Array.from(aggMap.values()).map((c) => {
        const k = `${c.allocated_order_wa.toLowerCase()}|${c.physical_count.toLowerCase()}|${c.physical_lot.toLowerCase()}|${c.spinner.toLowerCase()}`;
        const qQty = Math.round((queueMap.get(k) ?? 0) * 100) / 100;
        const sQty = Math.round(c.stock_qty * 100) / 100;
        return {
          ...c,
          stock_qty: sQty,
          queued_qty: qQty,
          max_qty: Math.max(Math.round((sQty - qQty) * 100) / 100, 0),
        };
      });

      const nowIso = new Date().toISOString();
      loadedOrdersRef.current.clear();
      setActiveStockDate(uploadDate);
      setCacheUpdatedAt(nowIso);
      setCacheSource('upload');

      if (builtList.length > 5000) {
        const ordSet = new Set<string>();
        const cntSet = new Set<string>();
        const spnSet = new Set<string>();
        for (const item of builtList) {
          if (item.allocated_order_wa.trim()) ordSet.add(item.allocated_order_wa.trim());
          if (item.physical_count.trim()) cntSet.add(item.physical_count.trim());
          if (item.spinner.trim()) spnSet.add(item.spinner.trim());
        }
        const orders = Array.from(ordSet).sort(fastOrderSort);
        const counts = Array.from(cntSet).sort(fastTextSort);
        const spinners = Array.from(spnSet).sort(fastTextSort);
        setStockIndexMode('orders_index');
        setAvailableOrders(orders);
        setAvailableCounts(counts);
        setAvailableSpinners(spinners);
        setCombinations([]);
        await writeStockCache({
          activeStockDate: uploadDate,
          includeAllDates: false,
          updatedAt: nowIso,
          mode: 'orders_index',
          orders,
          counts,
          spinners,
          combinations: [],
        });
      } else {
        setStockIndexMode('full');
        setAvailableOrders([]);
        setAvailableCounts([]);
        setAvailableSpinners([]);
        setCombinations(builtList);
        await writeStockCache({
          activeStockDate: uploadDate,
          includeAllDates: false,
          updatedAt: nowIso,
          mode: 'full',
          combinations: builtList,
        });
      }
    },
    []
  );

  // Instant optimistic delta update to browser-cached stock combinations (persisted in IndexedDB)
  const handlePatchCombination = useCallback(
    (
      key: { allocated_order_wa: string; physical_count: string; physical_lot: string; spinner: string },
      delta: { stockDelta?: number; queuedDelta?: number }
    ) => {
      const kOrder = key.allocated_order_wa.trim().toLowerCase();
      const kCount = key.physical_count.trim().toLowerCase();
      const kLot = key.physical_lot.trim().toLowerCase();
      const kSpinner = key.spinner.trim().toLowerCase();

      setCombinations((prev) => {
        let changed = false;
        const next = prev.map((row) => {
          if (
            row.allocated_order_wa.trim().toLowerCase() === kOrder &&
            row.physical_count.trim().toLowerCase() === kCount &&
            row.physical_lot.trim().toLowerCase() === kLot &&
            row.spinner.trim().toLowerCase() === kSpinner
          ) {
            changed = true;
            const sQty = Math.round((Number(row.stock_qty) + (delta.stockDelta ?? 0)) * 100) / 100;
            const qQty = Math.max(
              0,
              Math.round((Number(row.queued_qty) + (delta.queuedDelta ?? 0)) * 100) / 100
            );
            return {
              ...row,
              stock_qty: sQty,
              queued_qty: qQty,
              max_qty: Math.max(0, Math.round((sQty - qQty) * 100) / 100),
            };
          }
          return row;
        });

        if (changed && stockIndexMode === 'full') {
          void writeStockCache({
            activeStockDate,
            includeAllDates: includeAllCached,
            updatedAt: new Date().toISOString(),
            mode: 'full',
            combinations: next,
          });
        }
        return changed ? next : prev;
      });
    },
    [activeStockDate, includeAllCached, stockIndexMode]
  );

  const handleClearBrowserCache = useCallback(async () => {
    await clearStockCache();
    loadedOrdersRef.current.clear();
    setCombinations([]);
    setAvailableOrders([]);
    setAvailableCounts([]);
    setAvailableSpinners([]);
    setCacheUpdatedAt(null);
    setCacheSource('none');
  }, []);

  useEffect(() => {
    if (!currentUserId) return;
    void refreshStockMeta(false, false);
  }, [currentUserId, refreshStockMeta]);

  // Persist non-sensitive session profile and current tab across browser refreshes
  useEffect(() => {
    if (!currentUser) return;
    writeStoredSession(currentUser, activeTab);
  }, [currentUser, activeTab]);

  // Silently verify restored session account is still Active & sync any role/permission updates
  useEffect(() => {
    if (!initialSession?.user.user_id) return;
    let cancelled = false;
    (async () => {
      try {
        const client = requireSupabase();
        const { data, error } = await client
          .from('app_users')
          .select('id, user_id, user_name, designation, assigned_unit, user_type, phone_number, status, permissions, created_at')
          .eq('user_id', initialSession.user.user_id)
          .maybeSingle();
        if (cancelled || error) return;
        if (!data || data.status !== 'Active') {
          clearStoredSession();
          setCurrentUser(null);
          return;
        }
        const refreshed: AppUser = {
          id: String(data.id ?? ''),
          user_id: String(data.user_id),
          user_name: String(data.user_name ?? data.user_id),
          designation: String(data.designation ?? ''),
          assigned_unit: String(data.assigned_unit ?? ''),
          user_type: (data.user_type as AppUser['user_type']) ?? 'Requester',
          phone_number: String(data.phone_number ?? ''),
          status: 'Active',
          permissions: Array.isArray(data.permissions) ? (data.permissions as ModuleKey[]) : [],
          created_at: String(data.created_at ?? ''),
        };
        setCurrentUser(refreshed);
        const isAdminUser = refreshed.user_id.trim().toLowerCase() === 'admin';
        const perms = new Set(refreshed.permissions);
        setActiveTab((prevTab) => {
          if (prevTab === 'dashboard') return prevTab;
          if (prevTab === 'db_status' && isAdminUser) return prevTab;
          if (prevTab !== 'db_status' && perms.has(prevTab)) return prevTab;
          return 'dashboard';
        });
      } catch {
        // Keep restored session on transient network failure
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initialSession]);

  function handleLoginSuccess(user: AppUser) {
    setCurrentUser(user);
    const nextTab: ActiveRouteKey = 'dashboard';
    setActiveTab(nextTab);
    writeStoredSession(user, nextTab);
  }

  function handleCurrentUserUpdated(updated: AppUser) {
    setCurrentUser(updated);
    const isAdminUser = (updated.user_id ?? '').trim().toLowerCase() === 'admin';
    if (activeTab === 'dashboard' || (activeTab === 'db_status' && isAdminUser)) {
      writeStoredSession(updated, activeTab);
      return;
    }
    const perms = new Set(updated.permissions ?? []);
    if (activeTab === 'db_status' || !perms.has(activeTab)) {
      const nextTab: ActiveRouteKey = 'dashboard';
      setActiveTab(nextTab);
      writeStoredSession(updated, nextTab);
    } else {
      writeStoredSession(updated, activeTab);
    }
  }

  function handleLogout() {
    clearStoredSession();
    setCurrentUser(null);
    setPrintingChallan(null);
    setMetaError(null);
    setMobileMenuOpen(false);
  }

  if (!currentUser) {
    return <LoginView onLoginSuccess={handleLoginSuccess} />;
  }

  const activeNavItem = authorizedNav.find((n) => n.key === activeTab) ?? authorizedNav[0];
  const displayRoleOrDesignation = currentUser.designation?.trim() || currentUser.user_type;

  return (
    <div className="min-h-screen bg-[#F7F8FA] text-[#0F172A]">
      <div className={printingChallan ? 'no-print flex min-h-screen' : 'flex min-h-screen'}>
        {/* Desktop Sidebar */}
        <aside className="hidden w-60 shrink-0 flex-col border-r border-[#E2E8F0] bg-white lg:flex">
          <div className="flex h-14 items-center border-b border-[#E2E8F0] px-5">
            <span className="text-sm font-bold tracking-tight text-[#0F172A] whitespace-nowrap">
              Yarn Requisition Portal
            </span>
          </div>

          <nav className="flex-1 space-y-0.5 p-3" aria-label="Primary">
            {authorizedNav.map((item) => {
              const Icon = item.icon;
              const isActive = activeTab === item.key;
              return (
                <button
                  key={item.key}
                  type="button"
                  onClick={() => setActiveTab(item.key)}
                  className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-xs font-medium transition-colors whitespace-nowrap active:scale-[0.99] ${
                    isActive
                      ? 'bg-[#1E3A5F] text-white'
                      : 'text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A]'
                  }`}
                >
                  <Icon className="h-4 w-4 shrink-0" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>

          <div className="border-t border-[#E2E8F0] p-4">
            <div className="text-xs font-semibold text-[#0F172A] truncate">
              {currentUser.user_name}
            </div>
            <div className="mt-0.5 text-[11px] text-[#64748B] truncate">
              {displayRoleOrDesignation}
              {currentUser.assigned_unit ? ` · ${currentUser.assigned_unit}` : ''}
            </div>
            <button
              type="button"
              onClick={handleLogout}
              className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#334155] transition-colors hover:bg-[#F1F5F9]"
            >
              <LogOut className="h-3.5 w-3.5" />
              Sign Out
            </button>
          </div>
        </aside>

        {/* Mobile Drawer */}
        {mobileMenuOpen && (
          <div className="fixed inset-0 z-40 flex lg:hidden">
            <div
              className="fixed inset-0 bg-slate-900/40"
              onClick={() => setMobileMenuOpen(false)}
            />
            <aside className="relative z-50 flex w-64 flex-col bg-white shadow-xl">
              <div className="flex h-14 items-center justify-between border-b border-[#E2E8F0] px-4">
                <span className="text-sm font-bold text-[#0F172A]">Yarn Requisition Portal</span>
                <button
                  type="button"
                  onClick={() => setMobileMenuOpen(false)}
                  aria-label="Close navigation"
                  className="rounded p-1.5 text-[#475569] hover:bg-[#F1F5F9]"
                >
                  <X className="h-4 w-4" />
                </button>
              </div>
              <nav className="flex-1 space-y-0.5 p-3">
                {authorizedNav.map((item) => {
                  const Icon = item.icon;
                  const isActive = activeTab === item.key;
                  return (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => {
                        setActiveTab(item.key);
                        setMobileMenuOpen(false);
                      }}
                      className={`flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-left text-xs font-medium ${
                        isActive
                          ? 'bg-[#1E3A5F] text-white'
                          : 'text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A]'
                      }`}
                    >
                      <Icon className="h-4 w-4 shrink-0" />
                      <span>{item.label}</span>
                    </button>
                  );
                })}
              </nav>
              <div className="border-t border-[#E2E8F0] p-4">
                <div className="text-xs font-semibold text-[#0F172A]">{currentUser.user_name}</div>
                <div className="mt-0.5 text-[11px] text-[#64748B]">
                  {displayRoleOrDesignation}
                  {currentUser.assigned_unit ? ` · ${currentUser.assigned_unit}` : ''}
                </div>
                <button
                  type="button"
                  onClick={handleLogout}
                  className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#334155]"
                >
                  <LogOut className="h-3.5 w-3.5" />
                  Sign Out
                </button>
              </div>
            </aside>
          </div>
        )}

        {/* Main Content Area */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex h-14 items-center justify-between gap-4 border-b border-[#E2E8F0] bg-white px-4 lg:px-8">
            <div className="flex min-w-0 items-center gap-3">
              <button
                type="button"
                onClick={() => setMobileMenuOpen(true)}
                aria-label="Open navigation"
                className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[#CBD5E1] text-[#334155] lg:hidden"
              >
                <Menu className="h-4 w-4" />
              </button>
              <div className="flex items-center gap-2 text-xs text-[#64748B] truncate">
                <span className="hidden sm:inline">Portal</span>
                <span className="hidden sm:inline" aria-hidden="true">/</span>
                <span className="font-semibold text-[#0F172A] truncate">
                  {activeNavItem?.label ?? 'Dashboard'}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-4 text-xs shrink-0">
              <span className="hidden font-mono text-[#64748B] tabular-nums md:inline whitespace-nowrap">
                {todayDhaka} (Asia/Dhaka)
              </span>
              <span className="hidden text-[#CBD5E1] md:inline" aria-hidden="true">|</span>
              <span className="font-medium text-[#0F172A] truncate max-w-[180px]">
                {currentUser.user_name}
              </span>
              <span className="hidden text-[#64748B] sm:inline whitespace-nowrap truncate max-w-[180px]">
                {displayRoleOrDesignation}
              </span>
            </div>
          </header>

          <main className="flex-1 p-4 lg:p-8">
            <div className="mx-auto max-w-[1320px]">
              {metaError && (
                <div className="mb-4 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-4 py-2.5 text-xs text-[#991B1B]">
                  {metaError}
                </div>
              )}

              {activeTab === 'dashboard' ? (
                <DashboardView activeStockDate={activeStockDate} />
              ) : activeTab === 'summary' ? (
                <StockSummaryView
                  currentUser={currentUser}
                  combinations={combinations}
                  availableOrders={availableOrders}
                  availableCounts={availableCounts}
                  availableSpinners={availableSpinners}
                  loadingOrder={loadingOrder}
                  onEnsureOrderLoaded={ensureOrderLoaded}
                  activeStockDate={activeStockDate}
                  onRefreshStockMeta={refreshStockMeta}
                  onStockUploadedLocally={handleStockUploadedLocally}
                />
              ) : activeTab === 'requisition' ? (
                <RequisitionView
                  currentUser={currentUser}
                  combinations={combinations}
                  availableOrders={availableOrders}
                  availableCounts={availableCounts}
                  availableSpinners={availableSpinners}
                  loadingOrder={loadingOrder}
                  onEnsureOrderLoaded={ensureOrderLoaded}
                  activeStockDate={activeStockDate}
                  onRefreshDropdowns={() => refreshStockMeta(includeAllCached, true)}
                  onPatchCombination={handlePatchCombination}
                  onPrintChallan={setPrintingChallan}
                />
              ) : activeTab === 'approvals' ? (
                <ApprovalsView
                  currentUser={currentUser}
                  combinations={combinations}
                  onPatchCombination={handlePatchCombination}
                  onPrintChallan={setPrintingChallan}
                />
              ) : activeTab === 'store' ? (
                <StoreIssueView
                  currentUser={currentUser}
                  combinations={combinations}
                  onPatchCombination={handlePatchCombination}
                  onPrintChallan={setPrintingChallan}
                />
              ) : activeTab === 'admin' ? (
                <AdminPanelView
                  currentUser={currentUser}
                  onCurrentUserUpdated={handleCurrentUserUpdated}
                />
              ) : activeTab === 'db_status' && isRootAdmin ? (
                <DatabaseStatusView
                  cachedCount={stockIndexMode === 'orders_index' ? availableOrders.length : combinations.length}
                  cachedLabel={stockIndexMode === 'orders_index' ? 'orders cached' : 'items'}
                  loadedLotsCount={stockIndexMode === 'orders_index' ? combinations.length : undefined}
                  activeStockDate={activeStockDate}
                  cacheUpdatedAt={cacheUpdatedAt}
                  cacheSource={cacheSource}
                  onRefreshCache={() => refreshStockMeta(includeAllCached, true)}
                  onClearCache={handleClearBrowserCache}
                />
              ) : (
                <div className="rounded-lg border border-[#E2E8F0] bg-white p-8 text-center text-sm text-[#64748B]">
                  No module assigned to your account. Contact an administrator for access.
                </div>
              )}
            </div>
          </main>
        </div>
      </div>

      {/* On-demand printable Challan modal */}
      <ChallanPrintModal
        requisition={printingChallan}
        onClose={() => setPrintingChallan(null)}
      />
    </div>
  );
}
