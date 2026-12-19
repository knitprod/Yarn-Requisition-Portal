import { createClient, type SupabaseClient } from '@supabase/supabase-js';

function stripQuotesAndWhitespace(value: string | undefined): string {
  if (!value) return '';
  return value.trim().replace(/^['"]+|['"]+$/g, '').trim();
}

export interface SupabaseConfigStatus {
  configured: boolean;
  normalizedUrl: string;
  configError: string | null;
}

function parseSupabaseUrl(raw: string): { url: string; error: string | null } {
  const cleaned = stripQuotesAndWhitespace(raw);
  if (!cleaned || cleaned.includes('YOUR_PROJECT_REF')) {
    return { url: '', error: null };
  }

  // Handle users who accidentally paste the Supabase Dashboard URL
  const dashboardMatch = cleaned.match(/supabase\.com\/dashboard\/project\/([a-z0-9-]+)/i);
  if (dashboardMatch && dashboardMatch[1]) {
    return {
      url: '',
      error: `VITE_SUPABASE_URL looks like a Supabase Dashboard URL. Use the Project API URL instead: https://${dashboardMatch[1]}.supabase.co`,
    };
  }

  const withProtocol = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`;

  try {
    const parsed = new URL(withProtocol);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return {
        url: '',
        error: 'VITE_SUPABASE_URL must start with https:// (for example: https://YOUR_PROJECT_REF.supabase.co).',
      };
    }
    // Always use origin only so accidental paths like /rest/v1, /auth/v1, or trailing slashes never cause doubled request paths
    return { url: parsed.origin, error: null };
  } catch {
    return {
      url: '',
      error: 'VITE_SUPABASE_URL is not a valid URL. Expected format: https://YOUR_PROJECT_REF.supabase.co',
    };
  }
}

const rawSupabaseUrl = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const rawSupabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined;

const parsedUrl = parseSupabaseUrl(rawSupabaseUrl ?? '');
const normalizedAnonKey = stripQuotesAndWhitespace(rawSupabaseAnonKey);
const hasAnonKey =
  normalizedAnonKey.length > 0 && !normalizedAnonKey.includes('YOUR_SUPABASE_ANON_KEY');

export const supabaseConfigStatus: SupabaseConfigStatus = {
  configured: Boolean(parsedUrl.url && hasAnonKey),
  normalizedUrl: parsedUrl.url,
  configError: parsedUrl.error,
};

export const isSupabaseConfigured = supabaseConfigStatus.configured;

export const supabase: SupabaseClient | null = isSupabaseConfigured
  ? createClient(parsedUrl.url, normalizedAnonKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    })
  : null;

export function requireSupabase(): SupabaseClient {
  if (!supabase) {
    throw new Error(
      supabaseConfigStatus.configError ||
        'Supabase is not configured. Set VITE_SUPABASE_URL (https://<project-ref>.supabase.co) and VITE_SUPABASE_ANON_KEY in your environment variables.'
    );
  }
  return supabase;
}

export function extractSupabaseError(err: unknown, fallback = 'An unexpected database error occurred.'): string {
  if (!err) return fallback;

  let msg = '';
  let details = '';

  if (typeof err === 'string') {
    msg = err;
  } else if (err instanceof Error) {
    msg = err.message || fallback;
  } else if (typeof err === 'object') {
    const obj = err as { message?: unknown; details?: unknown; hint?: unknown };
    msg = typeof obj.message === 'string' ? obj.message : '';
    details = typeof obj.details === 'string' ? obj.details : '';
  }

  let formatted = msg && details && !msg.includes(details) ? `${msg} (${details})` : msg || fallback;

  if (/invalid path specified in request url/i.test(formatted)) {
    formatted += ` Check VITE_SUPABASE_URL (currently targeting ${parsedUrl.url || 'unknown'}). It must be only your base project URL (e.g. https://<project-ref>.supabase.co) with no /rest/v1 path, and make sure supabase_schema.sql has been executed.`;
  } else if (/violates row-level security policy/i.test(formatted)) {
    formatted +=
      ' Run the RLS policy section at the bottom of the updated supabase_schema.sql in your Supabase SQL Editor to allow portal reads and uploads.';
  } else if (/statement timeout/i.test(formatted)) {
    formatted +=
      ' The database hit its query time limit (often 3s default for anon role on Supabase). Re-run the updated supabase_schema.sql RPC/index definitions to raise function timeouts to 30s.';
  }

  return formatted;
}
