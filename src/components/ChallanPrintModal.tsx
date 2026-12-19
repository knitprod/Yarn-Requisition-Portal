import { Printer, X } from 'lucide-react';
import { formatQty } from '../lib/date';
import type { RequisitionRow } from '../types';

interface ChallanPrintModalProps {
  requisition: RequisitionRow | null;
  onClose: () => void;
}

export function ChallanPrintModal({ requisition, onClose }: ChallanPrintModalProps) {
  if (!requisition) return null;

  return (
    <div
      className="print-only-modal fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="challan-print-title"
    >
      <div className="flex max-h-[92vh] w-full max-w-3xl flex-col overflow-hidden rounded-lg border border-[#CBD5E1] bg-white shadow-xl">
        <div className="no-print flex items-center justify-between border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2 id="challan-print-title" className="text-base font-semibold text-[#0F172A]">
              Yarn Requisition Challan Preview
            </h2>
            <p className="text-xs text-[#64748B]">
              On-demand print layout via browser print dialog. No PDF file is stored.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-[#162C49] whitespace-nowrap shrink-0"
            >
              <Printer className="h-3.5 w-3.5" />
              Print Challan
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close print preview"
              className="inline-flex h-8 w-8 items-center justify-center rounded-md border border-[#CBD5E1] text-[#475569] hover:bg-[#F1F5F9] hover:text-[#0F172A]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="overflow-y-auto p-6">
          <div className="print-sheet rounded-md border border-[#CBD5E1] bg-white p-8 text-[#0F172A]">
            <div className="flex items-start justify-between border-b border-[#0F172A] pb-4">
              <div>
                <h1 className="text-xl font-bold tracking-tight">YARN REQUISITION CHALLAN</h1>
                <p className="mt-1 text-xs text-[#475569]">
                  Textile Production &amp; Yarn Store Operations
                </p>
              </div>
              <div className="text-right">
                <div className="font-mono text-base font-semibold tabular-nums">
                  {requisition.challan_no}
                </div>
                <div className="mt-0.5 text-xs text-[#475569]">
                  Date: <span className="font-mono tabular-nums">{requisition.created_date}</span>
                </div>
                <div className="mt-0.5 text-xs font-medium">
                  Status: {requisition.status}
                </div>
              </div>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-x-8 gap-y-3 text-xs">
              <div className="flex justify-between border-b border-[#E2E8F0] pb-1.5">
                <span className="text-[#475569]">Requester Name</span>
                <span className="font-medium">{requisition.requester_name}</span>
              </div>
              <div className="flex justify-between border-b border-[#E2E8F0] pb-1.5">
                <span className="text-[#475569]">Assigned Unit</span>
                <span className="font-medium">{requisition.assigned_unit || '—'}</span>
              </div>
              <div className="flex justify-between border-b border-[#E2E8F0] pb-1.5">
                <span className="text-[#475569]">Order Number (WA)</span>
                <span className="font-mono font-medium">{requisition.allocated_order_wa}</span>
              </div>
              <div className="flex justify-between border-b border-[#E2E8F0] pb-1.5">
                <span className="text-[#475569]">Fabric Type</span>
                <span className="font-medium">{requisition.fabric_type}</span>
              </div>
            </div>

            <table className="mt-6 w-full border-collapse border border-[#CBD5E1] text-xs">
              <thead>
                <tr className="bg-[#F1F5F9]">
                  <th className="border border-[#CBD5E1] px-3 py-2 text-left font-semibold">Yarn Count</th>
                  <th className="border border-[#CBD5E1] px-3 py-2 text-left font-semibold">Yarn Lot</th>
                  <th className="border border-[#CBD5E1] px-3 py-2 text-left font-semibold">Spinner</th>
                  <th className="border border-[#CBD5E1] px-3 py-2 text-right font-semibold">Required Qty (kg)</th>
                  <th className="border border-[#CBD5E1] px-3 py-2 text-right font-semibold">Issued Qty (kg)</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="border border-[#CBD5E1] px-3 py-3 font-mono">{requisition.physical_count}</td>
                  <td className="border border-[#CBD5E1] px-3 py-3 font-mono">{requisition.physical_lot}</td>
                  <td className="border border-[#CBD5E1] px-3 py-3">{requisition.spinner}</td>
                  <td className="border border-[#CBD5E1] px-3 py-3 text-right font-mono font-semibold tabular-nums">
                    {formatQty(requisition.required_qty)}
                  </td>
                  <td className="border border-[#CBD5E1] px-3 py-3 text-right font-mono tabular-nums">
                    {requisition.issued_qty > 0 ? formatQty(requisition.issued_qty) : '—'}
                  </td>
                </tr>
              </tbody>
            </table>

            {requisition.notes && (
              <div className="mt-5 rounded border border-[#E2E8F0] bg-[#F8FAFC] p-3 text-xs">
                <div className="font-semibold text-[#334155]">Remarks / Notes</div>
                <p className="mt-1 whitespace-pre-wrap text-[#475569]">{requisition.notes}</p>
              </div>
            )}

            <div className="mt-14 grid grid-cols-3 gap-6 text-center text-xs">
              <div>
                <div className="border-t border-[#334155] pt-2 font-medium">Requested By</div>
                <div className="mt-0.5 text-[11px] text-[#64748B]">{requisition.requester_name}</div>
              </div>
              <div>
                <div className="border-t border-[#334155] pt-2 font-medium">Approved By</div>
                <div className="mt-0.5 text-[11px] text-[#64748B]">{requisition.approved_by || 'Pending'}</div>
              </div>
              <div>
                <div className="border-t border-[#334155] pt-2 font-medium">Issued By (Store)</div>
                <div className="mt-0.5 text-[11px] text-[#64748B]">
                  {requisition.issued_by
                    ? `${requisition.issued_by}${requisition.issued_date ? ` (${requisition.issued_date})` : ''}`
                    : 'Pending'}
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
