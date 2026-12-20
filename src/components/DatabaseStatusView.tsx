import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, Database, Trash2, Download, Check, Copy, AlertCircle, CheckCircle2 } from 'lucide-react';
import schemaSql from '../../supabase_schema.sql?raw';
import { formatDateTimeDhaka } from '../lib/date';
import { extractSupabaseError, requireSupabase, supabaseConfigStatus } from '../lib/supabase';

interface CheckResult {
  name: string;
  kind: 'Table' | 'RPC';
  ok: boolean;
  latencyMs: number;
  detail: string;
}

interface DatabaseStatusViewProps {
  cachedCount: number;
  cachedLabel?: string;
  loadedLotsCount?: number;
  activeStockDate: string | null;
  cacheUpdatedAt: string | null;
  cacheSource: 'indexeddb' | 'upload' | 'database' | 'none';
  onRefreshCache: () => Promise<void>;
  onClearCache: () => Promise<void>;
}

const TABLES_TO_CHECK = ['app_users', 'stock_summary', 'requisitions', 'returns', 'audit_log'] as const;

export function DatabaseStatusView({
  cachedCount,
  cachedLabel = 'items',
  loadedLotsCount,
  activeStockDate,
  cacheUpdatedAt,
  cacheSource,
  onRefreshCache,
  onClearCache,
}: DatabaseStatusViewProps) {
  const [checking, setChecking] = useState(false);
  const [results, setResults] = useState<CheckResult[]>([]);
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);
  const [refreshingCache, setRefreshingCache] = useState(false);
  const [clearingCache, setClearingCache] = useState(false);
  const [actionMsg, setActionMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [copiedSql, setCopiedSql] = useState(false);

  const runConnectionChecks = useCallback(async () => {
    setChecking(true);
    setActionMsg(null);
    const out: CheckResult[] = [];

    try {
      const client = requireSupabase();

      // Check RPC get_active_stock_date
      const t0 = performance.now();
      const dateRes = await client.rpc('get_active_stock_date');
      const dMs = Math.round(performance.now() - t0);
      out.push({
        name: 'get_active_stock_date()',
        kind: 'RPC',
        ok: !dateRes.error,
        latencyMs: dMs,
        detail: dateRes.error
          ? extractSupabaseError(dateRes.error)
          : `Active date: ${String(dateRes.data ?? 'none')}`,
      });

      // Check each of the 5 tables with lightweight 1-row LIMIT probe (minimal egress)
      await Promise.all(
        TABLES_TO_CHECK.map(async (table) => {
          const ts = performance.now();
          const col = table === 'app_users' ? 'id' : 'id';
          const res = await client.from(table).select(col).limit(1);
          const ms = Math.round(performance.now() - ts);
          out.push({
            name: table,
            kind: 'Table',
            ok: !res.error,
            latencyMs: ms,
            detail: res.error
              ? extractSupabaseError(res.error)
              : res.data && res.data.length > 0
              ? 'Reachable (rows present)'
              : 'Reachable (empty table)',
          });
        })
      );

      out.sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
      setResults(out);
      setLastCheckedAt(new Date().toISOString());
    } catch (err) {
      setActionMsg({ type: 'err', text: extractSupabaseError(err, 'Connection test failed.') });
    } finally {
      setChecking(false);
    }
  }, []);

  useEffect(() => {
    void runConnectionChecks();
  }, [runConnectionChecks]);

  async function handleRefreshCache() {
    setRefreshingCache(true);
    setActionMsg(null);
    try {
      await onRefreshCache();
      setActionMsg({ type: 'ok', text: 'Browser dropdown cache refreshed from Supabase.' });
    } catch (err) {
      setActionMsg({ type: 'err', text: extractSupabaseError(err, 'Failed to refresh browser cache.') });
    } finally {
      setRefreshingCache(false);
    }
  }

  async function handleClearCache() {
    setClearingCache(true);
    setActionMsg(null);
    try {
      await onClearCache();
      setActionMsg({ type: 'ok', text: 'Browser cache cleared. Click "Sync Dropdown Cache" to reload from Supabase.' });
    } catch (err) {
      setActionMsg({ type: 'err', text: extractSupabaseError(err, 'Failed to clear browser cache.') });
    } finally {
      setClearingCache(false);
    }
  }

  async function handleCopySql() {
    try {
      await navigator.clipboard.writeText(schemaSql);
      setCopiedSql(true);
      setTimeout(() => setCopiedSql(false), 2000);
    } catch {
      setActionMsg({ type: 'err', text: 'Could not copy SQL. Use Download SQL instead.' });
    }
  }

  function handleDownloadSql() {
    const blob = new Blob([schemaSql], { type: 'text/sql;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'supabase_schema.sql';
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  }

  const allOk = results.length > 0 && results.every((r) => r.ok);
  const okCount = results.filter((r) => r.ok).length;
  const avgLatency =
    results.length > 0
      ? Math.round(results.reduce((sum, r) => sum + r.latencyMs, 0) / results.length)
      : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0F172A]">
            Database Connection Status
          </h1>
          <p className="mt-0.5 text-xs text-[#64748B]">
            Verify Supabase reachability, table/RPC access, and manage the local browser dropdown cache.
          </p>
        </div>

        <button
          type="button"
          disabled={checking}
          onClick={() => void runConnectionChecks()}
          className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-[#162C49] disabled:opacity-50 whitespace-nowrap shrink-0 active:scale-[0.98]"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} />
          {checking ? 'Testing...' : 'Test Connection'}
        </button>
      </div>

      {actionMsg && (
        <div
          className={`flex items-start gap-2 rounded-md border px-3.5 py-2.5 text-xs ${
            actionMsg.type === 'ok'
              ? 'border-[#BBF7D0] bg-[#F0FDF4] text-[#166534]'
              : 'border-[#FECACA] bg-[#FEF2F2] text-[#991B1B]'
          }`}
        >
          {actionMsg.type === 'ok' ? (
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
          ) : (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          )}
          <span>{actionMsg.text}</span>
        </div>
      )}

      {/* Summary Grid */}
      <section className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <div className="rounded-lg border border-[#E2E8F0] bg-white p-4">
          <div className="text-[11px] font-medium text-[#64748B]">Supabase Connection</div>
          <div
            className={`mt-1 text-base font-semibold ${
              results.length === 0
                ? 'text-[#475569]'
                : allOk
                ? 'text-[#15803D]'
                : 'text-[#B91C1C]'
            }`}
          >
            {results.length === 0 ? 'Checking...' : allOk ? 'Connected' : 'Issue Detected'}
          </div>
          <div className="mt-0.5 font-mono text-[11px] text-[#64748B] truncate">
            {supabaseConfigStatus.normalizedUrl || 'Not configured'}
          </div>
        </div>

        <div className="rounded-lg border border-[#E2E8F0] bg-white p-4">
          <div className="text-[11px] font-medium text-[#64748B]">Checks Passing</div>
          <div className="mt-1 font-mono text-base font-semibold text-[#0F172A] tabular-nums">
            {okCount} / {results.length}
          </div>
          <div className="mt-0.5 text-[11px] text-[#64748B]">
            Avg latency: <span className="font-mono tabular-nums">{avgLatency} ms</span>
          </div>
        </div>

        <div className="rounded-lg border border-[#E2E8F0] bg-white p-4">
          <div className="text-[11px] font-medium text-[#64748B]">Browser Dropdown Cache</div>
          <div className="mt-1 font-mono text-base font-semibold text-[#0F172A] tabular-nums">
            {cachedCount.toLocaleString()} {cachedLabel}
          </div>
          <div className="mt-0.5 text-[11px] text-[#64748B]">
            Source:{' '}
            <span className="font-medium text-[#334155]">
              {cacheSource === 'indexeddb'
                ? 'Browser IndexedDB'
                : cacheSource === 'upload'
                ? 'Recent Upload'
                : cacheSource === 'database'
                ? 'Synced from DB'
                : 'Empty'}
            </span>
            {loadedLotsCount !== undefined && loadedLotsCount > 0 && (
              <span> · {loadedLotsCount.toLocaleString()} lots loaded</span>
            )}
          </div>
        </div>

        <div className="rounded-lg border border-[#E2E8F0] bg-white p-4">
          <div className="text-[11px] font-medium text-[#64748B]">Active Stock Date</div>
          <div className="mt-1 font-mono text-base font-semibold text-[#0F172A] tabular-nums">
            {activeStockDate ?? 'None'}
          </div>
          <div className="mt-0.5 text-[11px] text-[#64748B]">
            Cache synced: {cacheUpdatedAt ? formatDateTimeDhaka(cacheUpdatedAt) : '—'}
          </div>
        </div>
      </section>

      {/* Browser Cache Controls */}
      <section className="rounded-lg border border-[#E2E8F0] bg-white p-5">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-start gap-2.5">
            <Database className="mt-0.5 h-4 w-4 text-[#1E3A5F] shrink-0" />
            <div>
              <h2 className="text-sm font-semibold text-[#0F172A]">Local Browser Cache (Low Egress Mode)</h2>
              <p className="mt-0.5 text-xs text-[#64748B]">
                All Order, Yarn Count, Lot, and Spinner dropdowns read directly from browser memory/IndexedDB instead of querying Supabase on every click. Re-sync only when another device uploads new stock.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={refreshingCache}
              onClick={() => void handleRefreshCache()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#162C49] disabled:opacity-50 whitespace-nowrap shrink-0 active:scale-[0.98]"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${refreshingCache ? 'animate-spin' : ''}`} />
              {refreshingCache ? 'Syncing...' : 'Sync Dropdown Cache'}
            </button>
            <button
              type="button"
              disabled={clearingCache}
              onClick={() => void handleClearCache()}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Trash2 className="h-3.5 w-3.5" />
              Clear Cache
            </button>
          </div>
        </div>
      </section>

      {/* Diagnostic Probes Table */}
      <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#E2E8F0] px-5 py-3">
          <h3 className="text-xs font-semibold text-[#334155]">Live Database Probes</h3>
          <span className="text-[11px] text-[#64748B]">
            Last checked: {lastCheckedAt ? formatDateTimeDhaka(lastCheckedAt) : 'Checking...'}
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569]">
                <th className="px-4 py-2.5 whitespace-nowrap">Resource</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Type</th>
                <th className="px-4 py-2.5 whitespace-nowrap">Status</th>
                <th className="px-4 py-2.5 text-right whitespace-nowrap">Latency</th>
                <th className="px-4 py-2.5">Details</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#F1F5F9]">
              {results.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-[#64748B]">
                    Running live Supabase checks...
                  </td>
                </tr>
              ) : (
                results.map((r) => (
                  <tr key={r.name} className="hover:bg-[#F8FAFC]">
                    <td className="px-4 py-2.5 font-mono font-medium text-[#0F172A] whitespace-nowrap">
                      {r.name}
                    </td>
                    <td className="px-4 py-2.5 text-[#475569] whitespace-nowrap">{r.kind}</td>
                    <td className="px-4 py-2.5 whitespace-nowrap">
                      <span className={`font-semibold ${r.ok ? 'text-[#15803D]' : 'text-[#B91C1C]'}`}>
                        {r.ok ? 'OK' : 'Error'}
                      </span>
                    </td>
                    <td className="px-4 py-2.5 text-right font-mono text-[#334155] tabular-nums whitespace-nowrap">
                      {r.latencyMs} ms
                    </td>
                    <td className="px-4 py-2.5 text-[#475569]">{r.detail}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Schema Actions */}
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#E2E8F0] bg-white px-5 py-4">
        <div className="text-xs text-[#475569]">
          Need to update indexes, RLS policies, or atomic RPC functions in Supabase SQL Editor?
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void handleCopySql()}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
          >
            {copiedSql ? <Check className="h-3.5 w-3.5 text-[#15803D]" /> : <Copy className="h-3.5 w-3.5" />}
            {copiedSql ? 'Copied SQL' : 'Copy Schema SQL'}
          </button>
          <button
            type="button"
            onClick={handleDownloadSql}
            className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" />
            Download SQL
          </button>
        </div>
      </section>
    </div>
  );
}
