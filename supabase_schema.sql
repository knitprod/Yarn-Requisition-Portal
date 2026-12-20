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
  user_type text NOT NULL CHECK (user_type IN ('Admin', 'Requester', 'Approver', 'Store')),
  phone_number text DEFAULT '',
  status text NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive')),
  permissions text[] NOT NULL DEFAULT '{"summary","requisition"}',
  created_at timestamptz NOT NULL DEFAULT now()
);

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
  stock_qty numeric(12,2) NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_stock_summary_upload_date
  ON public.stock_summary (upload_date);

CREATE INDEX IF NOT EXISTS idx_stock_summary_upload_date_id
  ON public.stock_summary (upload_date, id);

CREATE INDEX IF NOT EXISTS idx_stock_summary_date_order
  ON public.stock_summary (upload_date, allocated_order_wa);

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

CREATE TABLE IF NOT EXISTS public.requisitions (
  id bigserial PRIMARY KEY,
  challan_no text NOT NULL UNIQUE,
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

CREATE INDEX IF NOT EXISTS idx_requisitions_status ON public.requisitions (status);
CREATE INDEX IF NOT EXISTS idx_requisitions_created_date ON public.requisitions (created_date DESC);
CREATE INDEX IF NOT EXISTS idx_requisitions_stock_key
  ON public.requisitions (allocated_order_wa, physical_count, physical_lot, spinner);

CREATE TABLE IF NOT EXISTS public.returns (
  id bigserial PRIMARY KEY,
  return_no text NOT NULL UNIQUE,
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
-- 2. SEED DEFAULT ADMIN USER (password: admin123)
-- =============================================================================

INSERT INTO public.app_users (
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
  'admin',
  'Admin',
  'System Administrator',
  'Head Office',
  '240be518fabd2724ddb6f04eeb1da5967448d7e831c08c8fa822809f74c720a9',
  'Admin',
  '',
  'Active',
  ARRAY['summary','requisition','approvals','store','admin']
)
ON CONFLICT (user_id) DO NOTHING;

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

  v_prefix := 'CHL-' || to_char(v_today, 'YYYYMMDD') || '-';
  SELECT COALESCE(MAX(NULLIF(regexp_replace(challan_no, '^' || v_prefix, ''), '')::integer), 0) + 1
    INTO v_seq
  FROM public.requisitions
  WHERE challan_no LIKE v_prefix || '%';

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
CREATE OR REPLACE FUNCTION public.approve_requisition(
  p_challan_no text,
  p_approver_name text,
  p_new_qty numeric DEFAULT NULL,
  p_note text DEFAULT ''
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
  SELECT * INTO v_req
  FROM public.requisitions
  WHERE challan_no = trim(p_challan_no)
  FOR UPDATE;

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
CREATE OR REPLACE FUNCTION public.reject_requisition(
  p_challan_no text,
  p_approver_name text,
  p_note text DEFAULT ''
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
  SELECT * INTO v_req
  FROM public.requisitions
  WHERE challan_no = trim(p_challan_no)
  FOR UPDATE;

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

-- 4D. Issue From Store (deducts from TODAY's stock_summary row, tracks excess_issue)
CREATE OR REPLACE FUNCTION public.issue_from_store(
  p_challan_no text,
  p_store_user text,
  p_issued_qty numeric,
  p_note text DEFAULT ''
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

  SELECT * INTO v_req
  FROM public.requisitions
  WHERE challan_no = trim(p_challan_no)
  FOR UPDATE;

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

  -- Strictly lock TODAY's stock_summary row (Asia/Dhaka), including for older pending requisitions issued today
  SELECT * INTO v_stock
  FROM public.stock_summary
  WHERE upload_date = v_today
    AND lower(trim(allocated_order_wa)) = lower(trim(v_req.allocated_order_wa))
    AND lower(trim(COALESCE(physical_count, ''))) = lower(trim(v_req.physical_count))
    AND lower(trim(COALESCE(physical_lot, ''))) = lower(trim(v_req.physical_lot))
    AND lower(trim(COALESCE(spinner, ''))) = lower(trim(v_req.spinner))
  ORDER BY stock_qty DESC, id ASC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'No stock_summary row found for today (%) matching Order %, Count %, Lot %, Spinner %. Upload today''s stock summary first.',
      v_today, v_req.allocated_order_wa, v_req.physical_count, v_req.physical_lot, v_req.spinner;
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
      v_issued, v_req.required_qty, v_excess, v_today, v_stock.id,
      CASE WHEN v_note_clean <> '' THEN ' | Note: ' || v_note_clean ELSE '' END)
  );

  RETURN jsonb_build_object(
    'requisition', to_jsonb(v_updated),
    'stock_summary_id', v_stock.id,
    'stock_date', v_today,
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
CREATE OR REPLACE FUNCTION public.confirm_return_received(
  p_return_no text,
  p_receiver_name text,
  p_received_qty numeric,
  p_note text DEFAULT ''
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

  SELECT * INTO v_rtn
  FROM public.returns
  WHERE return_no = trim(p_return_no)
  FOR UPDATE;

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
    SET stock_qty = COALESCE(stock_qty, 0) + v_received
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
GRANT EXECUTE ON FUNCTION public.submit_requisition(text, text, text, text, text, text, text, numeric, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.approve_requisition(text, text, numeric, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reject_requisition(text, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.issue_from_store(text, text, numeric, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.submit_return(text, text, text, text, text, text, text, numeric, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_return_received(text, text, numeric, text) TO anon, authenticated;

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

