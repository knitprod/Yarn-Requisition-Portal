import { useCallback, useEffect, useState } from 'react';
import { RefreshCw, UserPlus, AlertCircle, CheckCircle2, Pencil, Trash2 } from 'lucide-react';
import { StatusText } from './StatusText';
import { normalizeUserId, sha256Hex } from '../lib/crypto';
import { formatDateTimeDhaka } from '../lib/date';
import { extractSupabaseError, requireSupabase } from '../lib/supabase';
import {
  ALL_MODULES,
  isSuperAdminUser,
  type AppUser,
  type AuditLogRow,
  type ModuleKey,
  type UserStatus,
  type UserType,
} from '../types';

interface AdminPanelViewProps {
  currentUser: AppUser;
  onCurrentUserUpdated: (updated: AppUser) => void;
}

type AdminTab = 'users' | 'audit';

interface UserFormState {
  id: string | null;
  user_id: string;
  user_name: string;
  designation: string;
  assigned_unit: string;
  user_type: UserType;
  phone_number: string;
  status: UserStatus;
  permissions: ModuleKey[];
  password: string;
}

const EMPTY_FORM: UserFormState = {
  id: null,
  user_id: '',
  user_name: '',
  designation: '',
  assigned_unit: '',
  user_type: 'Requester',
  phone_number: '',
  status: 'Active',
  permissions: ['summary', 'requisition'],
  password: '',
};

const ALL_USER_TYPES: UserType[] = ['Super Admin', 'Admin', 'Requester', 'Approver', 'Store'];
const SYSTEM_ADMIN_ASSIGNABLE_TYPES: UserType[] = ['Admin', 'Requester', 'Approver', 'Store'];

function formatUserTypeLabel(t: UserType): string {
  if (t === 'Admin') return 'System Admin';
  return t;
}

