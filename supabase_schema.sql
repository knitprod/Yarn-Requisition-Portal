-- =============================================================================
-- Yarn Requisition Portal — Supabase (PostgreSQL) Schema & Atomic RPC Functions
-- Business Date Timezone: Asia/Dhaka (YYYY-MM-DD)
-- Run this entire script once in the Supabase SQL Editor.
-- =============================================================================

-- Enable pgcrypto for gen_random_uuid() on older PostgreSQL versions
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- Helper: current business date in Asia/Dhaka
CREATE OR REPLACE FUNCTION public.dhaka_today()
RETURNS date
LANGUAGE sql
STABLE
AS $$
  SELECT (now() AT TIME ZONE 'Asia/Dhaka')::date;
$$;

-- Helper: active stock upload date (today in Asia/Dhaka if rows exist, else latest upload_date)
CREATE OR REPLACE FUNCTION public.get_active_stock_date()
RETURNS date
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  v_today date := public.dhaka_today();
  v_date date;
BEGIN
  IF EXISTS (SELECT 1 FROM public.stock_summary WHERE upload_date = v_today) THEN
    RETURN v_today;
  END IF;

  SELECT max(upload_date) INTO v_date FROM public.stock_summary;
  RETURN COALESCE(v_date, v_today);
END;
$$;

-- =============================================================================
-- 1. TABLES
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.app_users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id text NOT NULL UNIQUE,
  user_name text NOT NULL,
  designation text DEFAULT '',
  assigned_unit text DEFAULT '',
  password_hash text NOT NULL,
  user_type text NOT NULL CHECK (user_type IN ('Super Admin', 'Admin', 'Requester', 'Approver', 'Store')),
  phone_number text DEFAULT '',
  status text NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive')),
  permissions text[] NOT NULL DEFAULT '{"summary","requisition"}',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Migration: expand user_type check constraint to support 'Super Admin' & 'Admin' (System Admin)
DO $$
DECLARE
  v_con text;
BEGIN
  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'public.app_users'::regclass
      AND c.contype = 'c'
      AND a.attname = 'user_type'
  LOOP
    EXECUTE format('ALTER TABLE public.app_users DROP CONSTRAINT %I', v_con);
  END LOOP;

  ALTER TABLE public.app_users
    ADD CONSTRAINT app_users_user_type_chk
    CHECK (user_type IN ('Super Admin', 'Admin', 'Requester', 'Approver', 'Store'));
END $$;

-- Enforce lowercase normalized user_id via check constraint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'app_users_user_id_normalized_chk'
  ) THEN
    ALTER TABLE public.app_users
      ADD CONSTRAINT app_users_user_id_normalized_chk
      CHECK (user_id = lower(regexp_replace(user_id, '\s+', '', 'g')) AND length(user_id) > 0);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_app_users_user_id ON public.app_users (user_id);
CREATE INDEX IF NOT EXISTS idx_app_users_status ON public.app_users (status);

