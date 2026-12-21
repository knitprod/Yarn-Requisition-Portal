export type ModuleKey = 'summary' | 'requisition' | 'approvals' | 'store' | 'admin';

export type UserType = 'Super Admin' | 'Admin' | 'Requester' | 'Approver' | 'Store';

export function isAdminRole(userType?: UserType): boolean {
  return userType === 'Admin' || userType === 'Super Admin';
}

export function isSuperAdminRole(userType?: UserType): boolean {
  return userType === 'Super Admin';
}

export function isSuperAdminUser(
  user?: { user_id?: string | null; user_type?: UserType | null } | null
): boolean {
  if (!user) return false;
  return (
    user.user_type === 'Super Admin' ||
    (user.user_id ?? '').trim().toLowerCase() === 'admin'
  );
}

export type UserStatus = 'Active' | 'Inactive';

export type RequisitionStatus = 'Pending Approval' | 'Approved' | 'Issued' | 'Rejected';

export type ReturnStatus = 'Pending Receipt' | 'Received';

export const RETURN_REASONS = [
  'Excess Yarn Return',
  'Good Cone Return',
  'Wrong Lot Issued',
  'Rewinding / Damaged',
] as const;

export type ReturnReason = (typeof RETURN_REASONS)[number];

export interface ModuleOption {
  key: ModuleKey;
  label: string;
  description: string;
}

export const ALL_MODULES: ModuleOption[] = [
  { key: 'summary', label: 'Stock Summary', description: 'Daily yarn stock view & Admin-only Excel/CSV upload' },
  { key: 'requisition', label: 'Requisition', description: '1. Yarn Requisition & 2. Return Received' },
  { key: 'approvals', label: 'Approvals', description: 'Approve, edit qty, reject & print challans' },
  { key: 'store', label: 'Store Issue', description: 'Issue approved yarn & deduct today’s stock' },
  { key: 'admin', label: 'Admin Panel', description: 'Manage users, permissions & audit log' },
];

export interface AppUser {
  id: string;
  user_id: string;
  user_name: string;
  designation: string;
  assigned_unit: string;
  user_type: UserType;
  phone_number: string;
  status: UserStatus;
  permissions: ModuleKey[];
  created_at: string;
}

export interface StockSummaryRow {
  id: number;
  upload_date: string;
  allocated_order_wa: string;
  spinner: string;
  physical_lot: string;
  physical_count: string;
  order_status: string;
  shipment_closed: string;
  issued_qty: number;
  excess_issue: number;
  return_received_qty?: number;
  net_received_qty?: number;
  stock_qty: number;
  created_at: string;
}

export interface StockCombination {
  allocated_order_wa: string;
  physical_count: string;
  physical_lot: string;
  spinner: string;
  stock_qty: number;
  queued_qty: number;
  max_qty: number;
  upload_date: string;
}

export const MAX_LINES_PER_CHALLAN = 10;

export interface RequisitionRow {
  id: number;
  challan_no: string;
  line_no?: number;
  created_date: string;
  requester_name: string;
  assigned_unit: string;
  allocated_order_wa: string;
  fabric_type: string;
  physical_count: string;
  physical_lot: string;
  spinner: string;
  required_qty: number;
  issued_qty: number;
  status: RequisitionStatus;
  approved_by: string;
  issued_by: string;
  issued_date: string | null;
  notes: string;
  created_at: string;
}

export interface ReturnRow {
  id: number;
  return_no: string;
  line_no?: number;
  return_date: string;
  returned_by: string;
  assigned_unit: string;
  allocated_order_wa: string;
  fabric_type: string;
  physical_count: string;
  physical_lot: string;
  spinner: string;
  return_qty: number;
  received_qty: number;
  reason: string;
  status: ReturnStatus;
  received_by: string;
  received_date: string | null;
  notes: string;
  created_at: string;
}

export interface AuditLogRow {
  id: number;
  timestamp: string;
  action: string;
  actor: string;
  reference: string;
  details: string;
}

export interface YarnFilterSelection {
  allocated_order_wa: string;
  physical_count: string;
  physical_lot: string;
  spinner: string;
}
