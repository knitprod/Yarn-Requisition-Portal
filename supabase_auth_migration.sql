-- =============================================================================
-- Yarn Requisition Portal — Option 1: Supabase Auth + Locked-Down RLS Migration
-- Run this script once in the Supabase SQL Editor AFTER reading the steps below.
--
-- IMPORTANT BEFORE LOCKING OUT LEGACY USERS:
--   1. In Supabase Dashboard -> Authentication -> Sign In / Providers -> Email:
--      - Keep "Email" provider ENABLED.
--      - Turn "Confirm email" OFF (users log in with User ID + password only).
--      - Turn "Allow new users to sign up" OFF (only Admins create accounts).
--   2. Run this entire script in Supabase SQL Editor.
--   3. Create or link your initial Super Admin account by uncommenting the
--      DO $$ ... END $$; block in Section 7 and replacing the two quoted values.
--   4. Sign in to the portal as your Super Admin, verify all modules work, and
--      reset passwords for any existing team members in Admin Panel (which
--      creates their Supabase Auth login automatically if linked, or recreate
--      them cleanly).
--   5. Once all users are migrated to Supabase Auth, run the optional final line
--      to drop the legacy password_hash column completely.
-- =============================================================================

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- -----------------------------------------------------------------------------
-- 1. Link app_users to auth.users & make legacy password_hash optional
-- -----------------------------------------------------------------------------
ALTER TABLE public.app_users
  ADD COLUMN IF NOT EXISTS auth_user_id uuid UNIQUE REFERENCES auth.users(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'app_users'
      AND column_name = 'password_hash'
  ) THEN
    ALTER TABLE public.app_users ALTER COLUMN password_hash DROP NOT NULL;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_app_users_auth_user_id
  ON public.app_users (auth_user_id);

-- -----------------------------------------------------------------------------
-- 2. Role & access helper functions (SECURITY DEFINER, strictly auth.uid())
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.is_active_portal_user()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.app_users
    WHERE auth_user_id = auth.uid()
      AND status = 'Active'
  );
$$;

CREATE OR REPLACE FUNCTION public.current_portal_role()
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT user_type
  FROM public.app_users
  WHERE auth_user_id = auth.uid()
    AND status = 'Active'
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_portal_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(public.current_portal_role() IN ('Admin', 'Super Admin'), false);
$$;

CREATE OR REPLACE FUNCTION public.is_portal_super_admin()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(public.current_portal_role() = 'Super Admin', false);
$$;

CREATE OR REPLACE FUNCTION public.has_portal_module(p_module text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1
    FROM public.app_users
    WHERE auth_user_id = auth.uid()
      AND status = 'Active'
      AND (
        user_type IN ('Admin', 'Super Admin')
        OR p_module = ANY(COALESCE(permissions, ARRAY[]::text[]))
      )
  );
$$;