CREATE TABLE IF NOT EXISTS public.stock_summary (
  id bigserial PRIMARY KEY,
  upload_date date NOT NULL,
  allocated_order_wa text NOT NULL,
  spinner text DEFAULT '',
  physical_lot text DEFAULT '',
  physical_count text DEFAULT '',
  order_status text DEFAULT '',
  shipment_closed text DEFAULT '',
  issued_qty numeric(12,2) NOT NULL DEFAULT 0,
  excess_issue numeric(12,2) NOT NULL DEFAULT 0,
  return_received_qty numeric(12,2) NOT NULL DEFAULT 0,
  net_received_qty numeric(12,2) NOT NULL DEFAULT 0,
  stock_qty numeric(12,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Migration: add return_received_qty and net_received_qty columns on existing databases
ALTER TABLE public.stock_summary
  ADD COLUMN IF NOT EXISTS return_received_qty numeric(12,2) NOT NULL DEFAULT 0;

ALTER TABLE public.stock_summary
  ADD COLUMN IF NOT EXISTS net_received_qty numeric(12,2) NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_stock_summary_upload_date
  ON public.stock_summary (upload_date);

CREATE INDEX IF NOT EXISTS idx_stock_summary_upload_date_id
  ON public.stock_summary (upload_date, id);

CREATE INDEX IF NOT EXISTS idx_stock_summary_date_order
  ON public.stock_summary (upload_date, allocated_order_wa);

CREATE INDEX IF NOT EXISTS idx_stock_summary_date_order_status
  ON public.stock_summary (upload_date, order_status);

CREATE INDEX IF NOT EXISTS idx_stock_summary_date_order_count_lot
  ON public.stock_summary (upload_date, allocated_order_wa, physical_count, physical_lot);

-- Expression index matching lower(trim(...)) inside atomic RPCs for instant <5ms lookups
CREATE INDEX IF NOT EXISTS idx_stock_summary_norm_key
  ON public.stock_summary (
    upload_date,
    lower(trim(allocated_order_wa)),
    lower(trim(COALESCE(physical_count, ''))),
    lower(trim(COALESCE(physical_lot, ''))),
    lower(trim(COALESCE(spinner, '')))
  );

-- Expression index for latest-row lookup across upload dates (used by issue_from_store)
CREATE INDEX IF NOT EXISTS idx_stock_summary_norm_key_latest
  ON public.stock_summary (
    lower(trim(allocated_order_wa)),
    lower(trim(COALESCE(physical_count, ''))),
    lower(trim(COALESCE(physical_lot, ''))),
    lower(trim(COALESCE(spinner, ''))),
    upload_date DESC,
    stock_qty DESC
  );

CREATE TABLE IF NOT EXISTS public.requisitions (
  id bigserial PRIMARY KEY,
  challan_no text NOT NULL,
  line_no integer NOT NULL DEFAULT 1,
  created_date date NOT NULL DEFAULT public.dhaka_today(),
  requester_name text NOT NULL,
  assigned_unit text DEFAULT '',
  allocated_order_wa text NOT NULL,
  fabric_type text NOT NULL,
  physical_count text NOT NULL,
  physical_lot text NOT NULL,
  spinner text NOT NULL,
  required_qty numeric(12,2) NOT NULL CHECK (required_qty > 0),
  issued_qty numeric(12,2) NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'Pending Approval'
    CHECK (status IN ('Pending Approval', 'Approved', 'Issued', 'Rejected')),
  approved_by text DEFAULT '',
  issued_by text DEFAULT '',
  issued_date date,
  notes text DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Migration: allow multiple order lines (max 10) per single challan_no on existing DBs
DO $$
DECLARE
  v_con text;
BEGIN
  ALTER TABLE public.requisitions
    ADD COLUMN IF NOT EXISTS line_no integer NOT NULL DEFAULT 1;

  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'public.requisitions'::regclass
      AND c.contype = 'u'
      AND a.attname = 'challan_no'
  LOOP
    EXECUTE format('ALTER TABLE public.requisitions DROP CONSTRAINT %I', v_con);
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_requisitions_challan_no ON public.requisitions (challan_no);
CREATE INDEX IF NOT EXISTS idx_requisitions_status ON public.requisitions (status);
CREATE INDEX IF NOT EXISTS idx_requisitions_created_date ON public.requisitions (created_date DESC);
CREATE INDEX IF NOT EXISTS idx_requisitions_stock_key
  ON public.requisitions (allocated_order_wa, physical_count, physical_lot, spinner);

CREATE TABLE IF NOT EXISTS public.returns (
  id bigserial PRIMARY KEY,
  return_no text NOT NULL,
  line_no integer NOT NULL DEFAULT 1,
  return_date date NOT NULL DEFAULT public.dhaka_today(),
  returned_by text NOT NULL,
  assigned_unit text DEFAULT '',
  allocated_order_wa text NOT NULL,
  fabric_type text NOT NULL,
  physical_count text NOT NULL,
  physical_lot text NOT NULL,
  spinner text NOT NULL,
  return_qty numeric(12,2) NOT NULL CHECK (return_qty > 0),
  received_qty numeric(12,2) NOT NULL DEFAULT 0,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'Pending Receipt'
    CHECK (status IN ('Pending Receipt', 'Received')),
  received_by text DEFAULT '',
  received_date date,
  notes text DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Migration: allow multiple order lines (max 10) per single return_no on existing DBs
DO $$
DECLARE
  v_con text;
BEGIN
  ALTER TABLE public.returns
    ADD COLUMN IF NOT EXISTS line_no integer NOT NULL DEFAULT 1;

  FOR v_con IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = ANY(c.conkey)
    WHERE c.conrelid = 'public.returns'::regclass
      AND c.contype = 'u'
      AND a.attname = 'return_no'
  LOOP
    EXECUTE format('ALTER TABLE public.returns DROP CONSTRAINT %I', v_con);
  END LOOP;
END $$;

CREATE INDEX IF NOT EXISTS idx_returns_return_no ON public.returns (return_no);
CREATE INDEX IF NOT EXISTS idx_returns_status ON public.returns (status);
CREATE INDEX IF NOT EXISTS idx_returns_return_date ON public.returns (return_date DESC);

CREATE TABLE IF NOT EXISTS public.audit_log (
  id bigserial PRIMARY KEY,
  timestamp timestamptz NOT NULL DEFAULT now(),
  action text NOT NULL,
  actor text NOT NULL,
  reference text DEFAULT '',
  details text DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_audit_log_timestamp ON public.audit_log (timestamp DESC);

-- =============================================================================
-- 2. SUPER ADMIN ACCOUNT SETUP (NO HARDCODED USERNAMES OR PASSWORDS)
-- =============================================================================

-- For a brand-new database only, create your initial Super Admin account manually in SQL Editor:
-- INSERT INTO public.app_users (
--   user_id,
--   user_name,
--   designation,
--   assigned_unit,
--   password_hash,
--   user_type,
--   phone_number,
--   status,
--   permissions
-- ) VALUES (
--   '<your_admin_id>',
--   'Admin',
--   'Super Administrator',
--   'Head Office',
--   encode(digest('<YOUR_STRONG_PASSWORD>', 'sha256'), 'hex'),
--   'Super Admin',
--   '',
--   'Active',
--   ARRAY['summary','requisition','approvals','store','admin']
-- );

-- =============================================================================
-- 3. AUTH & LOOKUP RPC FUNCTIONS
-- =============================================================================

-- Server-side hash comparison so password_hash is never returned to the browser
CREATE OR REPLACE FUNCTION public.login_user(
  p_user_id text,
  p_password_hash text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_norm_id text := lower(regexp_replace(COALESCE(p_user_id, ''), '\s+', '', 'g'));
  v_user public.app_users%ROWTYPE;
BEGIN
  IF v_norm_id = '' OR COALESCE(p_password_hash, '') = '' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'User ID and password are required.');
  END IF;

  SELECT * INTO v_user
  FROM public.app_users
  WHERE user_id = v_norm_id;

  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Invalid User ID or password.');
  END IF;

  IF v_user.status <> 'Active' THEN
    RETURN jsonb_build_object('ok', false, 'error', 'This account is inactive. Contact an administrator.');
  END IF;

  IF lower(v_user.password_hash) <> lower(trim(p_password_hash)) THEN
    RETURN jsonb_build_object('ok', false, 'error', 'Invalid User ID or password.');
  END IF;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES ('User Login', v_user.user_name, v_user.user_id, 'Signed in successfully');

  RETURN jsonb_build_object(
    'ok', true,
    'user', jsonb_build_object(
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
    )
  );
END;
$$;

-- Distinct stock combinations for fast searchable & dependent dropdowns
-- Uses PL/pgSQL branching so PostgreSQL always hits the (upload_date) index directly (no OR / CROSS JOIN scan).
CREATE OR REPLACE FUNCTION public.get_stock_combinations(
  p_include_all_dates boolean DEFAULT false
)
RETURNS TABLE (
  allocated_order_wa text,
  physical_count text,
  physical_lot text,
  spinner text,
  stock_qty numeric(12,2),
  queued_qty numeric(12,2),
  max_qty numeric(12,2),
  upload_date date
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_active_date date;
BEGIN
  IF p_include_all_dates THEN
    RETURN QUERY
    WITH agg_stock AS (
      SELECT
        trim(s.allocated_order_wa) AS allocated_order_wa,
        trim(COALESCE(s.physical_count, '')) AS physical_count,
        trim(COALESCE(s.physical_lot, '')) AS physical_lot,
        trim(COALESCE(s.spinner, '')) AS spinner,
        SUM(COALESCE(s.stock_qty, 0))::numeric(12,2) AS stock_qty,
        MAX(s.upload_date) AS upload_date
      FROM public.stock_summary s
      GROUP BY 1, 2, 3, 4
    ),
    agg_queue AS (
      SELECT
        lower(trim(r.allocated_order_wa)) AS k_order,
        lower(trim(COALESCE(r.physical_count, ''))) AS k_count,
        lower(trim(COALESCE(r.physical_lot, ''))) AS k_lot,
        lower(trim(COALESCE(r.spinner, ''))) AS k_spinner,
        SUM(COALESCE(r.required_qty, 0))::numeric(12,2) AS queued_qty
      FROM public.requisitions r
      WHERE r.status IN ('Pending Approval', 'Approved')
      GROUP BY 1, 2, 3, 4
    )
    SELECT
      a.allocated_order_wa,
      a.physical_count,
      a.physical_lot,
      a.spinner,
      a.stock_qty,
      COALESCE(q.queued_qty, 0)::numeric(12,2) AS queued_qty,
      GREATEST(a.stock_qty - COALESCE(q.queued_qty, 0), 0)::numeric(12,2) AS max_qty,
      a.upload_date
    FROM agg_stock a
    LEFT JOIN agg_queue q
      ON lower(a.allocated_order_wa) = q.k_order
     AND lower(a.physical_count) = q.k_count
     AND lower(a.physical_lot) = q.k_lot
     AND lower(a.spinner) = q.k_spinner
    ORDER BY
      CASE WHEN lower(trim(a.allocated_order_wa)) IN ('(blank)', 'blank') THEN 1 ELSE 0 END,
      a.allocated_order_wa, a.physical_count, a.physical_lot, a.spinner;
  ELSE
    v_active_date := public.get_active_stock_date();

    RETURN QUERY
    WITH agg_stock AS (
      SELECT
        trim(s.allocated_order_wa) AS allocated_order_wa,
        trim(COALESCE(s.physical_count, '')) AS physical_count,
        trim(COALESCE(s.physical_lot, '')) AS physical_lot,
        trim(COALESCE(s.spinner, '')) AS spinner,
        SUM(COALESCE(s.stock_qty, 0))::numeric(12,2) AS stock_qty,
        MAX(s.upload_date) AS upload_date
      FROM public.stock_summary s
      WHERE s.upload_date = v_active_date
      GROUP BY 1, 2, 3, 4
    ),
    agg_queue AS (
      SELECT
        lower(trim(r.allocated_order_wa)) AS k_order,
        lower(trim(COALESCE(r.physical_count, ''))) AS k_count,
        lower(trim(COALESCE(r.physical_lot, ''))) AS k_lot,
        lower(trim(COALESCE(r.spinner, ''))) AS k_spinner,
        SUM(COALESCE(r.required_qty, 0))::numeric(12,2) AS queued_qty
      FROM public.requisitions r
      WHERE r.status IN ('Pending Approval', 'Approved')
      GROUP BY 1, 2, 3, 4
    )
    SELECT
      a.allocated_order_wa,
      a.physical_count,
      a.physical_lot,
      a.spinner,
      a.stock_qty,
      COALESCE(q.queued_qty, 0)::numeric(12,2) AS queued_qty,
      GREATEST(a.stock_qty - COALESCE(q.queued_qty, 0), 0)::numeric(12,2) AS max_qty,
      a.upload_date
    FROM agg_stock a
    LEFT JOIN agg_queue q
      ON lower(a.allocated_order_wa) = q.k_order
     AND lower(a.physical_count) = q.k_count
     AND lower(a.physical_lot) = q.k_lot
     AND lower(a.spinner) = q.k_spinner
    ORDER BY
      CASE WHEN lower(trim(a.allocated_order_wa)) IN ('(blank)', 'blank') THEN 1 ELSE 0 END,
      a.allocated_order_wa, a.physical_count, a.physical_lot, a.spinner;
  END IF;
END;
$$;

-- Single-row JSONB payload of stock combinations so Supabase PostgREST's default 1,000-row API cap
-- never truncates dropdown options (even on 300k+ row stock sheets).
-- Tuple format per item: [order, count, lot, spinner, stock_qty, queued_qty, upload_date]
CREATE OR REPLACE FUNCTION public.get_stock_combinations_json(
  p_include_all_dates boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_active_date date;
  v_rows jsonb := '[]'::jsonb;
  v_total bigint := 0;
  v_limit integer := 50000;
BEGIN
  IF p_include_all_dates THEN
    WITH agg_stock AS (
      SELECT
        trim(s.allocated_order_wa) AS allocated_order_wa,
        trim(COALESCE(s.physical_count, '')) AS physical_count,
        trim(COALESCE(s.physical_lot, '')) AS physical_lot,
        trim(COALESCE(s.spinner, '')) AS spinner,
        SUM(COALESCE(s.stock_qty, 0))::numeric(12,2) AS stock_qty,
        MAX(s.upload_date) AS upload_date
      FROM public.stock_summary s
      GROUP BY 1, 2, 3, 4
    ),
    agg_queue AS (
      SELECT
        lower(trim(r.allocated_order_wa)) AS k_order,
        lower(trim(COALESCE(r.physical_count, ''))) AS k_count,
        lower(trim(COALESCE(r.physical_lot, ''))) AS k_lot,
        lower(trim(COALESCE(r.spinner, ''))) AS k_spinner,
        SUM(COALESCE(r.required_qty, 0))::numeric(12,2) AS queued_qty
      FROM public.requisitions r
      WHERE r.status IN ('Pending Approval', 'Approved')
      GROUP BY 1, 2, 3, 4
    ),
    ordered AS (
      SELECT
        a.allocated_order_wa,
        a.physical_count,
        a.physical_lot,
        a.spinner,
        a.stock_qty,
        COALESCE(q.queued_qty, 0)::numeric(12,2) AS queued_qty,
        a.upload_date
      FROM agg_stock a
      LEFT JOIN agg_queue q
        ON lower(a.allocated_order_wa) = q.k_order
       AND lower(a.physical_count) = q.k_count
       AND lower(a.physical_lot) = q.k_lot
       AND lower(a.spinner) = q.k_spinner
      ORDER BY
        CASE WHEN lower(a.allocated_order_wa) IN ('(blank)', 'blank') THEN 1 ELSE 0 END,
        a.allocated_order_wa, a.physical_count, a.physical_lot, a.spinner
    )
    SELECT
      (SELECT count(*) FROM ordered),
      COALESCE(
        (SELECT jsonb_agg(jsonb_build_array(
          o.allocated_order_wa,
          o.physical_count,
          o.physical_lot,
          o.spinner,
          o.stock_qty,
          o.queued_qty,
          o.upload_date::text
        )) FROM (SELECT * FROM ordered LIMIT v_limit) o),
        '[]'::jsonb
      )
    INTO v_total, v_rows;

    RETURN jsonb_build_object(
      'active_date', public.get_active_stock_date(),
      'total_count', v_total,
      'truncated', v_total > v_limit,
      'rows', v_rows
    );
  ELSE
    v_active_date := public.get_active_stock_date();

    IF v_active_date IS NULL THEN
      RETURN jsonb_build_object(
        'active_date', NULL,
        'total_count', 0,
        'truncated', false,
        'rows', '[]'::jsonb
      );
    END IF;

    WITH agg_stock AS (
      SELECT
        trim(s.allocated_order_wa) AS allocated_order_wa,
        trim(COALESCE(s.physical_count, '')) AS physical_count,
        trim(COALESCE(s.physical_lot, '')) AS physical_lot,
        trim(COALESCE(s.spinner, '')) AS spinner,
        SUM(COALESCE(s.stock_qty, 0))::numeric(12,2) AS stock_qty,
        MAX(s.upload_date) AS upload_date
      FROM public.stock_summary s
      WHERE s.upload_date = v_active_date
      GROUP BY 1, 2, 3, 4
    ),
    agg_queue AS (
      SELECT
        lower(trim(r.allocated_order_wa)) AS k_order,
        lower(trim(COALESCE(r.physical_count, ''))) AS k_count,
        lower(trim(COALESCE(r.physical_lot, ''))) AS k_lot,
        lower(trim(COALESCE(r.spinner, ''))) AS k_spinner,
        SUM(COALESCE(r.required_qty, 0))::numeric(12,2) AS queued_qty
      FROM public.requisitions r
      WHERE r.status IN ('Pending Approval', 'Approved')
      GROUP BY 1, 2, 3, 4
    ),
    ordered AS (
      SELECT
        a.allocated_order_wa,
        a.physical_count,
        a.physical_lot,
        a.spinner,
        a.stock_qty,
        COALESCE(q.queued_qty, 0)::numeric(12,2) AS queued_qty,
        a.upload_date
      FROM agg_stock a
      LEFT JOIN agg_queue q
        ON lower(a.allocated_order_wa) = q.k_order
       AND lower(a.physical_count) = q.k_count
       AND lower(a.physical_lot) = q.k_lot
       AND lower(a.spinner) = q.k_spinner
      ORDER BY
        CASE WHEN lower(a.allocated_order_wa) IN ('(blank)', 'blank') THEN 1 ELSE 0 END,
        a.allocated_order_wa, a.physical_count, a.physical_lot, a.spinner
    )
    SELECT
      (SELECT count(*) FROM ordered),
      COALESCE(
        (SELECT jsonb_agg(jsonb_build_array(
          o.allocated_order_wa,
          o.physical_count,
          o.physical_lot,
          o.spinner,
          o.stock_qty,
          o.queued_qty,
          o.upload_date::text
        )) FROM (SELECT * FROM ordered LIMIT v_limit) o),
        '[]'::jsonb
      )
    INTO v_total, v_rows;

    RETURN jsonb_build_object(
      'active_date', v_active_date,
      'total_count', v_total,
      'truncated', v_total > v_limit,
      'rows', v_rows
    );
  END IF;
END;
$$;

-- Ultra-lightweight Tier 1 dropdown index (orders, counts, spinners only — ~25 KB even on 368k+ rows)
CREATE OR REPLACE FUNCTION public.get_stock_distinct_orders_json(
  p_include_all_dates boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_active_date date;
  v_orders jsonb := '[]'::jsonb;
  v_counts jsonb := '[]'::jsonb;
  v_spinners jsonb := '[]'::jsonb;
BEGIN
  IF p_include_all_dates THEN
    v_active_date := public.get_active_stock_date();

    SELECT COALESCE(jsonb_agg(t.val ORDER BY t.is_blank, t.sort_key), '[]'::jsonb)
      INTO v_orders
    FROM (
      SELECT DISTINCT
        trim(s.allocated_order_wa) AS val,
        CASE WHEN lower(trim(s.allocated_order_wa)) IN ('(blank)', 'blank') THEN 1 ELSE 0 END AS is_blank,
        lower(trim(s.allocated_order_wa)) AS sort_key
      FROM public.stock_summary s
      WHERE trim(COALESCE(s.allocated_order_wa, '')) <> ''
    ) t;

    SELECT COALESCE(jsonb_agg(t.val ORDER BY t.sort_key), '[]'::jsonb)
      INTO v_counts
    FROM (
      SELECT DISTINCT
        trim(s.physical_count) AS val,
        lower(trim(s.physical_count)) AS sort_key
      FROM public.stock_summary s
      WHERE trim(COALESCE(s.physical_count, '')) <> ''
    ) t;

    SELECT COALESCE(jsonb_agg(t.val ORDER BY t.sort_key), '[]'::jsonb)
      INTO v_spinners
    FROM (
      SELECT DISTINCT
        trim(s.spinner) AS val,
        lower(trim(s.spinner)) AS sort_key
      FROM public.stock_summary s
      WHERE trim(COALESCE(s.spinner, '')) <> ''
    ) t;
  ELSE
    v_active_date := public.get_active_stock_date();
    IF v_active_date IS NULL THEN
      RETURN jsonb_build_object(
        'active_date', NULL,
        'orders', '[]'::jsonb,
        'counts', '[]'::jsonb,
        'spinners', '[]'::jsonb
      );
    END IF;

    SELECT COALESCE(jsonb_agg(t.val ORDER BY t.is_blank, t.sort_key), '[]'::jsonb)
      INTO v_orders
    FROM (
      SELECT DISTINCT
        trim(s.allocated_order_wa) AS val,
        CASE WHEN lower(trim(s.allocated_order_wa)) IN ('(blank)', 'blank') THEN 1 ELSE 0 END AS is_blank,
        lower(trim(s.allocated_order_wa)) AS sort_key
      FROM public.stock_summary s
      WHERE s.upload_date = v_active_date
        AND trim(COALESCE(s.allocated_order_wa, '')) <> ''
    ) t;

    SELECT COALESCE(jsonb_agg(t.val ORDER BY t.sort_key), '[]'::jsonb)
      INTO v_counts
    FROM (
      SELECT DISTINCT
        trim(s.physical_count) AS val,
        lower(trim(s.physical_count)) AS sort_key
      FROM public.stock_summary s
      WHERE s.upload_date = v_active_date
        AND trim(COALESCE(s.physical_count, '')) <> ''
    ) t;

    SELECT COALESCE(jsonb_agg(t.val ORDER BY t.sort_key), '[]'::jsonb)
      INTO v_spinners
    FROM (
      SELECT DISTINCT
        trim(s.spinner) AS val,
        lower(trim(s.spinner)) AS sort_key
      FROM public.stock_summary s
      WHERE s.upload_date = v_active_date
        AND trim(COALESCE(s.spinner, '')) <> ''
    ) t;
  END IF;

  RETURN jsonb_build_object(
    'active_date', v_active_date,
    'orders', v_orders,
    'counts', v_counts,
    'spinners', v_spinners
  );
END;
$$;

-- Tier 2 on-demand per-order lookup (hits idx_stock_summary_date_order in <5 ms, returns <2 KB typically)
-- Tuple format per item: [order, count, lot, spinner, stock_qty, queued_qty, upload_date]
CREATE OR REPLACE FUNCTION public.get_stock_combinations_for_order(
  p_order text,
  p_include_all_dates boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_order text := trim(COALESCE(p_order, ''));
  v_active_date date;
  v_rows jsonb := '[]'::jsonb;
BEGIN
  IF v_order = '' THEN
    RETURN jsonb_build_object('active_date', public.get_active_stock_date(), 'rows', '[]'::jsonb);
  END IF;

  IF p_include_all_dates THEN
    v_active_date := public.get_active_stock_date();

    WITH agg_stock AS (
      SELECT
        trim(s.allocated_order_wa) AS allocated_order_wa,
        trim(COALESCE(s.physical_count, '')) AS physical_count,
        trim(COALESCE(s.physical_lot, '')) AS physical_lot,
        trim(COALESCE(s.spinner, '')) AS spinner,
        SUM(COALESCE(s.stock_qty, 0))::numeric(12,2) AS stock_qty,
        MAX(s.upload_date) AS upload_date
      FROM public.stock_summary s
      WHERE lower(trim(s.allocated_order_wa)) = lower(v_order)
      GROUP BY 1, 2, 3, 4
    ),
    agg_queue AS (
      SELECT
        lower(trim(r.allocated_order_wa)) AS k_order,
        lower(trim(COALESCE(r.physical_count, ''))) AS k_count,
        lower(trim(COALESCE(r.physical_lot, ''))) AS k_lot,
        lower(trim(COALESCE(r.spinner, ''))) AS k_spinner,
        SUM(COALESCE(r.required_qty, 0))::numeric(12,2) AS queued_qty
      FROM public.requisitions r
      WHERE r.status IN ('Pending Approval', 'Approved')
        AND lower(trim(r.allocated_order_wa)) = lower(v_order)
      GROUP BY 1, 2, 3, 4
    )
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_array(
          a.allocated_order_wa,
          a.physical_count,
          a.physical_lot,
          a.spinner,
          a.stock_qty,
          COALESCE(q.queued_qty, 0)::numeric(12,2),
          a.upload_date::text
        )
        ORDER BY a.physical_count, a.physical_lot, a.spinner
      ),
      '[]'::jsonb
    )
      INTO v_rows
    FROM agg_stock a
    LEFT JOIN agg_queue q
      ON lower(a.allocated_order_wa) = q.k_order
     AND lower(a.physical_count) = q.k_count
     AND lower(a.physical_lot) = q.k_lot
     AND lower(a.spinner) = q.k_spinner;
  ELSE
    v_active_date := public.get_active_stock_date();
    IF v_active_date IS NULL THEN
      RETURN jsonb_build_object('active_date', NULL, 'rows', '[]'::jsonb);
    END IF;

    WITH agg_stock AS (
      SELECT
        trim(s.allocated_order_wa) AS allocated_order_wa,
        trim(COALESCE(s.physical_count, '')) AS physical_count,
        trim(COALESCE(s.physical_lot, '')) AS physical_lot,
        trim(COALESCE(s.spinner, '')) AS spinner,
        SUM(COALESCE(s.stock_qty, 0))::numeric(12,2) AS stock_qty,
        MAX(s.upload_date) AS upload_date
      FROM public.stock_summary s
      WHERE s.upload_date = v_active_date
        AND lower(trim(s.allocated_order_wa)) = lower(v_order)
      GROUP BY 1, 2, 3, 4
    ),
    agg_queue AS (
      SELECT
        lower(trim(r.allocated_order_wa)) AS k_order,
        lower(trim(COALESCE(r.physical_count, ''))) AS k_count,
        lower(trim(COALESCE(r.physical_lot, ''))) AS k_lot,
        lower(trim(COALESCE(r.spinner, ''))) AS k_spinner,
        SUM(COALESCE(r.required_qty, 0))::numeric(12,2) AS queued_qty
      FROM public.requisitions r
      WHERE r.status IN ('Pending Approval', 'Approved')
        AND lower(trim(r.allocated_order_wa)) = lower(v_order)
      GROUP BY 1, 2, 3, 4
    )
    SELECT COALESCE(
      jsonb_agg(
        jsonb_build_array(
          a.allocated_order_wa,
          a.physical_count,
          a.physical_lot,
          a.spinner,
          a.stock_qty,
          COALESCE(q.queued_qty, 0)::numeric(12,2),
          a.upload_date::text
        )
        ORDER BY a.physical_count, a.physical_lot, a.spinner
      ),
      '[]'::jsonb
    )
      INTO v_rows
    FROM agg_stock a
    LEFT JOIN agg_queue q
      ON lower(a.allocated_order_wa) = q.k_order
     AND lower(a.physical_count) = q.k_count
     AND lower(a.physical_lot) = q.k_lot
     AND lower(a.spinner) = q.k_spinner;
  END IF;

  RETURN jsonb_build_object(
    'active_date', v_active_date,
    'rows', v_rows
  );
END;
$$;

-- =============================================================================
-- 4. ATOMIC TRANSACTIONAL RPC FUNCTIONS (ROW-LEVEL LOCKING)
-- =============================================================================

-- 4A. Submit Requisition (locks stock rows + serializes concurrent bookings)
CREATE OR REPLACE FUNCTION public.submit_requisition(
  p_requester_name text,
  p_assigned_unit text,
  p_allocated_order_wa text,
  p_fabric_type text,
  p_physical_count text,
  p_physical_lot text,
  p_spinner text,
  p_required_qty numeric,
  p_notes text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_today date := public.dhaka_today();
  v_active_date date;
  v_order text := trim(COALESCE(p_allocated_order_wa, ''));
  v_fabric text := trim(COALESCE(p_fabric_type, ''));
  v_count text := trim(COALESCE(p_physical_count, ''));
  v_lot text := trim(COALESCE(p_physical_lot, ''));
  v_spinner text := trim(COALESCE(p_spinner, ''));
  v_qty numeric(12,2) := round(COALESCE(p_required_qty, 0)::numeric, 2);
  v_stock_qty numeric(12,2) := 0;
  v_queued_qty numeric(12,2) := 0;
  v_max_qty numeric(12,2) := 0;
  v_row_count integer := 0;
  v_prefix text;
  v_seq integer;
  v_challan_no text;
  v_inserted public.requisitions%ROWTYPE;
BEGIN
  IF v_order = '' OR v_count = '' OR v_lot = '' OR v_spinner = '' THEN
    RAISE EXCEPTION 'Order Number, Yarn Count, Yarn Lot, and Spinner are required.';
  END IF;

  IF v_fabric = '' THEN
    RAISE EXCEPTION 'Fabric Type is required.';
  END IF;

  IF v_qty <= 0 THEN
    RAISE EXCEPTION 'Required Qty must be greater than 0.';
  END IF;

  -- Transaction-scoped lock per stock key to prevent concurrent over-booking
  PERFORM pg_advisory_xact_lock(
    hashtext('yr_stock_' || lower(v_order) || '|' || lower(v_count) || '|' || lower(v_lot) || '|' || lower(v_spinner))
  );

  -- Determine active stock date (today in Asia/Dhaka, or latest uploaded date)
  IF EXISTS (SELECT 1 FROM public.stock_summary WHERE upload_date = v_today) THEN
    v_active_date := v_today;
  ELSE
    SELECT max(upload_date) INTO v_active_date FROM public.stock_summary;
  END IF;

  IF v_active_date IS NULL THEN
    RAISE EXCEPTION 'No stock summary data found. Please upload daily yarn stock first.';
  END IF;

  -- Row-level lock matching stock_summary rows
  PERFORM 1
  FROM public.stock_summary
  WHERE upload_date = v_active_date
    AND lower(trim(allocated_order_wa)) = lower(v_order)
    AND lower(trim(COALESCE(physical_count, ''))) = lower(v_count)
    AND lower(trim(COALESCE(physical_lot, ''))) = lower(v_lot)
    AND lower(trim(COALESCE(spinner, ''))) = lower(v_spinner)
  FOR UPDATE;

  SELECT COUNT(*), COALESCE(SUM(stock_qty), 0)::numeric(12,2)
    INTO v_row_count, v_stock_qty
  FROM public.stock_summary
  WHERE upload_date = v_active_date
    AND lower(trim(allocated_order_wa)) = lower(v_order)
    AND lower(trim(COALESCE(physical_count, ''))) = lower(v_count)
    AND lower(trim(COALESCE(physical_lot, ''))) = lower(v_lot)
    AND lower(trim(COALESCE(spinner, ''))) = lower(v_spinner);

  IF v_row_count = 0 THEN
    RAISE EXCEPTION 'Selected yarn lot not found on active stock date (%).', v_active_date;
  END IF;

  -- Active queued quantity (Pending Approval + Approved)
  SELECT COALESCE(SUM(required_qty), 0)::numeric(12,2)
    INTO v_queued_qty
  FROM public.requisitions
  WHERE status IN ('Pending Approval', 'Approved')
    AND lower(trim(allocated_order_wa)) = lower(v_order)
    AND lower(trim(COALESCE(physical_count, ''))) = lower(v_count)
    AND lower(trim(COALESCE(physical_lot, ''))) = lower(v_lot)
    AND lower(trim(COALESCE(spinner, ''))) = lower(v_spinner);

  v_max_qty := GREATEST(v_stock_qty - v_queued_qty, 0);

  IF v_qty > v_max_qty THEN
    RAISE EXCEPTION 'Required Qty (%) exceeds available Max Qty (%). Stock: %, Queued: %.',
      v_qty, v_max_qty, v_stock_qty, v_queued_qty;
  END IF;

  -- Serialize challan number generation for today
  PERFORM pg_advisory_xact_lock(hashtext('yr_chl_seq_' || to_char(v_today, 'YYYYMMDD')));

  v_prefix := to_char(v_today, 'YYYYMMDD') || '-';
  SELECT COALESCE(MAX(NULLIF(regexp_replace(challan_no, '^(CHL-)?' || v_prefix, ''), '')::integer), 0) + 1
    INTO v_seq
  FROM public.requisitions
  WHERE challan_no LIKE v_prefix || '%'
     OR challan_no LIKE 'CHL-' || v_prefix || '%';

  v_challan_no := v_prefix || lpad(v_seq::text, 3, '0');

  INSERT INTO public.requisitions (
    challan_no,
    created_date,
    requester_name,
    assigned_unit,
    allocated_order_wa,
    fabric_type,
    physical_count,
    physical_lot,
    spinner,
    required_qty,
    issued_qty,
    status,
    notes
  ) VALUES (
    v_challan_no,
    v_today,
    trim(COALESCE(p_requester_name, 'Unknown')),
    trim(COALESCE(p_assigned_unit, '')),
    v_order,
    v_fabric,
    v_count,
    v_lot,
    v_spinner,
    v_qty,
    0,
    'Pending Approval',
    trim(COALESCE(p_notes, ''))
  )
  RETURNING * INTO v_inserted;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'Requisition Submitted',
    trim(COALESCE(p_requester_name, 'Unknown')),
    v_challan_no,
    format('Order: %s | Count: %s | Lot: %s | Spinner: %s | Qty: %s (Stock %s, Queued %s)',
      v_order, v_count, v_lot, v_spinner, v_qty, v_stock_qty, v_queued_qty)
  );

  RETURN jsonb_build_object(
    'requisition', to_jsonb(v_inserted),
    'active_stock_date', v_active_date,
    'stock_qty', v_stock_qty,
    'queued_qty', v_queued_qty + v_qty,
    'remaining_max_qty', GREATEST(v_stock_qty - (v_queued_qty + v_qty), 0)
  );
END;
$$;

-- 4B. Approve Requisition (allows editing required_qty, re-validates against other queued)
DROP FUNCTION IF EXISTS public.approve_requisition(text, text, numeric, text);
CREATE OR REPLACE FUNCTION public.approve_requisition(
  p_challan_no text,
  p_approver_name text,
  p_new_qty numeric DEFAULT NULL,
  p_note text DEFAULT '',
  p_id bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_today date := public.dhaka_today();
  v_active_date date;
  v_req public.requisitions%ROWTYPE;
  v_target_qty numeric(12,2);
  v_stock_qty numeric(12,2) := 0;
  v_other_queued numeric(12,2) := 0;
  v_max_qty numeric(12,2) := 0;
  v_note_clean text := trim(COALESCE(p_note, ''));
  v_combined_notes text;
  v_updated public.requisitions%ROWTYPE;
BEGIN
  IF p_id IS NOT NULL THEN
    SELECT * INTO v_req
    FROM public.requisitions
    WHERE id = p_id
    FOR UPDATE;
  ELSE
    SELECT * INTO v_req
    FROM public.requisitions
    WHERE challan_no = trim(p_challan_no)
    ORDER BY line_no ASC, id ASC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Requisition % not found.', p_challan_no;
  END IF;

  IF v_req.status <> 'Pending Approval' THEN
    RAISE EXCEPTION 'Only Pending Approval requisitions can be approved (current status: %).', v_req.status;
  END IF;

  v_target_qty := round(COALESCE(p_new_qty, v_req.required_qty)::numeric, 2);
  IF v_target_qty <= 0 THEN
    RAISE EXCEPTION 'Approved Required Qty must be greater than 0.';
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('yr_stock_' || lower(trim(v_req.allocated_order_wa)) || '|' ||
             lower(trim(v_req.physical_count)) || '|' ||
             lower(trim(v_req.physical_lot)) || '|' ||
             lower(trim(v_req.spinner)))
  );

  IF EXISTS (SELECT 1 FROM public.stock_summary WHERE upload_date = v_today) THEN
    v_active_date := v_today;
  ELSE
    SELECT max(upload_date) INTO v_active_date FROM public.stock_summary;
  END IF;

  IF v_active_date IS NULL THEN
    RAISE EXCEPTION 'No stock summary data found to validate approval.';
  END IF;

  PERFORM 1
  FROM public.stock_summary
  WHERE upload_date = v_active_date
    AND lower(trim(allocated_order_wa)) = lower(trim(v_req.allocated_order_wa))
    AND lower(trim(COALESCE(physical_count, ''))) = lower(trim(v_req.physical_count))
    AND lower(trim(COALESCE(physical_lot, ''))) = lower(trim(v_req.physical_lot))
    AND lower(trim(COALESCE(spinner, ''))) = lower(trim(v_req.spinner))
  FOR UPDATE;

  SELECT COALESCE(SUM(stock_qty), 0)::numeric(12,2)
    INTO v_stock_qty
  FROM public.stock_summary
  WHERE upload_date = v_active_date
    AND lower(trim(allocated_order_wa)) = lower(trim(v_req.allocated_order_wa))
    AND lower(trim(COALESCE(physical_count, ''))) = lower(trim(v_req.physical_count))
    AND lower(trim(COALESCE(physical_lot, ''))) = lower(trim(v_req.physical_lot))
    AND lower(trim(COALESCE(spinner, ''))) = lower(trim(v_req.spinner));

  SELECT COALESCE(SUM(required_qty), 0)::numeric(12,2)
    INTO v_other_queued
  FROM public.requisitions
  WHERE id <> v_req.id
    AND status IN ('Pending Approval', 'Approved')
    AND lower(trim(allocated_order_wa)) = lower(trim(v_req.allocated_order_wa))
    AND lower(trim(COALESCE(physical_count, ''))) = lower(trim(v_req.physical_count))
    AND lower(trim(COALESCE(physical_lot, ''))) = lower(trim(v_req.physical_lot))
    AND lower(trim(COALESCE(spinner, ''))) = lower(trim(v_req.spinner));

  v_max_qty := GREATEST(v_stock_qty - v_other_queued, 0);

  IF v_target_qty > v_max_qty THEN
    RAISE EXCEPTION 'Cannot approve Qty (%). Max available excluding this challan is % (Stock: %, Other Queued: %).',
      v_target_qty, v_max_qty, v_stock_qty, v_other_queued;
  END IF;

  IF v_note_clean <> '' THEN
    v_combined_notes := CASE
      WHEN COALESCE(trim(v_req.notes), '') = '' THEN '[Approver] ' || v_note_clean
      ELSE trim(v_req.notes) || E'\n[Approver] ' || v_note_clean
    END;
  ELSE
    v_combined_notes := v_req.notes;
  END IF;

  UPDATE public.requisitions
  SET
    required_qty = v_target_qty,
    status = 'Approved',
    approved_by = trim(COALESCE(p_approver_name, 'Approver')),
    notes = v_combined_notes
  WHERE id = v_req.id
  RETURNING * INTO v_updated;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'Requisition Approved',
    trim(COALESCE(p_approver_name, 'Approver')),
    v_req.challan_no,
    format('Approved Qty: %s (Prev: %s) | Stock: %s | Other Queued: %s%s',
      v_target_qty, v_req.required_qty, v_stock_qty, v_other_queued,
      CASE WHEN v_note_clean <> '' THEN ' | Note: ' || v_note_clean ELSE '' END)
  );

  RETURN jsonb_build_object(
    'requisition', to_jsonb(v_updated),
    'stock_qty', v_stock_qty,
    'other_queued_qty', v_other_queued
  );
END;
$$;

-- 4C. Reject Requisition (atomic helper)
DROP FUNCTION IF EXISTS public.reject_requisition(text, text, text);
CREATE OR REPLACE FUNCTION public.reject_requisition(
  p_challan_no text,
  p_approver_name text,
  p_note text DEFAULT '',
  p_id bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_req public.requisitions%ROWTYPE;
  v_note_clean text := trim(COALESCE(p_note, ''));
  v_combined_notes text;
  v_updated public.requisitions%ROWTYPE;
BEGIN
  IF p_id IS NOT NULL THEN
    SELECT * INTO v_req
    FROM public.requisitions
    WHERE id = p_id
    FOR UPDATE;
  ELSE
    SELECT * INTO v_req
    FROM public.requisitions
    WHERE challan_no = trim(p_challan_no)
    ORDER BY line_no ASC, id ASC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Requisition % not found.', p_challan_no;
  END IF;

  IF v_req.status NOT IN ('Pending Approval', 'Approved') THEN
    RAISE EXCEPTION 'Cannot reject a requisition with status %.', v_req.status;
  END IF;

  IF v_note_clean <> '' THEN
    v_combined_notes := CASE
      WHEN COALESCE(trim(v_req.notes), '') = '' THEN '[Rejected] ' || v_note_clean
      ELSE trim(v_req.notes) || E'\n[Rejected] ' || v_note_clean
    END;
  ELSE
    v_combined_notes := v_req.notes;
  END IF;

  UPDATE public.requisitions
  SET
    status = 'Rejected',
    approved_by = trim(COALESCE(p_approver_name, 'Approver')),
    notes = v_combined_notes
  WHERE id = v_req.id
  RETURNING * INTO v_updated;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'Requisition Rejected',
    trim(COALESCE(p_approver_name, 'Approver')),
    v_req.challan_no,
    format('Previous Status: %s%s', v_req.status,
      CASE WHEN v_note_clean <> '' THEN ' | Reason: ' || v_note_clean ELSE '' END)
  );

  RETURN jsonb_build_object('requisition', to_jsonb(v_updated));
END;
$$;

-- 4D. Issue From Store (deducts from latest matching stock_summary row regardless of upload_date, tracks excess_issue)
DROP FUNCTION IF EXISTS public.issue_from_store(text, text, numeric, text);
CREATE OR REPLACE FUNCTION public.issue_from_store(
  p_challan_no text,
  p_store_user text,
  p_issued_qty numeric,
  p_note text DEFAULT '',
  p_id bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_today date := public.dhaka_today();
  v_req public.requisitions%ROWTYPE;
  v_stock public.stock_summary%ROWTYPE;
  v_issued numeric(12,2) := round(COALESCE(p_issued_qty, 0)::numeric, 2);
  v_excess numeric(12,2) := 0;
  v_note_clean text := trim(COALESCE(p_note, ''));
  v_combined_notes text;
  v_updated public.requisitions%ROWTYPE;
BEGIN
  IF v_issued <= 0 THEN
    RAISE EXCEPTION 'Issued Qty must be greater than 0.';
  END IF;

  IF p_id IS NOT NULL THEN
    SELECT * INTO v_req
    FROM public.requisitions
    WHERE id = p_id
    FOR UPDATE;
  ELSE
    SELECT * INTO v_req
    FROM public.requisitions
    WHERE challan_no = trim(p_challan_no)
    ORDER BY line_no ASC, id ASC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Requisition % not found.', p_challan_no;
  END IF;

  IF v_req.status <> 'Approved' THEN
    RAISE EXCEPTION 'Only Approved requisitions can be issued from store (current status: %).', v_req.status;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('yr_stock_' || lower(trim(v_req.allocated_order_wa)) || '|' ||
             lower(trim(v_req.physical_count)) || '|' ||
             lower(trim(v_req.physical_lot)) || '|' ||
             lower(trim(v_req.spinner)))
  );

  -- Lock the latest matching stock_summary row regardless of upload_date
  SELECT * INTO v_stock
  FROM public.stock_summary
  WHERE lower(trim(allocated_order_wa)) = lower(trim(v_req.allocated_order_wa))
    AND lower(trim(COALESCE(physical_count, ''))) = lower(trim(v_req.physical_count))
    AND lower(trim(COALESCE(physical_lot, ''))) = lower(trim(v_req.physical_lot))
    AND lower(trim(COALESCE(spinner, ''))) = lower(trim(v_req.spinner))
  ORDER BY upload_date DESC, stock_qty DESC, id ASC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No stock_summary row found matching Order %, Count %, Lot %, Spinner %.',
      v_req.allocated_order_wa, v_req.physical_count, v_req.physical_lot, v_req.spinner;
  END IF;

  v_excess := GREATEST(v_issued - v_req.required_qty, 0);

  UPDATE public.stock_summary
  SET
    stock_qty = COALESCE(stock_qty, 0) - v_issued,
    issued_qty = COALESCE(issued_qty, 0) + v_issued,
    excess_issue = COALESCE(excess_issue, 0) + v_excess
  WHERE id = v_stock.id;

  IF v_note_clean <> '' THEN
    v_combined_notes := CASE
      WHEN COALESCE(trim(v_req.notes), '') = '' THEN '[Store] ' || v_note_clean
      ELSE trim(v_req.notes) || E'\n[Store] ' || v_note_clean
    END;
  ELSE
    v_combined_notes := v_req.notes;
  END IF;

  UPDATE public.requisitions
  SET
    status = 'Issued',
    issued_qty = v_issued,
    issued_by = trim(COALESCE(p_store_user, 'Store')),
    issued_date = v_today,
    notes = v_combined_notes
  WHERE id = v_req.id
  RETURNING * INTO v_updated;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'Yarn Issued',
    trim(COALESCE(p_store_user, 'Store')),
    v_req.challan_no,
    format('Issued Qty: %s (Req: %s, Excess: %s) deducted from %s stock row #%s%s',
      v_issued, v_req.required_qty, v_excess, v_stock.upload_date, v_stock.id,
      CASE WHEN v_note_clean <> '' THEN ' | Note: ' || v_note_clean ELSE '' END)
  );

  RETURN jsonb_build_object(
    'requisition', to_jsonb(v_updated),
    'stock_summary_id', v_stock.id,
    'stock_date', v_stock.upload_date,
    'excess_issue_added', v_excess,
    'new_stock_qty', COALESCE(v_stock.stock_qty, 0) - v_issued
  );
END;
$$;

-- 4E. Submit Return Entry (atomic RTN-YYYYMMDD-001 generation)
CREATE OR REPLACE FUNCTION public.submit_return(
  p_returned_by text,
  p_assigned_unit text,
  p_allocated_order_wa text,
  p_fabric_type text,
  p_physical_count text,
  p_physical_lot text,
  p_spinner text,
  p_return_qty numeric,
  p_reason text,
  p_notes text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_today date := public.dhaka_today();
  v_qty numeric(12,2) := round(COALESCE(p_return_qty, 0)::numeric, 2);
  v_prefix text;
  v_seq integer;
  v_return_no text;
  v_inserted public.returns%ROWTYPE;
BEGIN
  IF trim(COALESCE(p_allocated_order_wa, '')) = ''
     OR trim(COALESCE(p_physical_count, '')) = ''
     OR trim(COALESCE(p_physical_lot, '')) = ''
     OR trim(COALESCE(p_spinner, '')) = '' THEN
    RAISE EXCEPTION 'Order Number, Yarn Count, Yarn Lot, and Spinner are required.';
  END IF;

  IF trim(COALESCE(p_fabric_type, '')) = '' THEN
    RAISE EXCEPTION 'Fabric Type is required.';
  END IF;

  IF v_qty <= 0 THEN
    RAISE EXCEPTION 'Return Qty must be greater than 0.';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('yr_rtn_seq_' || to_char(v_today, 'YYYYMMDD')));

  v_prefix := 'RTN-' || to_char(v_today, 'YYYYMMDD') || '-';
  SELECT COALESCE(MAX(NULLIF(regexp_replace(return_no, '^' || v_prefix, ''), '')::integer), 0) + 1
    INTO v_seq
  FROM public.returns
  WHERE return_no LIKE v_prefix || '%';

  v_return_no := v_prefix || lpad(v_seq::text, 3, '0');

  INSERT INTO public.returns (
    return_no,
    return_date,
    returned_by,
    assigned_unit,
    allocated_order_wa,
    fabric_type,
    physical_count,
    physical_lot,
    spinner,
    return_qty,
    received_qty,
    reason,
    status,
    notes
  ) VALUES (
    v_return_no,
    v_today,
    trim(COALESCE(p_returned_by, 'Unknown')),
    trim(COALESCE(p_assigned_unit, '')),
    trim(p_allocated_order_wa),
    trim(p_fabric_type),
    trim(p_physical_count),
    trim(p_physical_lot),
    trim(p_spinner),
    v_qty,
    0,
    trim(COALESCE(p_reason, 'Excess Yarn Return')),
    'Pending Receipt',
    trim(COALESCE(p_notes, ''))
  )
  RETURNING * INTO v_inserted;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'Return Logged',
    trim(COALESCE(p_returned_by, 'Unknown')),
    v_return_no,
    format('Order: %s | Count: %s | Lot: %s | Spinner: %s | Qty: %s | Reason: %s',
      trim(p_allocated_order_wa), trim(p_physical_count), trim(p_physical_lot), trim(p_spinner), v_qty, trim(COALESCE(p_reason, '')))
  );

  RETURN jsonb_build_object('return_entry', to_jsonb(v_inserted));
END;
$$;

-- 4F. Confirm Return Received (adds received_qty back to TODAY's stock_summary row)
DROP FUNCTION IF EXISTS public.confirm_return_received(text, text, numeric, text);
CREATE OR REPLACE FUNCTION public.confirm_return_received(
  p_return_no text,
  p_receiver_name text,
  p_received_qty numeric,
  p_note text DEFAULT '',
  p_id bigint DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_today date := public.dhaka_today();
  v_rtn public.returns%ROWTYPE;
  v_stock public.stock_summary%ROWTYPE;
  v_received numeric(12,2) := round(COALESCE(p_received_qty, 0)::numeric, 2);
  v_note_clean text := trim(COALESCE(p_note, ''));
  v_combined_notes text;
  v_stock_id bigint;
  v_created_new boolean := false;
  v_updated public.returns%ROWTYPE;
BEGIN
  IF v_received <= 0 THEN
    RAISE EXCEPTION 'Received Qty must be greater than 0.';
  END IF;

  IF p_id IS NOT NULL THEN
    SELECT * INTO v_rtn
    FROM public.returns
    WHERE id = p_id
    FOR UPDATE;
  ELSE
    SELECT * INTO v_rtn
    FROM public.returns
    WHERE return_no = trim(p_return_no)
    ORDER BY line_no ASC, id ASC
    LIMIT 1
    FOR UPDATE;
  END IF;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Return entry % not found.', p_return_no;
  END IF;

  IF v_rtn.status <> 'Pending Receipt' THEN
    RAISE EXCEPTION 'Return % is already marked as %.', p_return_no, v_rtn.status;
  END IF;

  PERFORM pg_advisory_xact_lock(
    hashtext('yr_stock_' || lower(trim(v_rtn.allocated_order_wa)) || '|' ||
             lower(trim(v_rtn.physical_count)) || '|' ||
             lower(trim(v_rtn.physical_lot)) || '|' ||
             lower(trim(v_rtn.spinner)))
  );

  -- Lock today's stock_summary row; if none exists yet for this yarn key, create one on today's date
  SELECT * INTO v_stock
  FROM public.stock_summary
  WHERE upload_date = v_today
    AND lower(trim(allocated_order_wa)) = lower(trim(v_rtn.allocated_order_wa))
    AND lower(trim(COALESCE(physical_count, ''))) = lower(trim(v_rtn.physical_count))
    AND lower(trim(COALESCE(physical_lot, ''))) = lower(trim(v_rtn.physical_lot))
    AND lower(trim(COALESCE(spinner, ''))) = lower(trim(v_rtn.spinner))
  ORDER BY id ASC
  LIMIT 1
  FOR UPDATE;

  IF FOUND THEN
    UPDATE public.stock_summary
    SET
      stock_qty = COALESCE(stock_qty, 0) + v_received,
      return_received_qty = COALESCE(return_received_qty, 0) + v_received,
      issued_qty = GREATEST(0, COALESCE(issued_qty, 0) - v_received)
    WHERE id = v_stock.id;
    v_stock_id := v_stock.id;
  ELSE
    INSERT INTO public.stock_summary (
      upload_date,
      allocated_order_wa,
      spinner,
      physical_lot,
      physical_count,
      order_status,
      shipment_closed,
      issued_qty,
      excess_issue,
      return_received_qty,
      net_received_qty,
      stock_qty
    ) VALUES (
      v_today,
      v_rtn.allocated_order_wa,
      v_rtn.spinner,
      v_rtn.physical_lot,
      v_rtn.physical_count,
      '',
      '',
      0,
      0,
      v_received,
      0,
      v_received
    )
    RETURNING id INTO v_stock_id;
    v_created_new := true;
  END IF;

  IF v_note_clean <> '' THEN
    v_combined_notes := CASE
      WHEN COALESCE(trim(v_rtn.notes), '') = '' THEN '[Received] ' || v_note_clean
      ELSE trim(v_rtn.notes) || E'\n[Received] ' || v_note_clean
    END;
  ELSE
    v_combined_notes := v_rtn.notes;
  END IF;

  UPDATE public.returns
  SET
    status = 'Received',
    received_qty = v_received,
    received_by = trim(COALESCE(p_receiver_name, 'Store')),
    received_date = v_today,
    notes = v_combined_notes
  WHERE id = v_rtn.id
  RETURNING * INTO v_updated;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'Return Received',
    trim(COALESCE(p_receiver_name, 'Store')),
    v_rtn.return_no,
    format('Received Qty: %s added to %s stock row #%s%s%s',
      v_received, v_today, v_stock_id,
      CASE WHEN v_created_new THEN ' (created row)' ELSE '' END,
      CASE WHEN v_note_clean <> '' THEN ' | Note: ' || v_note_clean ELSE '' END)
  );

  RETURN jsonb_build_object(
    'return_entry', to_jsonb(v_updated),
    'stock_summary_id', v_stock_id,
    'stock_date', v_today,
    'created_new_stock_row', v_created_new
  );
END;
$$;

-- 4F-2. Batch Submit Requisition (1 to 10 order lines under ONE single Challan Number, atomic transaction)
CREATE OR REPLACE FUNCTION public.submit_requisition_batch(
  p_requester_name text,
  p_assigned_unit text,
  p_items jsonb,
  p_notes text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_today date := public.dhaka_today();
  v_active_date date;
  v_item_count integer := 0;
  v_prefix text;
  v_seq integer;
  v_challan_no text;
  v_item jsonb;
  v_line_no integer := 0;
  v_order text;
  v_fabric text;
  v_count text;
  v_lot text;
  v_spinner text;
  v_qty numeric(12,2);
  v_line_note text;
  v_combined_note text;
  v_header_note text := trim(COALESCE(p_notes, ''));
  v_stock_qty numeric(12,2);
  v_queued_qty numeric(12,2);
  v_max_qty numeric(12,2);
  v_row_count integer;
  v_total_qty numeric(14,2) := 0;
  v_inserted public.requisitions%ROWTYPE;
  v_created jsonb := '[]'::jsonb;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'Requisition items must be a JSON array.';
  END IF;

  v_item_count := jsonb_array_length(p_items);
  IF v_item_count < 1 THEN
    RAISE EXCEPTION 'Add at least 1 order line to submit a challan.';
  END IF;
  IF v_item_count > 10 THEN
    RAISE EXCEPTION 'Maximum 10 orders allowed per single Challan Number (received %).', v_item_count;
  END IF;

  IF EXISTS (SELECT 1 FROM public.stock_summary WHERE upload_date = v_today) THEN
    v_active_date := v_today;
  ELSE
    SELECT max(upload_date) INTO v_active_date FROM public.stock_summary;
  END IF;

  IF v_active_date IS NULL THEN
    RAISE EXCEPTION 'No stock summary data found. Please upload daily yarn stock first.';
  END IF;

  -- Serialize challan number generation once for all lines in this batch
  PERFORM pg_advisory_xact_lock(hashtext('yr_chl_seq_' || to_char(v_today, 'YYYYMMDD')));

  v_prefix := to_char(v_today, 'YYYYMMDD') || '-';
  SELECT COALESCE(MAX(NULLIF(regexp_replace(challan_no, '^(CHL-)?' || v_prefix, ''), '')::integer), 0) + 1
    INTO v_seq
  FROM public.requisitions
  WHERE challan_no LIKE v_prefix || '%'
     OR challan_no LIKE 'CHL-' || v_prefix || '%';

  v_challan_no := v_prefix || lpad(v_seq::text, 3, '0');

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_line_no := v_line_no + 1;
    v_order := trim(COALESCE(v_item->>'allocated_order_wa', ''));
    v_fabric := trim(COALESCE(v_item->>'fabric_type', ''));
    v_count := trim(COALESCE(v_item->>'physical_count', ''));
    v_lot := trim(COALESCE(v_item->>'physical_lot', ''));
    v_spinner := trim(COALESCE(v_item->>'spinner', ''));
    v_qty := round(COALESCE(NULLIF(v_item->>'required_qty', ''), '0')::numeric, 2);
    v_line_note := trim(COALESCE(v_item->>'notes', ''));

    IF v_order = '' OR v_count = '' OR v_lot = '' OR v_spinner = '' THEN
      RAISE EXCEPTION 'Line %: Order Number, Yarn Count, Yarn Lot, and Spinner are required.', v_line_no;
    END IF;
    IF v_fabric = '' THEN
      RAISE EXCEPTION 'Line %: Fabric Type is required.', v_line_no;
    END IF;
    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'Line %: Required Qty must be greater than 0.', v_line_no;
    END IF;

    PERFORM pg_advisory_xact_lock(
      hashtext('yr_stock_' || lower(v_order) || '|' || lower(v_count) || '|' || lower(v_lot) || '|' || lower(v_spinner))
    );

    PERFORM 1
    FROM public.stock_summary
    WHERE upload_date = v_active_date
      AND lower(trim(allocated_order_wa)) = lower(v_order)
      AND lower(trim(COALESCE(physical_count, ''))) = lower(v_count)
      AND lower(trim(COALESCE(physical_lot, ''))) = lower(v_lot)
      AND lower(trim(COALESCE(spinner, ''))) = lower(v_spinner)
    FOR UPDATE;

    SELECT COUNT(*), COALESCE(SUM(stock_qty), 0)::numeric(12,2)
      INTO v_row_count, v_stock_qty
    FROM public.stock_summary
    WHERE upload_date = v_active_date
      AND lower(trim(allocated_order_wa)) = lower(v_order)
      AND lower(trim(COALESCE(physical_count, ''))) = lower(v_count)
      AND lower(trim(COALESCE(physical_lot, ''))) = lower(v_lot)
      AND lower(trim(COALESCE(spinner, ''))) = lower(v_spinner);

    IF v_row_count = 0 THEN
      RAISE EXCEPTION 'Line %: Selected yarn lot (% / % / % / %) not found on active stock date (%).',
        v_line_no, v_order, v_count, v_lot, v_spinner, v_active_date;
    END IF;

    -- Includes earlier lines already inserted inside this same transaction!
    SELECT COALESCE(SUM(required_qty), 0)::numeric(12,2)
      INTO v_queued_qty
    FROM public.requisitions
    WHERE status IN ('Pending Approval', 'Approved')
      AND lower(trim(allocated_order_wa)) = lower(v_order)
      AND lower(trim(COALESCE(physical_count, ''))) = lower(v_count)
      AND lower(trim(COALESCE(physical_lot, ''))) = lower(v_lot)
      AND lower(trim(COALESCE(spinner, ''))) = lower(v_spinner);

    v_max_qty := GREATEST(v_stock_qty - v_queued_qty, 0);

    IF v_qty > v_max_qty THEN
      RAISE EXCEPTION 'Line % (%): Required Qty (%) exceeds available Max Qty (%). Stock: %, Queued: %.',
        v_line_no, v_order, v_qty, v_max_qty, v_stock_qty, v_queued_qty;
    END IF;

    v_combined_note := CASE
      WHEN v_header_note <> '' AND v_line_note <> '' THEN v_header_note || ' | ' || v_line_note
      WHEN v_line_note <> '' THEN v_line_note
      ELSE v_header_note
    END;

    INSERT INTO public.requisitions (
      challan_no,
      line_no,
      created_date,
      requester_name,
      assigned_unit,
      allocated_order_wa,
      fabric_type,
      physical_count,
      physical_lot,
      spinner,
      required_qty,
      issued_qty,
      status,
      notes
    ) VALUES (
      v_challan_no,
      v_line_no,
      v_today,
      trim(COALESCE(p_requester_name, 'Unknown')),
      trim(COALESCE(p_assigned_unit, '')),
      v_order,
      v_fabric,
      v_count,
      v_lot,
      v_spinner,
      v_qty,
      0,
      'Pending Approval',
      v_combined_note
    )
    RETURNING * INTO v_inserted;

    v_total_qty := v_total_qty + v_qty;
    v_created := v_created || jsonb_build_array(to_jsonb(v_inserted));
  END LOOP;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'Requisition Submitted',
    trim(COALESCE(p_requester_name, 'Unknown')),
    v_challan_no,
    format('Batch challan with %s order line(s) | Total Qty: %s kg', v_line_no, v_total_qty)
  );

  RETURN jsonb_build_object(
    'challan_no', v_challan_no,
    'active_stock_date', v_active_date,
    'count', v_line_no,
    'total_qty', v_total_qty,
    'requisitions', v_created
  );
END;
$$;

-- 4F-3. Batch Submit Return (1 to 10 order lines under ONE single Return Number, atomic transaction)
CREATE OR REPLACE FUNCTION public.submit_return_batch(
  p_returned_by text,
  p_assigned_unit text,
  p_items jsonb,
  p_notes text DEFAULT ''
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_today date := public.dhaka_today();
  v_item_count integer := 0;
  v_prefix text;
  v_seq integer;
  v_return_no text;
  v_item jsonb;
  v_line_no integer := 0;
  v_order text;
  v_fabric text;
  v_count text;
  v_lot text;
  v_spinner text;
  v_qty numeric(12,2);
  v_reason text;
  v_line_note text;
  v_header_note text := trim(COALESCE(p_notes, ''));
  v_combined_note text;
  v_total_qty numeric(14,2) := 0;
  v_inserted public.returns%ROWTYPE;
  v_created jsonb := '[]'::jsonb;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'Return items must be a JSON array.';
  END IF;

  v_item_count := jsonb_array_length(p_items);
  IF v_item_count < 1 THEN
    RAISE EXCEPTION 'Add at least 1 order line to submit a return entry.';
  END IF;
  IF v_item_count > 10 THEN
    RAISE EXCEPTION 'Maximum 10 orders allowed per single Return Challan Number (received %).', v_item_count;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('yr_rtn_seq_' || to_char(v_today, 'YYYYMMDD')));

  v_prefix := 'RTN-' || to_char(v_today, 'YYYYMMDD') || '-';
  SELECT COALESCE(MAX(NULLIF(regexp_replace(return_no, '^' || v_prefix, ''), '')::integer), 0) + 1
    INTO v_seq
  FROM public.returns
  WHERE return_no LIKE v_prefix || '%';

  v_return_no := v_prefix || lpad(v_seq::text, 3, '0');

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items)
  LOOP
    v_line_no := v_line_no + 1;
    v_order := trim(COALESCE(v_item->>'allocated_order_wa', ''));
    v_fabric := trim(COALESCE(v_item->>'fabric_type', ''));
    v_count := trim(COALESCE(v_item->>'physical_count', ''));
    v_lot := trim(COALESCE(v_item->>'physical_lot', ''));
    v_spinner := trim(COALESCE(v_item->>'spinner', ''));
    v_qty := round(COALESCE(NULLIF(v_item->>'return_qty', ''), '0')::numeric, 2);
    v_reason := trim(COALESCE(v_item->>'reason', 'Excess Yarn Return'));
    v_line_note := trim(COALESCE(v_item->>'notes', ''));

    IF v_order = '' OR v_count = '' OR v_lot = '' OR v_spinner = '' THEN
      RAISE EXCEPTION 'Line %: Order Number, Yarn Count, Yarn Lot, and Spinner are required.', v_line_no;
    END IF;
    IF v_fabric = '' THEN
      RAISE EXCEPTION 'Line %: Fabric Type is required.', v_line_no;
    END IF;
    IF v_qty <= 0 THEN
      RAISE EXCEPTION 'Line %: Return Qty must be greater than 0.', v_line_no;
    END IF;

    v_combined_note := CASE
      WHEN v_header_note <> '' AND v_line_note <> '' THEN v_header_note || ' | ' || v_line_note
      WHEN v_line_note <> '' THEN v_line_note
      ELSE v_header_note
    END;

    INSERT INTO public.returns (
      return_no,
      line_no,
      return_date,
      returned_by,
      assigned_unit,
      allocated_order_wa,
      fabric_type,
      physical_count,
      physical_lot,
      spinner,
      return_qty,
      received_qty,
      reason,
      status,
      notes
    ) VALUES (
      v_return_no,
      v_line_no,
      v_today,
      trim(COALESCE(p_returned_by, 'Unknown')),
      trim(COALESCE(p_assigned_unit, '')),
      v_order,
      v_fabric,
      v_count,
      v_lot,
      v_spinner,
      v_qty,
      0,
      v_reason,
      'Pending Receipt',
      v_combined_note
    )
    RETURNING * INTO v_inserted;

    v_total_qty := v_total_qty + v_qty;
    v_created := v_created || jsonb_build_array(to_jsonb(v_inserted));
  END LOOP;

  INSERT INTO public.audit_log (action, actor, reference, details)
  VALUES (
    'Return Logged',
    trim(COALESCE(p_returned_by, 'Unknown')),
    v_return_no,
    format('Batch return with %s order line(s) | Total Qty: %s kg', v_line_no, v_total_qty)
  );

  RETURN jsonb_build_object(
    'return_no', v_return_no,
    'count', v_line_no,
    'total_qty', v_total_qty,
    'return_entries', v_created
  );
END;
$$;

-- 4G. Dashboard Stock Summary Stats (server-side aggregation — safe for 368k+ rows)
-- Returns <5 KB JSONB; intentionally NOT filtered by date/month/unit so stock always shows active snapshot.
CREATE OR REPLACE FUNCTION public.get_dashboard_stock_stats()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_active_date date := public.get_active_stock_date();
  v_total_stock numeric(14,2) := 0;
  v_total_rows bigint := 0;
  v_total_issued_stock numeric(14,2) := 0;
  v_total_excess_issue numeric(14,2) := 0;
  v_unique_orders bigint := 0;
  v_unique_spinners bigint := 0;
  v_spinner_top_10 jsonb := '[]'::jsonb;
  v_spinner_top_10_sum numeric(14,2) := 0;
  v_order_top_10 jsonb := '[]'::jsonb;
  v_spinner_total_positive numeric(14,2) := 0;
BEGIN
  IF v_active_date IS NULL THEN
    RETURN jsonb_build_object(
      'active_date', NULL,
      'total_stock_qty', 0,
      'total_rows', 0,
      'total_issued_in_stock', 0,
      'total_excess_issue', 0,
      'unique_orders', 0,
      'unique_spinners', 0,
      'spinner_top_10', '[]'::jsonb,
      'spinner_other_qty', 0,
      'order_top_10', '[]'::jsonb
    );
  END IF;

  SELECT
    COALESCE(SUM(s.stock_qty), 0)::numeric(14,2),
    COUNT(*),
    COALESCE(SUM(s.issued_qty), 0)::numeric(14,2),
    COALESCE(SUM(s.excess_issue), 0)::numeric(14,2),
    COUNT(DISTINCT CASE
      WHEN lower(trim(COALESCE(s.allocated_order_wa, ''))) NOT IN ('', '(blank)', 'blank')
      THEN lower(trim(s.allocated_order_wa))
    END),
    COUNT(DISTINCT CASE
      WHEN trim(COALESCE(s.spinner, '')) <> ''
      THEN lower(trim(s.spinner))
    END)
  INTO
    v_total_stock,
    v_total_rows,
    v_total_issued_stock,
    v_total_excess_issue,
    v_unique_orders,
    v_unique_spinners
  FROM public.stock_summary s
  WHERE s.upload_date = v_active_date;

  WITH spinner_agg AS (
    SELECT
      MIN(trim(s.spinner)) AS name,
      COALESCE(SUM(s.stock_qty), 0)::numeric(14,2) AS qty
    FROM public.stock_summary s
    WHERE s.upload_date = v_active_date
      AND trim(COALESCE(s.spinner, '')) <> ''
    GROUP BY lower(trim(s.spinner))
    HAVING COALESCE(SUM(s.stock_qty), 0) > 0
  ),
  ranked_spinners AS (
    SELECT name, qty
    FROM spinner_agg
    ORDER BY qty DESC, name ASC
    LIMIT 10
  )
  SELECT
    COALESCE((SELECT jsonb_agg(jsonb_build_object('name', r.name, 'qty', r.qty) ORDER BY r.qty DESC, r.name ASC) FROM ranked_spinners r), '[]'::jsonb),
    COALESCE((SELECT SUM(r.qty) FROM ranked_spinners r), 0)::numeric(14,2),
    COALESCE((SELECT SUM(a.qty) FROM spinner_agg a), 0)::numeric(14,2)
  INTO v_spinner_top_10, v_spinner_top_10_sum, v_spinner_total_positive;

  WITH order_agg AS (
    SELECT
      MIN(trim(s.allocated_order_wa)) AS name,
      COALESCE(SUM(s.stock_qty), 0)::numeric(14,2) AS qty
    FROM public.stock_summary s
    WHERE s.upload_date = v_active_date
      AND lower(trim(COALESCE(s.allocated_order_wa, ''))) NOT IN ('', '(blank)', 'blank')
    GROUP BY lower(trim(s.allocated_order_wa))
    HAVING COALESCE(SUM(s.stock_qty), 0) > 0
  ),
  ranked_orders AS (
    SELECT name, qty
    FROM order_agg
    ORDER BY qty DESC, name ASC
    LIMIT 10
  )
  SELECT COALESCE(
    (SELECT jsonb_agg(jsonb_build_object('name', r.name, 'qty', r.qty) ORDER BY r.qty DESC, r.name ASC) FROM ranked_orders r),
    '[]'::jsonb
  )
  INTO v_order_top_10;

  RETURN jsonb_build_object(
    'active_date', v_active_date,
    'total_stock_qty', v_total_stock,
    'total_rows', v_total_rows,
    'total_issued_in_stock', v_total_issued_stock,
    'total_excess_issue', v_total_excess_issue,
    'unique_orders', v_unique_orders,
    'unique_spinners', v_unique_spinners,
    'spinner_top_10', v_spinner_top_10,
    'spinner_other_qty', GREATEST(v_spinner_total_positive - v_spinner_top_10_sum, 0)::numeric(14,2),
    'order_top_10', v_order_top_10
  );
END;
$$;

-- 4H. Dashboard Activity Metrics (Requisitions, Issued, Returns) — filtered by Date, Month, or Unit
CREATE OR REPLACE FUNCTION public.get_dashboard_activity(
  p_date date DEFAULT NULL,
  p_month text DEFAULT NULL,
  p_unit text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_unit text := NULLIF(lower(trim(COALESCE(p_unit, ''))), '');
  v_month text := CASE WHEN p_date IS NULL THEN NULLIF(trim(COALESCE(p_month, '')), '') ELSE NULL END;
  v_total_req_qty numeric(14,2) := 0;
  v_req_count bigint := 0;
  v_pending_app_count bigint := 0;
  v_pending_app_qty numeric(14,2) := 0;
  v_approved_count bigint := 0;
  v_approved_qty numeric(14,2) := 0;
  v_rejected_count bigint := 0;
  v_rejected_qty numeric(14,2) := 0;
  v_total_issued_qty numeric(14,2) := 0;
  v_issued_count bigint := 0;
  v_total_return_qty numeric(14,2) := 0;
  v_return_count bigint := 0;
  v_pending_return_count bigint := 0;
  v_pending_return_qty numeric(14,2) := 0;
  v_good_return_qty numeric(14,2) := 0;
  v_unusable_return_qty numeric(14,2) := 0;
  v_unit_req jsonb := '[]'::jsonb;
  v_unit_issued jsonb := '[]'::jsonb;
  v_unit_returns jsonb := '[]'::jsonb;
  v_daily_trend jsonb := '[]'::jsonb;
  v_status_breakdown jsonb := '[]'::jsonb;
  v_return_reasons jsonb := '[]'::jsonb;
  v_available_units jsonb := '[]'::jsonb;
BEGIN
  -- Available units across requisitions, returns, and users
  SELECT COALESCE(jsonb_agg(u.unit_name ORDER BY lower(u.unit_name)), '[]'::jsonb)
  INTO v_available_units
  FROM (
    SELECT MIN(val) AS unit_name
    FROM (
      SELECT trim(assigned_unit) AS val FROM public.requisitions WHERE trim(COALESCE(assigned_unit, '')) <> ''
      UNION ALL
      SELECT trim(assigned_unit) AS val FROM public.returns WHERE trim(COALESCE(assigned_unit, '')) <> ''
      UNION ALL
      SELECT trim(assigned_unit) AS val FROM public.app_users WHERE trim(COALESCE(assigned_unit, '')) <> ''
    ) all_units
    GROUP BY lower(val)
  ) u;

  -- Requisition KPIs & pipeline (by created_date & assigned_unit)
  SELECT
    COALESCE(SUM(CASE WHEN r.status <> 'Rejected' THEN r.required_qty ELSE 0 END), 0)::numeric(14,2),
    COUNT(*) FILTER (WHERE r.status <> 'Rejected'),
    COUNT(*) FILTER (WHERE r.status = 'Pending Approval'),
    COALESCE(SUM(CASE WHEN r.status = 'Pending Approval' THEN r.required_qty ELSE 0 END), 0)::numeric(14,2),
    COUNT(*) FILTER (WHERE r.status = 'Approved'),
    COALESCE(SUM(CASE WHEN r.status = 'Approved' THEN r.required_qty ELSE 0 END), 0)::numeric(14,2),
    COUNT(*) FILTER (WHERE r.status = 'Rejected'),
    COALESCE(SUM(CASE WHEN r.status = 'Rejected' THEN r.required_qty ELSE 0 END), 0)::numeric(14,2)
  INTO
    v_total_req_qty,
    v_req_count,
    v_pending_app_count,
    v_pending_app_qty,
    v_approved_count,
    v_approved_qty,
    v_rejected_count,
    v_rejected_qty
  FROM public.requisitions r
  WHERE (p_date IS NULL OR r.created_date = p_date)
    AND (v_month IS NULL OR to_char(r.created_date, 'YYYY-MM') = v_month)
    AND (v_unit IS NULL OR lower(trim(COALESCE(r.assigned_unit, ''))) = v_unit);

  -- Issued KPIs (by COALESCE(issued_date, created_date) & assigned_unit)
  SELECT
    COALESCE(SUM(r.issued_qty), 0)::numeric(14,2),
    COUNT(*)
  INTO v_total_issued_qty, v_issued_count
  FROM public.requisitions r
  WHERE r.status = 'Issued'
    AND (p_date IS NULL OR COALESCE(r.issued_date, r.created_date) = p_date)
    AND (v_month IS NULL OR to_char(COALESCE(r.issued_date, r.created_date), 'YYYY-MM') = v_month)
    AND (v_unit IS NULL OR lower(trim(COALESCE(r.assigned_unit, ''))) = v_unit);

  -- Return KPIs (Received strictly by COALESCE(received_date, return_date))
  SELECT
    COALESCE(SUM(ret.received_qty), 0)::numeric(14,2),
    COUNT(*),
    COALESCE(SUM(CASE
      WHEN lower(COALESCE(ret.reason, '')) ~ '(damaged|unusable|rewinding|scrap|waste)'
      THEN ret.received_qty ELSE 0
    END), 0)::numeric(14,2),
    COALESCE(SUM(CASE
      WHEN lower(COALESCE(ret.reason, '')) ~ '(damaged|unusable|rewinding|scrap|waste)'
      THEN 0 ELSE ret.received_qty
    END), 0)::numeric(14,2)
  INTO v_total_return_qty, v_return_count, v_unusable_return_qty, v_good_return_qty
  FROM public.returns ret
  WHERE ret.status = 'Received'
    AND (p_date IS NULL OR COALESCE(ret.received_date, ret.return_date) = p_date)
    AND (v_month IS NULL OR to_char(COALESCE(ret.received_date, ret.return_date), 'YYYY-MM') = v_month)
    AND (v_unit IS NULL OR lower(trim(COALESCE(ret.assigned_unit, ''))) = v_unit);

  -- Pending return receipts (by return_date)
  SELECT
    COUNT(*),
    COALESCE(SUM(ret.return_qty), 0)::numeric(14,2)
  INTO v_pending_return_count, v_pending_return_qty
  FROM public.returns ret
  WHERE ret.status = 'Pending Receipt'
    AND (p_date IS NULL OR ret.return_date = p_date)
    AND (v_month IS NULL OR to_char(ret.return_date, 'YYYY-MM') = v_month)
    AND (v_unit IS NULL OR lower(trim(COALESCE(ret.assigned_unit, ''))) = v_unit);

  -- Unit-wise Requisition
  SELECT COALESCE(jsonb_agg(jsonb_build_object('unit', t.unit_name, 'qty', t.qty) ORDER BY t.qty DESC, t.unit_name ASC), '[]'::jsonb)
  INTO v_unit_req
  FROM (
    SELECT
      COALESCE(NULLIF(MIN(trim(r.assigned_unit)), ''), 'Unassigned') AS unit_name,
      COALESCE(SUM(r.required_qty), 0)::numeric(14,2) AS qty
    FROM public.requisitions r
    WHERE r.status <> 'Rejected'
      AND (p_date IS NULL OR r.created_date = p_date)
      AND (v_month IS NULL OR to_char(r.created_date, 'YYYY-MM') = v_month)
      AND (v_unit IS NULL OR lower(trim(COALESCE(r.assigned_unit, ''))) = v_unit)
    GROUP BY lower(COALESCE(NULLIF(trim(r.assigned_unit), ''), 'Unassigned'))
    HAVING COALESCE(SUM(r.required_qty), 0) > 0
  ) t;

  -- Unit-wise Issued
  SELECT COALESCE(jsonb_agg(jsonb_build_object('unit', t.unit_name, 'qty', t.qty) ORDER BY t.qty DESC, t.unit_name ASC), '[]'::jsonb)
  INTO v_unit_issued
  FROM (
    SELECT
      COALESCE(NULLIF(MIN(trim(r.assigned_unit)), ''), 'Unassigned') AS unit_name,
      COALESCE(SUM(r.issued_qty), 0)::numeric(14,2) AS qty
    FROM public.requisitions r
    WHERE r.status = 'Issued'
      AND (p_date IS NULL OR COALESCE(r.issued_date, r.created_date) = p_date)
      AND (v_month IS NULL OR to_char(COALESCE(r.issued_date, r.created_date), 'YYYY-MM') = v_month)
      AND (v_unit IS NULL OR lower(trim(COALESCE(r.assigned_unit, ''))) = v_unit)
    GROUP BY lower(COALESCE(NULLIF(trim(r.assigned_unit), ''), 'Unassigned'))
    HAVING COALESCE(SUM(r.issued_qty), 0) > 0
  ) t;

  -- Unit-wise Returns (Good Yarn vs Unusable Yarn)
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'unit', t.unit_name,
    'good_qty', t.good_qty,
    'unusable_qty', t.unusable_qty,
    'total_qty', t.total_qty
  ) ORDER BY t.total_qty DESC, t.unit_name ASC), '[]'::jsonb)
  INTO v_unit_returns
  FROM (
    SELECT
      COALESCE(NULLIF(MIN(trim(ret.assigned_unit)), ''), 'Unassigned') AS unit_name,
      COALESCE(SUM(CASE
        WHEN lower(COALESCE(ret.reason, '')) ~ '(damaged|unusable|rewinding|scrap|waste)'
        THEN 0 ELSE ret.received_qty
      END), 0)::numeric(14,2) AS good_qty,
      COALESCE(SUM(CASE
        WHEN lower(COALESCE(ret.reason, '')) ~ '(damaged|unusable|rewinding|scrap|waste)'
        THEN ret.received_qty ELSE 0
      END), 0)::numeric(14,2) AS unusable_qty,
      COALESCE(SUM(ret.received_qty), 0)::numeric(14,2) AS total_qty
    FROM public.returns ret
    WHERE ret.status = 'Received'
      AND (p_date IS NULL OR COALESCE(ret.received_date, ret.return_date) = p_date)
      AND (v_month IS NULL OR to_char(COALESCE(ret.received_date, ret.return_date), 'YYYY-MM') = v_month)
      AND (v_unit IS NULL OR lower(trim(COALESCE(ret.assigned_unit, ''))) = v_unit)
    GROUP BY lower(COALESCE(NULLIF(trim(ret.assigned_unit), ''), 'Unassigned'))
    HAVING COALESCE(SUM(ret.received_qty), 0) > 0
  ) t;

  -- Requisition status breakdown
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'status', s.status,
    'count', s.cnt,
    'qty', s.qty
  ) ORDER BY s.ord), '[]'::jsonb)
  INTO v_status_breakdown
  FROM (
    SELECT
      st.status,
      st.ord,
      COUNT(r.id) AS cnt,
      COALESCE(SUM(r.required_qty), 0)::numeric(14,2) AS qty
    FROM (VALUES
      ('Pending Approval', 1),
      ('Approved', 2),
      ('Issued', 3),
      ('Rejected', 4)
    ) AS st(status, ord)
    LEFT JOIN public.requisitions r
      ON r.status = st.status
     AND (p_date IS NULL OR r.created_date = p_date)
     AND (v_month IS NULL OR to_char(r.created_date, 'YYYY-MM') = v_month)
     AND (v_unit IS NULL OR lower(trim(COALESCE(r.assigned_unit, ''))) = v_unit)
    GROUP BY st.status, st.ord
  ) s;

  -- Return reasons breakdown
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'reason', t.reason,
    'count', t.cnt,
    'qty', t.qty,
    'category', t.category
  ) ORDER BY t.qty DESC, t.reason ASC), '[]'::jsonb)
  INTO v_return_reasons
  FROM (
    SELECT
      COALESCE(NULLIF(trim(ret.reason), ''), 'Other') AS reason,
      COUNT(*) AS cnt,
      COALESCE(SUM(ret.received_qty), 0)::numeric(14,2) AS qty,
      CASE
        WHEN lower(COALESCE(ret.reason, '')) ~ '(damaged|unusable|rewinding|scrap|waste)'
        THEN 'Unusable' ELSE 'Good'
      END AS category
    FROM public.returns ret
    WHERE ret.status = 'Received'
      AND (p_date IS NULL OR COALESCE(ret.received_date, ret.return_date) = p_date)
      AND (v_month IS NULL OR to_char(COALESCE(ret.received_date, ret.return_date), 'YYYY-MM') = v_month)
      AND (v_unit IS NULL OR lower(trim(COALESCE(ret.assigned_unit, ''))) = v_unit)
    GROUP BY 1, 4
  ) t;

  -- Daily activity trend (ascending; last 14 active dates when unfiltered)
  WITH combined AS (
    SELECT
      r.created_date AS d,
      r.required_qty AS req_qty,
      0::numeric(14,2) AS iss_qty,
      0::numeric(14,2) AS ret_qty
    FROM public.requisitions r
    WHERE r.status <> 'Rejected'
      AND (p_date IS NULL OR r.created_date = p_date)
      AND (v_month IS NULL OR to_char(r.created_date, 'YYYY-MM') = v_month)
      AND (v_unit IS NULL OR lower(trim(COALESCE(r.assigned_unit, ''))) = v_unit)

    UNION ALL

    SELECT
      COALESCE(r.issued_date, r.created_date) AS d,
      0::numeric(14,2) AS req_qty,
      r.issued_qty AS iss_qty,
      0::numeric(14,2) AS ret_qty
    FROM public.requisitions r
    WHERE r.status = 'Issued'
      AND (p_date IS NULL OR COALESCE(r.issued_date, r.created_date) = p_date)
      AND (v_month IS NULL OR to_char(COALESCE(r.issued_date, r.created_date), 'YYYY-MM') = v_month)
      AND (v_unit IS NULL OR lower(trim(COALESCE(r.assigned_unit, ''))) = v_unit)

    UNION ALL

    SELECT
      COALESCE(ret.received_date, ret.return_date) AS d,
      0::numeric(14,2) AS req_qty,
      0::numeric(14,2) AS iss_qty,
      ret.received_qty AS ret_qty
    FROM public.returns ret
    WHERE ret.status = 'Received'
      AND (p_date IS NULL OR COALESCE(ret.received_date, ret.return_date) = p_date)
      AND (v_month IS NULL OR to_char(COALESCE(ret.received_date, ret.return_date), 'YYYY-MM') = v_month)
      AND (v_unit IS NULL OR lower(trim(COALESCE(ret.assigned_unit, ''))) = v_unit)
  ),
  daily AS (
    SELECT
      d,
      COALESCE(SUM(req_qty), 0)::numeric(14,2) AS requisition_qty,
      COALESCE(SUM(iss_qty), 0)::numeric(14,2) AS issued_qty,
      COALESCE(SUM(ret_qty), 0)::numeric(14,2) AS return_qty
    FROM combined
    WHERE d IS NOT NULL
    GROUP BY d
    ORDER BY d DESC
    LIMIT CASE WHEN p_date IS NULL AND v_month IS NULL THEN 14 ELSE 31 END
  )
  SELECT COALESCE(jsonb_agg(jsonb_build_object(
    'date', to_char(daily.d, 'YYYY-MM-DD'),
    'requisition_qty', daily.requisition_qty,
    'issued_qty', daily.issued_qty,
    'return_qty', daily.return_qty
  ) ORDER BY daily.d ASC), '[]'::jsonb)
  INTO v_daily_trend
  FROM daily;

  RETURN jsonb_build_object(
    'total_requisition_qty', v_total_req_qty,
    'requisition_count', v_req_count,
    'pending_approval_count', v_pending_app_count,
    'pending_approval_qty', v_pending_app_qty,
    'approved_not_issued_count', v_approved_count,
    'approved_not_issued_qty', v_approved_qty,
    'rejected_count', v_rejected_count,
    'rejected_qty', v_rejected_qty,
    'total_issued_qty', v_total_issued_qty,
    'issued_count', v_issued_count,
    'total_return_received_qty', v_total_return_qty,
    'return_received_count', v_return_count,
    'pending_return_count', v_pending_return_count,
    'pending_return_qty', v_pending_return_qty,
    'good_return_qty', v_good_return_qty,
    'unusable_return_qty', v_unusable_return_qty,
    'unit_requisitions', v_unit_req,
    'unit_issued', v_unit_issued,
    'unit_returns', v_unit_returns,
    'daily_trend', v_daily_trend,
    'status_breakdown', v_status_breakdown,
    'return_reasons', v_return_reasons,
    'available_units', v_available_units
  );
