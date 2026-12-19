import { useState } from 'react';
import { Copy, Check, Download, Lock, AlertCircle, Database } from 'lucide-react';
import schemaSql from '../../supabase_schema.sql?raw';
import { normalizeUserId, sha256Hex } from '../lib/crypto';
import { extractSupabaseError, isSupabaseConfigured, requireSupabase, supabaseConfigStatus } from '../lib/supabase';
import type { AppUser, ModuleKey } from '../types';

interface LoginViewProps {
  onLoginSuccess: (user: AppUser) => void;
}

export function LoginView({ onLoginSuccess }: LoginViewProps) {
  const [userId, setUserId] = useState('');
  const [password, setPassword] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedSchema, setCopiedSchema] = useState(false);

  async function handleCopySchema() {
    try {
      await navigator.clipboard.writeText(schemaSql);
      setCopiedSchema(true);
      setTimeout(() => setCopiedSchema(false), 2000);
    } catch {
      setError('Could not copy schema to clipboard. Use the Download SQL button instead.');
    }
  }

  function handleDownloadSchema() {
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

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    const normalizedId = normalizeUserId(userId);
    if (!normalizedId || !password) {
      setError('Please enter both User ID and Password.');
      return;
    }

    setSubmitting(true);
    try {
      const client = requireSupabase();
      const passwordHash = await sha256Hex(password);

      const { data, error: rpcError } = await client.rpc('login_user', {
        p_user_id: normalizedId,
        p_password_hash: passwordHash,
      });

      if (rpcError) {
        throw rpcError;
      }

      const payload = data as { ok?: boolean; error?: string; user?: Partial<AppUser> } | null;
      if (!payload?.ok || !payload.user) {
        setError(payload?.error || 'Invalid User ID or password.');
        return;
      }

      const u = payload.user;
      const appUser: AppUser = {
        id: String(u.id ?? ''),
        user_id: String(u.user_id ?? normalizedId),
        user_name: String(u.user_name ?? normalizedId),
        designation: String(u.designation ?? ''),
        assigned_unit: String(u.assigned_unit ?? ''),
        user_type: (u.user_type as AppUser['user_type']) ?? 'Requester',
        phone_number: String(u.phone_number ?? ''),
        status: (u.status as AppUser['status']) ?? 'Active',
        permissions: Array.isArray(u.permissions) ? (u.permissions as ModuleKey[]) : ['summary', 'requisition'],
        created_at: String(u.created_at ?? ''),
      };

      onLoginSuccess(appUser);
    } catch (err) {
      setError(extractSupabaseError(err, 'Unable to sign in. Verify Supabase schema and connection.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="min-h-screen bg-[#F7F8FA] flex flex-col">
      <header className="flex items-center justify-between border-b border-[#E2E8F0] bg-white px-6 py-4">
        <span className="text-base font-bold tracking-tight text-[#0F172A] whitespace-nowrap shrink-0">
          Yarn Requisition Portal
        </span>
        <span className="text-xs text-[#64748B] whitespace-nowrap shrink-0">
          Asia/Dhaka Operations Ledger
        </span>
      </header>

      <main className="flex flex-1 items-center justify-center p-6">
        {!isSupabaseConfigured ? (
          <div className="w-full max-w-2xl rounded-lg border border-[#CBD5E1] bg-white p-8">
            <div className="flex items-center gap-2.5 text-[#1E3A5F]">
              <Database className="h-5 w-5" />
              <h1 className="text-xl font-semibold text-[#0F172A]">Connect Supabase PostgreSQL</h1>
            </div>
            <p className="mt-2 text-sm text-[#475569]">
              This portal connects directly to your Supabase database using environment variables. Complete these three steps to activate live login and atomic stock transactions.
            </p>

            <ol className="mt-6 space-y-4 border-t border-[#E2E8F0] pt-5 text-sm text-[#334155]">
              <li className="flex gap-3">
                <span className="font-mono text-xs font-semibold text-[#1E3A5F]">01</span>
                <div>
                  <div className="font-medium text-[#0F172A]">Run the database schema in Supabase SQL Editor</div>
                  <p className="mt-0.5 text-xs text-[#64748B]">
                    Creates all 5 tables, composite stock indexes, the default Admin account (<span className="font-mono">admin</span> / <span className="font-mono">admin123</span>), and row-locked RPC functions.
                  </p>
                  <div className="mt-2.5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={handleDownloadSchema}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#162C49] transition-colors whitespace-nowrap shrink-0"
                    >
                      <Download className="h-3.5 w-3.5" />
                      Download supabase_schema.sql
                    </button>
                    <button
                      type="button"
                      onClick={handleCopySchema}
                      className="inline-flex items-center gap-1.5 rounded-md border border-[#CBD5E1] bg-white px-3 py-1.5 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9] transition-colors whitespace-nowrap shrink-0"
                    >
                      {copiedSchema ? <Check className="h-3.5 w-3.5 text-[#15803D]" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedSchema ? 'Copied SQL' : 'Copy SQL'}
                    </button>
                  </div>
                </div>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-semibold text-[#1E3A5F]">02</span>
                <div>
                  <div className="font-medium text-[#0F172A]">Configure environment variables</div>
                  <p className="mt-0.5 text-xs text-[#64748B]">
                    Set <span className="font-mono text-[#0F172A]">VITE_SUPABASE_URL</span> (base project URL only, e.g.{' '}
                    <span className="font-mono text-[#0F172A]">https://&lt;project-ref&gt;.supabase.co</span>, without{' '}
                    <span className="font-mono">/rest/v1</span>) and{' '}
                    <span className="font-mono text-[#0F172A]">VITE_SUPABASE_ANON_KEY</span>, then reload.
                  </p>
                </div>
              </li>
              <li className="flex gap-3">
                <span className="font-mono text-xs font-semibold text-[#1E3A5F]">03</span>
                <div>
                  <div className="font-medium text-[#0F172A]">Sign in with your User ID</div>
                  <p className="mt-0.5 text-xs text-[#64748B]">
                    Use <span className="font-mono text-[#0F172A]">admin</span> / <span className="font-mono text-[#0F172A]">admin123</span> for initial setup, then change the password and create unit accounts in Admin Panel.
                  </p>
                </div>
              </li>
            </ol>

            {(supabaseConfigStatus.configError || error) && (
              <div className="mt-5 flex items-start gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#991B1B]">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{supabaseConfigStatus.configError || error}</span>
              </div>
            )}
          </div>
        ) : (
          <div className="w-full max-w-md rounded-lg border border-[#CBD5E1] bg-white p-8">
            <div className="flex items-center gap-2 text-[#1E3A5F]">
              <Lock className="h-4 w-4" />
              <span className="text-xs font-semibold">Operator Sign In</span>
            </div>
            <h1 className="mt-2 text-2xl font-semibold tracking-tight text-[#0F172A]">
              Yarn Requisition Portal
            </h1>
            <p className="mt-1 text-sm text-[#64748B]">
              Enter your assigned User ID and password. No email required.
            </p>

            <form onSubmit={handleSubmit} className="mt-6 space-y-4">
              <div>
                <label htmlFor="login-user-id" className="block text-xs font-medium text-[#334155]">
                  User ID
                </label>
                <input
                  id="login-user-id"
                  type="text"
                  autoComplete="username"
                  autoFocus
                  value={userId}
                  onChange={(e) => setUserId(e.target.value)}
                  onBlur={() => setUserId((v) => normalizeUserId(v))}
                  placeholder="e.g. admin"
                  className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 font-mono text-sm text-[#0F172A] placeholder:font-sans placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                />
                <p className="mt-1 text-[11px] text-[#64748B]">
                  Automatically lowercased with spaces stripped on sign-in.
                </p>
              </div>

              <div>
                <label htmlFor="login-password" className="block text-xs font-medium text-[#334155]">
                  Password
                </label>
                <input
                  id="login-password"
                  type="password"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="Enter password"
                  className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                />
              </div>

              {error && (
                <div
                  role="alert"
                  className="flex items-start gap-2 rounded-md border border-[#FECACA] bg-[#FEF2F2] px-3 py-2.5 text-xs text-[#991B1B]"
                >
                  <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="w-full rounded-md bg-[#1E3A5F] px-4 py-2.5 text-sm font-medium text-white transition-colors hover:bg-[#162C49] disabled:opacity-60"
              >
                {submitting ? 'Signing In...' : 'Sign In'}
              </button>
            </form>

            <div className="mt-6 flex items-center justify-between border-t border-[#E2E8F0] pt-4 text-xs text-[#64748B]">
              <span>Default admin: <span className="font-mono text-[#334155]">admin</span></span>
              <button
                type="button"
                onClick={handleDownloadSchema}
                className="font-medium text-[#1E3A5F] hover:underline whitespace-nowrap shrink-0"
              >
                Download SQL Schema
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