-- -----------------------------------------------------------------------------
-- 3. Authenticated profile & MRS phone helper RPCs
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.get_my_profile()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_user public.app_users%ROWTYPE;
BEGIN
  IF auth.uid() IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT * INTO v_user
  FROM public.app_users
  WHERE auth_user_id = auth.uid()
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  RETURN jsonb_build_object(
    'id', v_user.id,
    'user_id', v_user.user_id,
    'user_name', v_user.user_name,
    'designation', COALESCE(v_user.designation, ''),
    'assigned_unit', COALESCE(v_user.assigned_unit, ''),
    'user_type', v_user.user_type,
    'phone_number', COALESCE(v_user.phone_number, ''),
    'status', v_user.status,
    'permissions', COALESCE(v_user.permissions, ARRAY[]::text[]),
    'created_at', v_user.created_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.get_requester_phone(p_user_name text)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT COALESCE(phone_number, '')
  FROM public.app_users
  WHERE public.is_active_portal_user()
    AND lower(trim(user_name)) = lower(trim(COALESCE(p_user_name, '')))
  LIMIT 1;
$$;

-- -----------------------------------------------------------------------------
-- 4. Admin user management RPCs (salted bcrypt via Supabase auth.users)
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.admin_create_user(
  p_user_id text,
  p_user_name text,
  p_designation text,
  p_assigned_unit text,
  p_user_type text,
  p_phone_number text,
  p_status text,
  p_permissions text[],
  p_password text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_actor_name text;
  v_clean_id text := lower(regexp_replace(COALESCE(p_user_id, ''), '\s+', '', 'g'));
  v_email text;
  v_auth_uid uuid := gen_random_uuid();
  v_row public.app_users%ROWTYPE;
BEGIN
  IF NOT public.is_portal_admin() THEN
    RAISE EXCEPTION 'Only System Admin or Super Admin can create users.';
  END IF;

  IF p_user_type = 'Super Admin' AND NOT public.is_portal_super_admin() THEN
    RAISE EXCEPTION 'Only a Super Admin can create another Super Admin account.';
  END IF;

  IF v_clean_id = '' THEN
    RAISE EXCEPTION 'User ID is required.';
  END IF;

  IF trim(COALESCE(p_user_name, '')) = '' THEN
    RAISE EXCEPTION 'User Name is required.';
  END IF;

  IF length(COALESCE(p_password, '')) < 6 THEN
    RAISE EXCEPTION 'Password must be at least 6 characters.';
  END IF;

  IF EXISTS (SELECT 1 FROM public.app_users WHERE user_id = v_clean_id) THEN
    RAISE EXCEPTION 'User ID "%" already exists.', v_clean_id;
  END IF;

  v_email := v_clean_id || '@yarnportal.local';

  IF EXISTS (SELECT 1 FROM auth.users WHERE email = v_email) THEN
    RAISE EXCEPTION 'Auth account for "%" already exists.', v_clean_id;
  END IF;

  SELECT user_name INTO v_actor_name
  FROM public.app_users
  WHERE auth_user_id = auth.uid()
  LIMIT 1;

  INSERT INTO auth.users (
    instance_id,
    id,
    aud,
    role,
    email,
    encrypted_password,
    email_confirmed_at,
    confirmation_token,
    recovery_token,
    email_change_token_new,
    email_change,
    raw_app_meta_data,
    raw_user_meta_data,
    created_at,
    updated_at
  ) VALUES (
    '00000000-0000-0000-0000-000000000000',
    v_auth_uid,
    'authenticated',
    'authenticated',
    v_email,
    crypt(p_password, gen_salt('bf')),
    now(),
    '',
    '',
    '',
    '',
    '{"provider":"email","providers":["email"]}'::jsonb,
    jsonb_build_object('user_id', v_clean_id, 'user_name', trim(p_user_name)),
    now(),
    now()
  );

  INSERT INTO auth.identities (
    id,
    user_id,
    identity_data,
    provider,
    provider_id,
    last_sign_in_at,
    created_at,
    updated_at
  ) VALUES (
    gen_random_uuid(),
    v_auth_uid,
    jsonb_build_object('sub', v_auth_uid::text, 'email', v_email, 'email_verified', true),
    'email',
    v_auth_uid::text,
    now(),
    now(),
    now()
  );

  INSERT INTO public.app_users (
    auth_user_id,
    user_id,
    user_name,
    designation,
    assigned_unit,
    password_hash,
    user_type,
    phone_number,
    status,
    permissions
  ) VALUES (
    v_auth_uid,
    v_clean_id,
    trim(p_user_name),
    trim(COALESCE(p_designation, '')),
    trim(COALESCE(p_assigned_unit, '')),
    NULL,
    p_user_type,
    trim(COALESCE(p_phone_number, '')),
    COALESCE(p_status, 'Active'),
    COALESCE(p_permissions, ARRAY['summary','requisition']::text[])
  )
  RETURNING * INTO v_row;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'User Created',
    COALESCE(v_actor_name, 'Admin'),
    v_row.user_id,
    format('Created %s (%s, %s) | Permissions: %s',
      v_row.user_name, v_row.user_type, v_row.status, array_to_string(v_row.permissions, ', '))
  );

  RETURN jsonb_build_object(
    'id', v_row.id,
    'user_id', v_row.user_id,
    'user_name', v_row.user_name,
    'designation', COALESCE(v_row.designation, ''),
    'assigned_unit', COALESCE(v_row.assigned_unit, ''),
    'user_type', v_row.user_type,
    'phone_number', COALESCE(v_row.phone_number, ''),
    'status', v_row.status,
    'permissions', COALESCE(v_row.permissions, ARRAY[]::text[]),
    'created_at', v_row.created_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_update_user(
  p_id uuid,
  p_user_id text,
  p_user_name text,
  p_designation text,
  p_assigned_unit text,
  p_user_type text,
  p_phone_number text,
  p_status text,
  p_permissions text[],
  p_new_password text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth, extensions
AS $$
DECLARE
  v_actor_name text;
  v_existing public.app_users%ROWTYPE;
  v_clean_id text := lower(regexp_replace(COALESCE(p_user_id, ''), '\s+', '', 'g'));
  v_email text;
  v_auth_uid uuid;
  v_updated public.app_users%ROWTYPE;
  v_pw_changed boolean := false;
BEGIN
  IF NOT public.is_portal_admin() THEN
    RAISE EXCEPTION 'Only System Admin or Super Admin can update users.';
  END IF;

  SELECT * INTO v_existing
  FROM public.app_users
  WHERE id = p_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'User account not found.';
  END IF;

  IF (v_existing.user_type = 'Super Admin' OR p_user_type = 'Super Admin')
     AND NOT public.is_portal_super_admin() THEN
    RAISE EXCEPTION 'Only a Super Admin can modify or assign a Super Admin account.';
  END IF;

  IF v_clean_id = '' THEN
    RAISE EXCEPTION 'User ID is required.';
  END IF;

  IF trim(COALESCE(p_user_name, '')) = '' THEN
    RAISE EXCEPTION 'User Name is required.';
  END IF;

  IF p_new_password IS NOT NULL AND p_new_password <> '' AND length(p_new_password) < 6 THEN
    RAISE EXCEPTION 'New password must be at least 6 characters.';
  END IF;

  IF EXISTS (SELECT 1 FROM public.app_users WHERE user_id = v_clean_id AND id <> p_id) THEN
    RAISE EXCEPTION 'User ID "%" is already used by another account.', v_clean_id;
  END IF;

  v_email := v_clean_id || '@yarnportal.local';
  v_auth_uid := v_existing.auth_user_id;

  -- Provision Supabase Auth user on demand when migrating a legacy unlinked row with a new password
  IF v_auth_uid IS NULL AND p_new_password IS NOT NULL AND p_new_password <> '' THEN
    v_auth_uid := gen_random_uuid();
    INSERT INTO auth.users (
      instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
      confirmation_token, recovery_token, email_change_token_new, email_change,
      raw_app_meta_data, raw_user_meta_data, created_at, updated_at
    ) VALUES (
      '00000000-0000-0000-0000-000000000000', v_auth_uid, 'authenticated', 'authenticated',
      v_email, crypt(p_new_password, gen_salt('bf')), now(),
      '', '', '', '',
      '{"provider":"email","providers":["email"]}'::jsonb,
      jsonb_build_object('user_id', v_clean_id, 'user_name', trim(p_user_name)),
      now(), now()
    );
    INSERT INTO auth.identities (
      id, user_id, identity_data, provider, provider_id, last_sign_in_at, created_at, updated_at
    ) VALUES (
      gen_random_uuid(), v_auth_uid,
      jsonb_build_object('sub', v_auth_uid::text, 'email', v_email, 'email_verified', true),
      'email', v_auth_uid::text, now(), now(), now()
    );
    v_pw_changed := true;
  ELSIF v_auth_uid IS NOT NULL THEN
    UPDATE auth.users
    SET
      email = v_email,
      encrypted_password = CASE
        WHEN p_new_password IS NOT NULL AND p_new_password <> '' THEN crypt(p_new_password, gen_salt('bf'))
        ELSE encrypted_password
      END,
      raw_user_meta_data = jsonb_build_object('user_id', v_clean_id, 'user_name', trim(p_user_name)),
      updated_at = now()
    WHERE id = v_auth_uid;

    UPDATE auth.identities
    SET
      identity_data = jsonb_build_object('sub', v_auth_uid::text, 'email', v_email, 'email_verified', true),
      updated_at = now()
    WHERE user_id = v_auth_uid AND provider = 'email';

    v_pw_changed := (p_new_password IS NOT NULL AND p_new_password <> '');

    -- Immediately revoke active sessions if account is deactivated
    IF p_status = 'Inactive' THEN
      DELETE FROM auth.sessions WHERE user_id = v_auth_uid;
    END IF;
  END IF;

  UPDATE public.app_users
  SET
    auth_user_id = v_auth_uid,
    user_id = v_clean_id,
    user_name = trim(p_user_name),
    designation = trim(COALESCE(p_designation, '')),
    assigned_unit = trim(COALESCE(p_assigned_unit, '')),
    user_type = p_user_type,
    phone_number = trim(COALESCE(p_phone_number, '')),
    status = p_status,
    permissions = COALESCE(p_permissions, ARRAY[]::text[]),
    password_hash = CASE WHEN v_pw_changed THEN NULL ELSE password_hash END
  WHERE id = p_id
  RETURNING * INTO v_updated;

  SELECT user_name INTO v_actor_name
  FROM public.app_users
  WHERE auth_user_id = auth.uid()
  LIMIT 1;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'User Updated',
    COALESCE(v_actor_name, 'Admin'),
    v_updated.user_id,
    format('Updated %s (%s, %s) | Permissions: %s%s',
      v_updated.user_name, v_updated.user_type, v_updated.status,
      array_to_string(v_updated.permissions, ', '),
      CASE WHEN v_pw_changed THEN ' | Password reset' ELSE '' END)
  );

  RETURN jsonb_build_object(
    'id', v_updated.id,
    'user_id', v_updated.user_id,
    'user_name', v_updated.user_name,
    'designation', COALESCE(v_updated.designation, ''),
    'assigned_unit', COALESCE(v_updated.assigned_unit, ''),
    'user_type', v_updated.user_type,
    'phone_number', COALESCE(v_updated.phone_number, ''),
    'status', v_updated.status,
    'permissions', COALESCE(v_updated.permissions, ARRAY[]::text[]),
    'created_at', v_updated.created_at
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.admin_delete_user(p_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, auth
AS $$
DECLARE
  v_actor_name text;
  v_target public.app_users%ROWTYPE;
  v_active_sa_count integer;
BEGIN
  IF NOT public.is_portal_super_admin() THEN
    RAISE EXCEPTION 'Only a Super Admin can delete user accounts.';
  END IF;

  SELECT * INTO v_target
  FROM public.app_users
  WHERE id = p_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'User account not found.';
  END IF;

  IF v_target.auth_user_id = auth.uid() THEN
    RAISE EXCEPTION 'Your own active account cannot be deleted.';
  END IF;

  IF v_target.user_type = 'Super Admin' AND v_target.status = 'Active' THEN
    SELECT COUNT(*) INTO v_active_sa_count
    FROM public.app_users
    WHERE user_type = 'Super Admin' AND status = 'Active';
    IF v_active_sa_count <= 1 THEN
      RAISE EXCEPTION 'The last remaining active Super Admin account cannot be deleted.';
    END IF;
  END IF;

  SELECT user_name INTO v_actor_name
  FROM public.app_users
  WHERE auth_user_id = auth.uid()
  LIMIT 1;

  DELETE FROM public.app_users WHERE id = p_id;

  IF v_target.auth_user_id IS NOT NULL THEN
    DELETE FROM auth.users WHERE id = v_target.auth_user_id;
  END IF;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'User Deleted (Super Admin)',
    COALESCE(v_actor_name, 'Super Admin'),
    v_target.user_id,
    format('Deleted %s (%s, %s)', v_target.user_name, v_target.user_type, COALESCE(NULLIF(v_target.assigned_unit, ''), 'No unit'))
  );

  RETURN jsonb_build_object('ok', true, 'id', p_id);
END;
$$;

-- Drop legacy insecure client-hash login function
DROP FUNCTION IF EXISTS public.login_user(text, text);

-- -----------------------------------------------------------------------------
-- 5. Lock down ALL tables with strict authenticated Row Level Security policies
-- -----------------------------------------------------------------------------
ALTER TABLE public.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_summary ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.requisitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

-- app_users (zero anon access; direct writes blocked — use admin_* RPCs)
DROP POLICY IF EXISTS "anon_manage_users" ON public.app_users;
DROP POLICY IF EXISTS "users_read_self_or_admin" ON public.app_users;
CREATE POLICY "users_read_self_or_admin"
  ON public.app_users
  FOR SELECT
  TO authenticated
  USING (auth_user_id = auth.uid() OR public.is_portal_admin());

-- stock_summary (active users read; System Admin & Super Admin write)
DROP POLICY IF EXISTS "anon_read_write_stock" ON public.stock_summary;
DROP POLICY IF EXISTS "stock_select_active" ON public.stock_summary;
DROP POLICY IF EXISTS "stock_insert_admin" ON public.stock_summary;
DROP POLICY IF EXISTS "stock_update_admin" ON public.stock_summary;
DROP POLICY IF EXISTS "stock_delete_admin" ON public.stock_summary;

CREATE POLICY "stock_select_active"
  ON public.stock_summary
  FOR SELECT
  TO authenticated
  USING (public.is_active_portal_user());

CREATE POLICY "stock_insert_admin"
  ON public.stock_summary
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_portal_admin());

CREATE POLICY "stock_update_admin"
  ON public.stock_summary
  FOR UPDATE
  TO authenticated
  USING (public.is_portal_admin())
  WITH CHECK (public.is_portal_admin());

CREATE POLICY "stock_delete_admin"
  ON public.stock_summary
  FOR DELETE
  TO authenticated
  USING (public.is_portal_admin());

-- requisitions (active users read; module-gated insert/update; Super Admin delete)
DROP POLICY IF EXISTS "anon_read_write_req" ON public.requisitions;
DROP POLICY IF EXISTS "req_select_active" ON public.requisitions;
DROP POLICY IF EXISTS "req_insert_permitted" ON public.requisitions;
DROP POLICY IF EXISTS "req_update_permitted" ON public.requisitions;
DROP POLICY IF EXISTS "req_delete_super_admin" ON public.requisitions;

CREATE POLICY "req_select_active"
  ON public.requisitions
  FOR SELECT
  TO authenticated
  USING (public.is_active_portal_user());

CREATE POLICY "req_insert_permitted"
  ON public.requisitions
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_portal_admin() OR public.has_portal_module('requisition'));

CREATE POLICY "req_update_permitted"
  ON public.requisitions
  FOR UPDATE
  TO authenticated
  USING (
    public.is_portal_admin()
    OR public.has_portal_module('approvals')
    OR public.has_portal_module('store')
  )
  WITH CHECK (
    public.is_portal_admin()
    OR public.has_portal_module('approvals')
    OR public.has_portal_module('store')
  );

CREATE POLICY "req_delete_super_admin"
  ON public.requisitions
  FOR DELETE
  TO authenticated
  USING (public.is_portal_super_admin());

-- returns (active users read; module-gated insert/update; Super Admin delete)
DROP POLICY IF EXISTS "anon_read_write_ret" ON public.returns;
DROP POLICY IF EXISTS "ret_select_active" ON public.returns;
DROP POLICY IF EXISTS "ret_insert_permitted" ON public.returns;
DROP POLICY IF EXISTS "ret_update_permitted" ON public.returns;
DROP POLICY IF EXISTS "ret_delete_super_admin" ON public.returns;

CREATE POLICY "ret_select_active"
  ON public.returns
  FOR SELECT
  TO authenticated
  USING (public.is_active_portal_user());

CREATE POLICY "ret_insert_permitted"
  ON public.returns
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_portal_admin() OR public.has_portal_module('requisition'));