END;
$$;

-- =============================================================================
-- 5. SUPABASE API PERMISSIONS (Anon / Authenticated Roles)
-- =============================================================================
-- NOTE: For strict production hardening, migrate auth to Supabase Auth JWTs and
-- replace permissive RLS policies below with role-scoped policies.

GRANT USAGE ON SCHEMA public TO anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.stock_summary TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.requisitions TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.returns TO anon, authenticated;
GRANT SELECT, INSERT ON public.audit_log TO anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_users TO anon, authenticated;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated;

GRANT EXECUTE ON FUNCTION public.dhaka_today() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_active_stock_date() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.login_user(text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_stock_combinations(boolean) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_stock_combinations_json(boolean) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_stock_distinct_orders_json(boolean) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_stock_combinations_for_order(text, boolean) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_requisition(text, text, text, text, text, text, text, numeric, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_requisition_batch(text, text, jsonb, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_requisition(text, text, numeric, text, bigint) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reject_requisition(text, text, text, bigint) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_from_store(text, text, numeric, text, bigint) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_return(text, text, text, text, text, text, text, numeric, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_return_batch(text, text, jsonb, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_return_received(text, text, numeric, text, bigint) TO anon, authenticated;
-- 4I. Stock Summary Filtered Subtotals & Distinct Order Statuses (safe for 368k+ rows)
CREATE OR REPLACE FUNCTION public.get_stock_summary_stats(
  p_upload_date date DEFAULT NULL,
  p_include_all_dates boolean DEFAULT false,
  p_order text DEFAULT NULL,
  p_count text DEFAULT NULL,
  p_lot text DEFAULT NULL,
  p_spinner text DEFAULT NULL,
  p_order_status text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
SET statement_timeout = '30s'
AS $$
DECLARE
  v_date date := CASE WHEN p_include_all_dates THEN NULL ELSE COALESCE(p_upload_date, public.get_active_stock_date()) END;
  v_order text := NULLIF(trim(COALESCE(p_order, '')), '');
  v_count text := NULLIF(trim(COALESCE(p_count, '')), '');
  v_lot text := NULLIF(trim(COALESCE(p_lot, '')), '');
  v_spinner text := NULLIF(trim(COALESCE(p_spinner, '')), '');
  v_status text := NULLIF(trim(COALESCE(p_order_status, '')), '');
  v_issued numeric(14,2) := 0;
  v_excess numeric(14,2) := 0;
  v_return_rec numeric(14,2) := 0;
  v_net_rec numeric(14,2) := 0;
  v_stock numeric(14,2) := 0;
  v_rows bigint := 0;
  v_statuses jsonb := '[]'::jsonb;
BEGIN
  SELECT
    COALESCE(SUM(s.issued_qty), 0)::numeric(14,2),
    COALESCE(SUM(s.excess_issue), 0)::numeric(14,2),
    COALESCE(SUM(s.return_received_qty), 0)::numeric(14,2),
    COALESCE(SUM(s.net_received_qty), 0)::numeric(14,2),
    COALESCE(SUM(s.stock_qty), 0)::numeric(14,2),
    COUNT(*)
  INTO v_issued, v_excess, v_return_rec, v_net_rec, v_stock, v_rows
  FROM public.stock_summary s
  WHERE (v_date IS NULL OR s.upload_date = v_date)
    AND (v_order IS NULL OR s.allocated_order_wa = v_order)
    AND (v_count IS NULL OR s.physical_count = v_count)
    AND (v_lot IS NULL OR s.physical_lot = v_lot)
    AND (v_spinner IS NULL OR s.spinner = v_spinner)
    AND (
      v_status IS NULL
      OR (v_status = '__BLANK__' AND trim(COALESCE(s.order_status, '')) = '')
      OR (v_status <> '__BLANK__' AND trim(COALESCE(s.order_status, '')) = v_status)
    );

  SELECT COALESCE(jsonb_agg(t.st ORDER BY lower(t.st)), '[]'::jsonb)
  INTO v_statuses
  FROM (
    SELECT DISTINCT trim(s.order_status) AS st
    FROM public.stock_summary s
    WHERE (v_date IS NULL OR s.upload_date = v_date)
      AND trim(COALESCE(s.order_status, '')) <> ''
  ) t;

  RETURN jsonb_build_object(
    'issued_qty', v_issued,
    'excess_issue', v_excess,
    'return_received_qty', v_return_rec,
    'net_received_qty', v_net_rec,
    'stock_qty', v_stock,
    'row_count', v_rows,
    'order_statuses', v_statuses
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_dashboard_stock_stats() TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_dashboard_activity(date, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_stock_summary_stats(date, boolean, text, text, text, text, text) TO anon, authenticated;

-- Row Level Security policies (idempotent — safe to re-run)
-- Required when RLS is enabled on tables in the Supabase dashboard.
ALTER TABLE public.app_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.stock_summary ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.requisitions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "anon_read_write_stock" ON public.stock_summary;
CREATE POLICY "anon_read_write_stock"
  ON public.stock_summary
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "anon_read_write_req" ON public.requisitions;
CREATE POLICY "anon_read_write_req"
  ON public.requisitions
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "anon_read_write_ret" ON public.returns;
CREATE POLICY "anon_read_write_ret"
  ON public.returns
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

DROP POLICY IF EXISTS "anon_read_audit" ON public.audit_log;
CREATE POLICY "anon_read_audit"
  ON public.audit_log
  FOR SELECT
  TO anon, authenticated
  USING (true);

DROP POLICY IF EXISTS "anon_insert_audit" ON public.audit_log;
CREATE POLICY "anon_insert_audit"
  ON public.audit_log
  FOR INSERT
  TO anon, authenticated
  WITH CHECK (true);

DROP POLICY IF EXISTS "anon_manage_users" ON public.app_users;
CREATE POLICY "anon_manage_users"
  ON public.app_users
  FOR ALL
  TO anon, authenticated
  USING (true)
  WITH CHECK (true);

-- Optional: raise Supabase default 3s anon query timeout for large stock uploads/queries
-- (Run directly in SQL Editor if direct REST queries still time out.)
-- ALTER ROLE anon SET statement_timeout = '30s';
-- NOTIFY pgrst, 'reload config';

