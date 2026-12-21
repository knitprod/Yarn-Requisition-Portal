import { formatMrsNo } from './date';
import { loadSheetJS } from './sheetLoader';
import type { RequisitionRow } from '../types';

export async function exportRequisitionsToExcel(
  rows: RequisitionRow[],
  filenamePrefix: string
): Promise<void> {
  const XLSX = await loadSheetJS();

  const records = rows.map((r) => ({
    'MRS No': formatMrsNo(r.challan_no),
    Date: r.created_date,
    'Requester Name': r.requester_name,
    'Assigned Unit': r.assigned_unit || '',
    'Order WA': r.allocated_order_wa,
    'Yarn Count': r.physical_count,
    'Yarn Lot': r.physical_lot,
    Spinner: r.spinner,
    'Fabric Type': r.fabric_type,
    'Required Qty (kg)': Number(r.required_qty ?? 0),
    'Issued Qty (kg)': Number(r.issued_qty ?? 0),
    'Excess Qty (kg)':
      Number(r.issued_qty ?? 0) > Number(r.required_qty ?? 0)
        ? Math.round((Number(r.issued_qty) - Number(r.required_qty)) * 100) / 100
        : 0,
    Status: r.status,
    'Approved By': r.approved_by || '',
    'Issued By': r.issued_by || '',
    'Issued Date': r.issued_date || '',
    Remarks: r.notes || '',
  }));

  const ws = XLSX.utils.json_to_sheet(records);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, 'Requisitions');

  const stamp = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `${filenamePrefix}_${stamp}.xlsx`);
}
