import { useRef, useState } from 'react';
import { Lock, AlertCircle, Database } from 'lucide-react';
import { normalizeUserId, userIdToAuthEmail } from '../lib/crypto';
import { extractSupabaseError, isSupabaseConfigured, requireSupabase, supabaseConfigStatus } from '../lib/supabase';
import type { AppUser, ModuleKey } from '../types';

interface LoginViewProps {
  onLoginSuccess: (user: AppUser) => void;
}

export function LoginView({ onLoginSuccess }: LoginViewProps) {
  const userIdRef = useRef<HTMLInputElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);

    const rawUserId = userIdRef.current?.value ?? '';
    const rawPassword = passwordRef.current?.value ?? '';
    const normalizedId = normalizeUserId(rawUserId);

    if (userIdRef.current) {
      userIdRef.current.value = normalizedId;
    }

    if (!normalizedId || !rawPassword) {
      setError('Please enter both User ID and Password.');
      return;
    }

    setSubmitting(true);
    try {
      const client = requireSupabase();
      const email = userIdToAuthEmail(normalizedId);

      const { error: authError } = await client.auth.signInWithPassword({
        email,
        password: rawPassword,
      });

      if (passwordRef.current) {
        passwordRef.current.value = '';
      }

      if (authError) {
        setError('Invalid User ID or password.');
        return;
      }

      const { data: profileData, error: profileError } = await client.rpc('get_my_profile');
      if (profileError) {
        await client.auth.signOut();
        throw profileError;
      }

      const u = profileData as Partial<AppUser> | null;
      if (!u || !u.id) {
        await client.auth.signOut();
        setError('Account is not linked to an active portal profile. Contact an administrator.');
        return;
      }

      if (u.status !== 'Active') {
        await client.auth.signOut();
        setError('This account is inactive. Contact an administrator.');
        return;
      }

      const appUser: AppUser = {
        id: String(u.id),
        user_id: String(u.user_id ?? normalizedId),
        user_name: String(u.user_name ?? normalizedId),
        designation: String(u.designation ?? ''),
        assigned_unit: String(u.assigned_unit ?? ''),
        user_type: (u.user_type as AppUser['user_type']) ?? 'Requester',
        phone_number: String(u.phone_number ?? ''),
        status: 'Active',
        permissions: Array.isArray(u.permissions) ? (u.permissions as ModuleKey[]) : ['summary', 'requisition'],
        created_at: String(u.created_at ?? ''),
      };

      void client.from('audit_log').insert({
        action: 'User Login',
        actor: appUser.user_name,
        reference: appUser.user_id,
        details: 'Signed in via Supabase Auth',
      });

      onLoginSuccess(appUser);
    } catch (err) {
      if (passwordRef.current) {
        passwordRef.current.value = '';
      }
      setError(extractSupabaseError(err, 'Unable to sign in. Verify Supabase Auth migration and connection.'));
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
                    Run <span className="font-mono text-[#0F172A]">supabase_schema.sql</span> from your repository to create all 5 tables, composite stock indexes, and row-locked RPC functions.
                  </p>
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
                  <div className="font-medium text-[#0F172A]">Create and sign in with your administrator account</div>
                  <p className="mt-0.5 text-xs text-[#64748B]">
                    Insert your initial Super Admin account directly in Supabase SQL Editor, then sign in and create unit accounts in the Admin Panel.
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
                  ref={userIdRef}
                  id="login-user-id"
                  type="text"
                  autoComplete="username"
                  autoFocus
                  onBlur={(e) => {
                    e.currentTarget.value = normalizeUserId(e.currentTarget.value);
                  }}
                  placeholder="Enter your User ID"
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
                  ref={passwordRef}
                  id="login-password"
                  type="password"
                  autoComplete="current-password"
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
          </div>
        )}
      </main>
    </div>
  );
}
