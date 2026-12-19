import { useCallback, useEffect, useMemo, useState } from 'react';
import {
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

type ActiveRouteKey = ModuleKey | 'db_status';

interface NavItem {
  key: ActiveRouteKey;
  label: string;
  icon: typeof FileSpreadsheet;
  adminOnly?: boolean;
}

const NAV_ITEMS: NavItem[] = [
  { key: 'summary', label: 'Stock Summary', icon: FileSpreadsheet },
  { key: 'requisition', label: 'Requisition', icon: ClipboardList },
  { key: 'approvals', label: 'Approvals', icon: CheckSquare },
  { key: 'store', label: 'Store Issue', icon: PackageCheck },
  { key: 'admin', label: 'Admin Panel', icon: Shield },
  { key: 'db_status', label: 'DB Status', icon: Activity, adminOnly: true },
];

export default function App() {
  const [currentUser, setCurrentUser] = useState<AppUser | null>(null);
  const [activeTab, setActiveTab] = useState<ActiveRouteKey>('summary');
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  // Browser-cached stock combinations (IndexedDB + React memory) to eliminate repeated DB egress
  const [combinations, setCombinations] = useState<StockCombination[]>([]);
  const [activeStockDate, setActiveStockDate] = useState<string | null>(null);
  const [cacheUpdatedAt, setCacheUpdatedAt] = useState<string | null>(null);
  const [cacheSource, setCacheSource] = useState<'indexeddb' | 'upload' | 'database' | 'none'>('none');
  const [includeAllCached, setIncludeAllCached] = useState(false);
  const [metaError, setMetaError] = useState<string | null>(null);

  // On-demand printable challan modal
  const [printingChallan, setPrintingChallan] = useState<RequisitionRow | null>(null);

  const todayDhaka = getDhakaToday();

  const isAdmin = currentUser?.user_type === 'Admin';

  const authorizedNav = useMemo(() => {
    if (!currentUser) return [];
    const perms = new Set(currentUser.permissions ?? []);
    return NAV_ITEMS.filter((item) => {
      if (item.adminOnly) return currentUser.user_type === 'Admin';
      return perms.has(item.key as ModuleKey);
    });
  }, [currentUser]);

  const refreshStockMeta = useCallback(
    async (includeAllDates = false, forceNetwork = false) => {
      if (!currentUser) return;
      setMetaError(null);
      setIncludeAllCached(includeAllDates);

      // 1. Check browser IndexedDB cache first unless user explicitly requested a network sync
      if (!forceNetwork) {
        const cached = await readStockCache(includeAllDates);
        if (cached && cached.combinations.length > 0) {
          setCombinations(cached.combinations);
          setActiveStockDate(cached.activeStockDate);
          setCacheUpdatedAt(cached.updatedAt);
          setCacheSource('indexeddb');
          return;
        }
      }

      // 2. Fetch from Supabase only when cache is empty or user clicks Refresh/Sync
      try {
        const client = requireSupabase();
        const dateRes = await client.rpc('get_active_stock_date');
        let resolvedDate: string | null = dateRes.error ? null : dateRes.data ? String(dateRes.data) : null;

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
        setActiveStockDate(resolvedDate);

        const combosRes = await client.rpc('get_stock_combinations', {
          p_include_all_dates: includeAllDates,
        });

        let finalCombos: StockCombination[] = [];

        if (!combosRes.error) {
          finalCombos = ((combosRes.data as StockCombination[]) ?? []).map((row) => ({
            ...row,
            stock_qty: Number(row.stock_qty ?? 0),
            queued_qty: Number(row.queued_qty ?? 0),
            max_qty: Number(row.max_qty ?? 0),
          }));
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

        const nowIso = new Date().toISOString();
        setCombinations(finalCombos);
        setCacheUpdatedAt(nowIso);
        setCacheSource('database');

        await writeStockCache({
          activeStockDate: resolvedDate,
          includeAllDates,
          updatedAt: nowIso,
          combinations: finalCombos,
        });
      } catch (err) {
        setMetaError(`[Load stock filter index] ${extractSupabaseError(err, 'Unable to load stock combination index.')}`);
      }
    },
    [currentUser]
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
      setActiveStockDate(uploadDate);
      setCombinations(builtList);
      setCacheUpdatedAt(nowIso);
      setCacheSource('upload');
      await writeStockCache({
        activeStockDate: uploadDate,
        includeAllDates: false,
        updatedAt: nowIso,
        combinations: builtList,
      });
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

        if (changed) {
          void writeStockCache({
            activeStockDate,
            includeAllDates: includeAllCached,
            updatedAt: new Date().toISOString(),
            combinations: next,
          });
        }
        return changed ? next : prev;
      });
    },
    [activeStockDate, includeAllCached]
  );

  const handleClearBrowserCache = useCallback(async () => {
    await clearStockCache();
    setCombinations([]);
    setCacheUpdatedAt(null);
    setCacheSource('none');
  }, []);

  useEffect(() => {
    if (!currentUser) return;
    void refreshStockMeta(false, false);
  }, [currentUser, refreshStockMeta]);

  function handleLoginSuccess(user: AppUser) {
    setCurrentUser(user);
    const firstAllowed = NAV_ITEMS.find(
      (item) => !item.adminOnly && (user.permissions ?? []).includes(item.key as ModuleKey)
    );
    setActiveTab(firstAllowed?.key ?? (user.user_type === 'Admin' ? 'db_status' : 'summary'));
  }

  function handleCurrentUserUpdated(updated: AppUser) {
    setCurrentUser(updated);
    if (activeTab === 'db_status' && updated.user_type === 'Admin') return;
    const perms = new Set(updated.permissions ?? []);
    if (activeTab === 'db_status' || !perms.has(activeTab)) {
      const firstAllowed = NAV_ITEMS.find(
        (item) => !item.adminOnly && perms.has(item.key as ModuleKey)
      );
      setActiveTab(firstAllowed?.key ?? (updated.user_type === 'Admin' ? 'db_status' : 'summary'));
    }
  }

  function handleLogout() {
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

              {activeTab === 'summary' ? (
                <StockSummaryView
                  currentUser={currentUser}
                  combinations={combinations}
                  activeStockDate={activeStockDate}
                  onRefreshStockMeta={refreshStockMeta}
                  onStockUploadedLocally={handleStockUploadedLocally}
                />
              ) : activeTab === 'requisition' ? (
                <RequisitionView
                  currentUser={currentUser}
                  combinations={combinations}
                  activeStockDate={activeStockDate}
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
              ) : activeTab === 'db_status' && isAdmin ? (
                <DatabaseStatusView
                  cachedCount={combinations.length}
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