export function AdminPanelView({ currentUser, onCurrentUserUpdated }: AdminPanelViewProps) {
  const [tab, setTab] = useState<AdminTab>('users');
  const [users, setUsers] = useState<AppUser[]>([]);
  const [auditRows, setAuditRows] = useState<AuditLogRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<UserFormState>(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const isEditing = form.id !== null;
  const isSuperAdmin = isSuperAdminUser(currentUser);
  const assignableUserTypes = isSuperAdmin ? ALL_USER_TYPES : SYSTEM_ADMIN_ASSIGNABLE_TYPES;

  const fetchUsers = useCallback(async () => {
    setLoading(true);
    try {
      const client = requireSupabase();
      // Never fetch password_hash to the browser
      const { data, error } = await client
        .from('app_users')
        .select('id, user_id, user_name, designation, assigned_unit, user_type, phone_number, status, permissions, created_at')
        .order('created_at', { ascending: true });
      if (error) throw error;
      setUsers((data as AppUser[]) ?? []);
    } catch (err) {
      setMessage({ type: 'err', text: extractSupabaseError(err, 'Failed to load user accounts.') });
    } finally {
      setLoading(false);
    }
  }, []);

  const fetchAudit = useCallback(async () => {
    setLoading(true);
    try {
      const client = requireSupabase();
      const { data, error } = await client
        .from('audit_log')
        .select('id, timestamp, action, actor, reference, details')
        .order('id', { ascending: false })
        .limit(150);
      if (error) throw error;
      setAuditRows((data as AuditLogRow[]) ?? []);
    } catch (err) {
      setMessage({ type: 'err', text: extractSupabaseError(err, 'Failed to load audit log.') });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (tab === 'users') void fetchUsers();
    else void fetchAudit();
  }, [tab, fetchUsers, fetchAudit]);

  function startEdit(u: AppUser) {
    if (u.user_type === 'Super Admin' && !isSuperAdmin) {
      setMessage({ type: 'err', text: 'Only a Super Admin can modify another Super Admin account.' });
      return;
    }
    setForm({
      id: u.id,
      user_id: u.user_id,
      user_name: u.user_name,
      designation: u.designation ?? '',
      assigned_unit: u.assigned_unit ?? '',
      user_type: u.user_type,
      phone_number: u.phone_number ?? '',
      status: u.status,
      permissions: Array.isArray(u.permissions) ? [...u.permissions] : ['summary', 'requisition'],
      password: '',
    });
    setConfirmDeleteId(null);
    setMessage(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function handleDeleteUser(u: AppUser) {
    if (!isSuperAdmin) return;
    const activeSuperAdmins = users.filter((item) => item.user_type === 'Super Admin' && item.status === 'Active');
    if (u.id === currentUser.id) {
      setMessage({ type: 'err', text: 'Your own active account cannot be deleted.' });
      return;
    }
    if (u.user_type === 'Super Admin' && u.status === 'Active' && activeSuperAdmins.length <= 1) {
      setMessage({ type: 'err', text: 'The last remaining active Super Admin account cannot be deleted.' });
      return;
    }
    setDeletingId(u.id);
    setMessage(null);
    try {
      const client = requireSupabase();
      const { error } = await client.from('app_users').delete().eq('id', u.id);
      if (error) throw error;

      await client.from('audit_log').insert({
        action: 'User Deleted (Super Admin)',
        actor: currentUser.user_name,
        reference: u.user_id,
        details: `Deleted ${u.user_name} (${u.user_type}, ${u.assigned_unit || 'No unit'})`,
      });

      if (form.id === u.id) {
        setForm(EMPTY_FORM);
      }
      setConfirmDeleteId(null);
      setMessage({ type: 'ok', text: `Deleted user account "${u.user_id}".` });
      await fetchUsers();
    } catch (err) {
      setMessage({ type: 'err', text: extractSupabaseError(err, 'Failed to delete user account.') });
    } finally {
      setDeletingId(null);
    }
  }

  function resetForm() {
    setForm(EMPTY_FORM);
    setMessage(null);
  }

  function togglePermission(key: ModuleKey) {
    setForm((prev) => {
      const exists = prev.permissions.includes(key);
      return {
        ...prev,
        permissions: exists
          ? prev.permissions.filter((k) => k !== key)
          : [...prev.permissions, key],
      };
    });
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMessage(null);

    const cleanId = normalizeUserId(form.user_id);
    if (!cleanId) {
      setMessage({ type: 'err', text: 'User ID is required (lowercase, no spaces).' });
      return;
    }
    if (!form.user_name.trim()) {
      setMessage({ type: 'err', text: 'User Name is required.' });
      return;
    }
    if (!isEditing && form.password.length < 4) {
      setMessage({ type: 'err', text: 'Password is required for new users (minimum 4 characters).' });
      return;
    }
    if (isEditing && form.password.length > 0 && form.password.length < 4) {
      setMessage({ type: 'err', text: 'New password must be at least 4 characters (or leave blank to keep existing).' });
      return;
    }
    if (form.permissions.length === 0) {
      setMessage({ type: 'err', text: 'Grant at least one module permission.' });
      return;
    }
    if (form.user_type === 'Super Admin' && !isSuperAdmin) {
      setMessage({ type: 'err', text: 'Only a Super Admin can assign the Super Admin role.' });
      return;
    }

    setSaving(true);
    try {
      const client = requireSupabase();
      const basePayload = {
        user_id: cleanId,
        user_name: form.user_name.trim(),
        designation: form.designation.trim(),
        assigned_unit: form.assigned_unit.trim(),
        user_type: form.user_type,
        phone_number: form.phone_number.trim(),
        status: form.status,
        permissions: form.permissions,
      };

      if (isEditing && form.id) {
        // Leaving password blank preserves existing hash
        const updatePayload: Record<string, unknown> = { ...basePayload };
        if (form.password.length > 0) {
          updatePayload.password_hash = await sha256Hex(form.password);
        }

        const { data, error } = await client
          .from('app_users')
          .update(updatePayload)
          .eq('id', form.id)
          .select('id, user_id, user_name, designation, assigned_unit, user_type, phone_number, status, permissions, created_at')
          .single();

        if (error) throw error;

        const updatedUser = data as AppUser;
        await client.from('audit_log').insert({
          action: 'User Updated',
          actor: currentUser.user_name,
          reference: updatedUser.user_id,
          details: `Updated ${updatedUser.user_name} (${updatedUser.user_type}, ${updatedUser.status}) | Permissions: ${updatedUser.permissions.join(', ')}${form.password.length > 0 ? ' | Password reset' : ''}`,
        });

        // Update header & visible sidebar tabs immediately if editing own account
        if (updatedUser.id === currentUser.id) {
          onCurrentUserUpdated(updatedUser);
        }

        setMessage({
          type: 'ok',
          text: `Saved changes for user "${updatedUser.user_id}"${updatedUser.id === currentUser.id ? ' (your active session has been updated).' : '.'}`,
        });
      } else {
        const passwordHash = await sha256Hex(form.password);
        const { data, error } = await client
          .from('app_users')
          .insert({
            ...basePayload,
            password_hash: passwordHash,
          })
          .select('id, user_id, user_name, designation, assigned_unit, user_type, phone_number, status, permissions, created_at')
          .single();

        if (error) throw error;

        const createdUser = data as AppUser;
        await client.from('audit_log').insert({
          action: 'User Created',
          actor: currentUser.user_name,
          reference: createdUser.user_id,
          details: `Created ${createdUser.user_name} (${createdUser.user_type}, ${createdUser.status}) | Permissions: ${createdUser.permissions.join(', ')}`,
        });

        setMessage({ type: 'ok', text: `Created user account "${createdUser.user_id}".` });
      }

      setForm(EMPTY_FORM);
      await fetchUsers();
    } catch (err) {
      setMessage({ type: 'err', text: extractSupabaseError(err, 'Failed to save user account.') });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight text-[#0F172A]">Admin Panel</h1>
          <p className="mt-0.5 text-xs text-[#64748B]">
            System Admin manages users, daily stock uploads, and stock records. Super Admin can also edit or delete any requisition, return, stock, or user entry.
          </p>
        </div>

        <div className="inline-flex gap-1 rounded-lg border border-[#CBD5E1] bg-[#F1F5F9] p-1">
          <button
            type="button"
            onClick={() => setTab('users')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              tab === 'users' ? 'bg-white text-[#0F172A] shadow-sm' : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            Users &amp; Permissions
          </button>
          <button
            type="button"
            onClick={() => setTab('audit')}
            className={`rounded-md px-3.5 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              tab === 'audit' ? 'bg-white text-[#0F172A] shadow-sm' : 'text-[#475569] hover:text-[#0F172A]'
            }`}
          >
            Audit Log
          </button>
        </div>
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

      {tab === 'users' ? (
        <div className="space-y-6">
          {/* Create / Edit User Form */}
          <section className="rounded-lg border border-[#E2E8F0] bg-white p-6">
            <div className="flex items-center justify-between border-b border-[#E2E8F0] pb-3">
              <div className="flex items-center gap-2">
                {isEditing ? (
                  <Pencil className="h-4 w-4 text-[#1E3A5F]" />
                ) : (
                  <UserPlus className="h-4 w-4 text-[#1E3A5F]" />
                )}
                <h2 className="text-sm font-semibold text-[#0F172A]">
                  {isEditing ? `Edit User: ${form.user_id}` : 'Create New User'}
                </h2>
              </div>
              {isEditing && (
                <button
                  type="button"
                  onClick={resetForm}
                  className="text-xs font-medium text-[#1E3A5F] hover:underline"
                >
                  Cancel edit &amp; create new
                </button>
              )}
            </div>

            <form onSubmit={handleSubmit} className="mt-5 space-y-5">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
                <div>
                  <label htmlFor="usr-id" className="block text-xs font-medium text-[#334155]">
                    User ID <span className="text-[#B91C1C]">*</span>
                  </label>
                  <input
                    id="usr-id"
                    type="text"
                    required
                    value={form.user_id}
                    onChange={(e) => setForm((p) => ({ ...p, user_id: e.target.value }))}
                    onBlur={() => setForm((p) => ({ ...p, user_id: normalizeUserId(p.user_id) }))}
                    placeholder="e.g. unit1req"
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 font-mono text-sm text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  />
                </div>

                <div>
                  <label htmlFor="usr-name" className="block text-xs font-medium text-[#334155]">
                    User Name <span className="text-[#B91C1C]">*</span>
                  </label>
                  <input
                    id="usr-name"
                    type="text"
                    required
                    value={form.user_name}
                    onChange={(e) => setForm((p) => ({ ...p, user_name: e.target.value }))}
                    placeholder="Full name"
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  />
                </div>

                <div>
                  <label htmlFor="usr-desig" className="block text-xs font-medium text-[#334155]">
                    Designation
                  </label>
                  <input
                    id="usr-desig"
                    type="text"
                    value={form.designation}
                    onChange={(e) => setForm((p) => ({ ...p, designation: e.target.value }))}
                    placeholder="e.g. Knitting Supervisor"
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  />
                </div>

                <div>
                  <label htmlFor="usr-unit" className="block text-xs font-medium text-[#334155]">
                    Assigned Unit
                  </label>
                  <input
                    id="usr-unit"
                    type="text"
                    value={form.assigned_unit}
                    onChange={(e) => setForm((p) => ({ ...p, assigned_unit: e.target.value }))}
                    placeholder="e.g. Knitting Unit-1"
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  />
                </div>

                <div>
                  <label htmlFor="usr-type" className="block text-xs font-medium text-[#334155]">
                    User Type <span className="text-[#B91C1C]">*</span>
                  </label>
                  <select
                    id="usr-type"
                    value={form.user_type}
                    onChange={(e) => setForm((p) => ({ ...p, user_type: e.target.value as UserType }))}
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  >
                    {assignableUserTypes.map((t) => (
                      <option key={t} value={t}>
                        {formatUserTypeLabel(t)}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label htmlFor="usr-phone" className="block text-xs font-medium text-[#334155]">
                    Phone Number
                  </label>
                  <input
                    id="usr-phone"
                    type="text"
                    value={form.phone_number}
                    onChange={(e) => setForm((p) => ({ ...p, phone_number: e.target.value }))}
                    placeholder="01XXXXXXXXX"
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 font-mono text-sm text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  />
                </div>

                <div>
                  <label htmlFor="usr-status" className="block text-xs font-medium text-[#334155]">
                    Status <span className="text-[#B91C1C]">*</span>
                  </label>
                  <select
                    id="usr-status"
                    value={form.status}
                    onChange={(e) => setForm((p) => ({ ...p, status: e.target.value as UserStatus }))}
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  >
                    <option value="Active">Active</option>
                    <option value="Inactive">Inactive</option>
                  </select>
                </div>

                <div>
                  <label htmlFor="usr-pass" className="block text-xs font-medium text-[#334155]">
                    {isEditing ? 'Reset Password (optional)' : 'Password'}
                    {!isEditing && <span className="text-[#B91C1C]"> *</span>}
                  </label>
                  <input
                    id="usr-pass"
                    type="password"
                    autoComplete="new-password"
                    required={!isEditing}
                    value={form.password}
                    onChange={(e) => setForm((p) => ({ ...p, password: e.target.value }))}
                    placeholder={isEditing ? 'Leave blank to keep current' : 'Min 4 characters'}
                    className="mt-1.5 w-full rounded-md border border-[#CBD5E1] bg-white px-3 py-2 text-sm text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
                  />
                </div>
              </div>

              <div>
                <span className="block text-xs font-medium text-[#334155]">
                  Module View Permissions <span className="text-[#B91C1C]">*</span>
                </span>
                <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-5">
                  {ALL_MODULES.map((mod) => {
                    const checked = form.permissions.includes(mod.key);
                    return (
                      <label
                        key={mod.key}
                        className={`flex cursor-pointer items-start gap-2 rounded-md border px-3 py-2.5 text-xs transition-colors ${
                          checked
                            ? 'border-[#1E3A5F] bg-[#1E3A5F]/5 text-[#0F172A]'
                            : 'border-[#E2E8F0] bg-white text-[#475569] hover:bg-[#F8FAFC]'
                        }`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => togglePermission(mod.key)}
                          className="mt-0.5 h-3.5 w-3.5 rounded border-[#CBD5E1] text-[#1E3A5F] focus:ring-[#1E3A5F]"
                        />
                        <span>
                          <span className="block font-medium">{mod.label}</span>
                          <span className="block font-mono text-[10px] text-[#64748B]">{mod.key}</span>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>

              <div className="flex justify-end gap-2 border-t border-[#E2E8F0] pt-4">
                {isEditing && (
                  <button
                    type="button"
                    onClick={resetForm}
                    className="rounded-md border border-[#CBD5E1] bg-white px-4 py-2 text-xs font-medium text-[#334155] hover:bg-[#F1F5F9]"
                  >
                    Cancel
                  </button>
                )}
                <button
                  type="submit"
                  disabled={saving}
                  className="rounded-md bg-[#1E3A5F] px-5 py-2 text-xs font-medium text-white transition-colors hover:bg-[#162C49] disabled:opacity-50"
                >
                  {saving ? 'Saving...' : isEditing ? 'Update User' : 'Create User'}
                </button>
              </div>
            </form>
          </section>

          {/* Users Table */}
          <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-white">
            <div className="flex items-center justify-between border-b border-[#E2E8F0] px-5 py-3">
              <h3 className="text-xs font-semibold text-[#334155]">
                Registered Accounts ({users.length})
              </h3>
              <button
                type="button"
                onClick={() => void fetchUsers()}
                className="inline-flex items-center gap-1 text-xs font-medium text-[#475569] hover:text-[#0F172A]"
              >
                <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569]">
                    <th className="px-4 py-2.5 whitespace-nowrap">User ID</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Name / Designation</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Assigned Unit</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Role</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Phone</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Permissions</th>
                    <th className="px-4 py-2.5 whitespace-nowrap">Status</th>
                    <th className="px-4 py-2.5 text-right whitespace-nowrap">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#F1F5F9]">
                  {users.length === 0 ? (
                    <tr>
                      <td colSpan={8} className="px-4 py-8 text-center text-[#64748B]">
                        {loading ? 'Loading users...' : 'No users found.'}
                      </td>
                    </tr>
                  ) : (
                    users.map((u) => (
                      <tr key={u.id} className="hover:bg-[#F8FAFC]">
                        <td className="px-4 py-2.5 font-mono font-medium text-[#0F172A] whitespace-nowrap">
                          {u.user_id}
                          {u.id === currentUser.id && (
                            <span className="ml-1.5 font-sans text-[10px] font-medium text-[#1E3A5F]">(You)</span>
                          )}
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <div className="font-medium text-[#0F172A]">{u.user_name}</div>
                          <div className="text-[11px] text-[#64748B]">{u.designation || '—'}</div>
                        </td>
                        <td className="px-4 py-2.5 text-[#334155] whitespace-nowrap">
                          {u.assigned_unit || '—'}
                        </td>
                        <td
                          className={`px-4 py-2.5 whitespace-nowrap ${
                            u.user_type === 'Super Admin'
                              ? 'font-semibold text-[#B45309]'
                              : u.user_type === 'Admin'
                              ? 'font-medium text-[#1E3A5F]'
                              : 'text-[#334155]'
                          }`}
                        >
                          {formatUserTypeLabel(u.user_type)}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-[#475569] whitespace-nowrap">
                          {u.phone_number || '—'}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-[11px] text-[#475569] whitespace-nowrap">
                          {(u.permissions ?? []).join(' · ')}
                        </td>
                        <td className="px-4 py-2.5 whitespace-nowrap">
                          <StatusText status={u.status} />
                        </td>
                        <td className="px-4 py-2.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-1.5">
                            {!(u.user_type === 'Super Admin' && !isSuperAdmin) ? (
                              <button
                                type="button"
                                onClick={() => startEdit(u)}
                                className="rounded border border-[#CBD5E1] bg-white px-2.5 py-1 text-[11px] font-medium text-[#334155] hover:bg-[#F1F5F9]"
                              >
                                Edit
                              </button>
                            ) : (
                              <span className="text-[11px] text-[#94A3B8]">Protected</span>
                            )}
                            {isSuperAdmin &&
                              u.id !== currentUser.id &&
                              !(
                                u.user_type === 'Super Admin' &&
                                u.status === 'Active' &&
                                users.filter((item) => item.user_type === 'Super Admin' && item.status === 'Active').length <= 1
                              ) &&
                              (confirmDeleteId === u.id ? (
                                <>
                                  <button
                                    type="button"
                                    disabled={deletingId === u.id}
                                    onClick={() => void handleDeleteUser(u)}
                                    className="rounded bg-[#B91C1C] px-2 py-1 text-[11px] font-medium text-white hover:bg-[#991B1B] disabled:opacity-50"
                                  >
                                    {deletingId === u.id ? '...' : 'Confirm'}
                                  </button>
                                  <button
                                    type="button"
                                    disabled={deletingId === u.id}
                                    onClick={() => setConfirmDeleteId(null)}
                                    className="rounded border border-[#CBD5E1] bg-white px-2 py-1 text-[11px] font-medium text-[#334155] hover:bg-[#F1F5F9]"
                                  >
                                    No
                                  </button>
                                </>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(u.id)}
                                  className="inline-flex items-center gap-1 rounded border border-[#FECACA] bg-white px-2 py-1 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEF2F2]"
                                >
                                  <Trash2 className="h-3 w-3" />
                                  Delete
                                </button>
                              ))}
                          </div>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </section>
        </div>
      ) : (
        <section className="overflow-hidden rounded-lg border border-[#E2E8F0] bg-white">
          <div className="flex items-center justify-between border-b border-[#E2E8F0] px-5 py-3">
            <h3 className="text-xs font-semibold text-[#334155]">Recent Audit Log (Asia/Dhaka)</h3>
            <button
              type="button"
              onClick={() => void fetchAudit()}
              className="inline-flex items-center gap-1 text-xs font-medium text-[#475569] hover:text-[#0F172A]"
            >
              <RefreshCw className={`h-3 w-3 ${loading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-left text-xs">
              <thead>
                <tr className="border-b border-[#E2E8F0] bg-[#F8FAFC] text-[11px] font-semibold text-[#475569]">
                  <th className="px-4 py-2.5 whitespace-nowrap">Timestamp</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Action</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Actor</th>
                  <th className="px-4 py-2.5 whitespace-nowrap">Reference</th>
                  <th className="px-4 py-2.5">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#F1F5F9]">
                {auditRows.length === 0 ? (
                  <tr>
                    <td colSpan={5} className="px-4 py-8 text-center text-[#64748B]">
                      {loading ? 'Loading audit log...' : 'No audit entries recorded yet.'}
                    </td>
                  </tr>
                ) : (
                  auditRows.map((a) => (
                    <tr key={a.id} className="hover:bg-[#F8FAFC]">
                      <td className="px-4 py-2.5 font-mono text-[11px] text-[#475569] tabular-nums whitespace-nowrap">
                        {formatDateTimeDhaka(a.timestamp)}
                      </td>
                      <td className="px-4 py-2.5 font-medium text-[#0F172A] whitespace-nowrap">
                        {a.action}
                      </td>
                      <td className="px-4 py-2.5 text-[#334155] whitespace-nowrap">{a.actor}</td>
                      <td className="px-4 py-2.5 font-mono text-[#1E3A5F] whitespace-nowrap">
                        {a.reference || '—'}
                      </td>
                      <td className="px-4 py-2.5 text-[#475569]">{a.details}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