CREATE POLICY "ret_update_permitted"
  ON public.returns
  FOR UPDATE
  TO authenticated
  USING (
    public.is_portal_admin()
    OR public.has_portal_module('approvals')
    OR public.has_portal_module('store')
  )
  WITH CHECK (
    public.is_portal_admin()
    OR public.has_portal_module('approvals')
    OR public.has_portal_module('store')
  );

CREATE POLICY "ret_delete_super_admin"
  ON public.returns
  FOR DELETE
  TO authenticated
  USING (public.is_portal_super_admin());

-- audit_log (admins read; active users insert; immutable — no update/delete)
DROP POLICY IF EXISTS "anon_read_audit" ON public.audit_log;
DROP POLICY IF EXISTS "anon_insert_audit" ON public.audit_log;
DROP POLICY IF EXISTS "audit_select_admin" ON public.audit_log;
DROP POLICY IF EXISTS "audit_insert_active" ON public.audit_log;

CREATE POLICY "audit_select_admin"
  ON public.audit_log
  FOR SELECT
  TO authenticated
  USING (public.is_portal_admin());

CREATE POLICY "audit_insert_active"
  ON public.audit_log
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_active_portal_user());

-- -----------------------------------------------------------------------------
-- 6. Revoke anon table/sequence/function privileges & restrict to authenticated
-- -----------------------------------------------------------------------------
REVOKE ALL ON public.app_users, public.stock_summary, public.requisitions, public.returns, public.audit_log FROM anon;
REVOKE ALL ON public.app_users FROM authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;

GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT (id, auth_user_id, user_id, user_name, designation, assigned_unit, user_type, phone_number, status, permissions, created_at)
  ON public.app_users TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.stock_summary, public.requisitions, public.returns TO authenticated;
GRANT SELECT, INSERT ON public.audit_log TO authenticated;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated;

DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT p.oid::regprocedure AS sig
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.prokind = 'f'
      AND NOT EXISTS (
        SELECT 1
        FROM pg_depend d
        WHERE d.objid = p.oid
          AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, anon;', r.sig);
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO authenticated;', r.sig);
  END LOOP;
END $$;

-- -----------------------------------------------------------------------------
-- 7. BOOTSTRAP / LINK YOUR INITIAL SUPER ADMIN (RUN MANUALLY IN SQL EDITOR)
-- -----------------------------------------------------------------------------
-- Remove the leading "-- " from the DO $$ ... END $$; block below, then replace
-- the two values inside quotes ONLY (do NOT add < > brackets):
--   - v_user_id: exact lowercase user_id of your existing Super Admin row in public.app_users
--   - v_password: a new strong password (minimum 6 characters)
--
-- DO $$
-- DECLARE
--   v_user_id text := 'REPLACE_WITH_YOUR_USER_ID';
--   v_password text := 'REPLACE_WITH_NEW_PASSWORD';
--   v_clean_id text := lower(regexp_replace(v_user_id, '\s+', '', 'g'));
--   v_email text := v_clean_id || '@yarnportal.local';
--   v_uid uuid := gen_random_uuid();
--   v_rows integer;
-- BEGIN
--   PERFORM set_config('search_path', 'public, auth, extensions', true);
--
--   IF v_clean_id = '' OR v_clean_id = 'replace_with_your_user_id' THEN
--     RAISE EXCEPTION 'Replace REPLACE_WITH_YOUR_USER_ID with your real app_users.user_id first.';
--   END IF;
--
--   IF v_password = 'REPLACE_WITH_NEW_PASSWORD' OR length(v_password) < 6 THEN
--     RAISE EXCEPTION 'Replace REPLACE_WITH_NEW_PASSWORD with a new password (min 6 characters).';
--   END IF;
--
--   -- Remove any earlier broken attempt for this same user_id
--   DELETE FROM auth.users
--   WHERE email IN (v_email, '<' || v_clean_id || '>@yarnportal.local');
--
--   INSERT INTO auth.users (
--     instance_id, id, aud, role, email, encrypted_password, email_confirmed_at,
--     confirmation_token, recovery_token, email_change_token_new, email_change,
--     raw_app_meta_data, raw_user_meta_data, created_at, updated_at
--   ) VALUES (
--     '00000000-0000-0000-0000-000000000000', v_uid, 'authenticated', 'authenticated',
--     v_email, crypt(v_password, gen_salt('bf')), now(),
--     '', '', '', '',
--     '{"provider":"email","providers":["email"]}'::jsonb,
--     jsonb_build_object('user_id', v_clean_id),
--     now(), now()
--   );
--
--   INSERT INTO auth.identities (
--     id, user_id, identity_data, provider, provider_id, last_sign_in_at, created_at, updated_at
--   ) VALUES (
--     gen_random_uuid(), v_uid,
--     jsonb_build_object('sub', v_uid::text, 'email', v_email, 'email_verified', true),
--     'email', v_uid::text, now(), now(), now()
--   );
--
--   UPDATE public.app_users
--   SET auth_user_id = v_uid, password_hash = NULL
--   WHERE user_id = v_clean_id;
--
--   GET DIAGNOSTICS v_rows = ROW_COUNT;
--   IF v_rows = 0 THEN
--     RAISE EXCEPTION 'No row found in public.app_users with user_id = "%". Check app_users first.', v_clean_id;
--   END IF;
-- END $$;
--
-- OPTIONAL FINAL STEP (run ONLY after signing in successfully and resetting
-- passwords for existing team users in Admin Panel):
--   ALTER TABLE public.app_users DROP COLUMN IF EXISTS password_hash;
