import { useEffect, useMemo, useState } from 'react';
import { Printer, X } from 'lucide-react';
import { formatQty } from '../lib/date';
import { requireSupabase } from '../lib/supabase';
import type { RequisitionRow } from '../types';

interface ChallanPrintModalProps {
  requisition: RequisitionRow | null;
  onClose: () => void;
}

export function ChallanPrintModal({ requisition, onClose }: ChallanPrintModalProps) {
  const [lines, setLines] = useState<RequisitionRow[]>([]);
  const [loadingLines, setLoadingLines] = useState(false);

  useEffect(() => {
    if (!requisition) {
      setLines([]);
      return;
    }
    let cancelled = false;
    setLines([requisition]);
    setLoadingLines(true);

    (async () => {
      try {
        const client = requireSupabase();
        const { data, error } = await client
          .from('requisitions')
          .select('*')
          .eq('challan_no', requisition.challan_no)
          .order('line_no', { ascending: true })
          .order('id', { ascending: true });
        if (!cancelled && !error && Array.isArray(data) && data.length > 0) {
          setLines(data as RequisitionRow[]);
        }
      } catch {
        // Keep the single row fallback if network fetch fails
      } finally {
        if (!cancelled) setLoadingLines(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [requisition]);

  const totals = useMemo(() => {
    const reqSum = lines.reduce((s, r) => s + Number(r.required_qty || 0), 0);
    const issSum = lines.reduce((s, r) => s + Number(r.issued_qty || 0), 0);
    const approvers = Array.from(new Set(lines.map((r) => r.approved_by).filter(Boolean))).join(', ');
    const issuers = Array.from(
      new Set(
        lines
          .filter((r) => r.issued_by)
          .map((r) => `${r.issued_by}${r.issued_date ? ` (${r.issued_date})` : ''}`)
      )
    ).join(', ');
    const statusSet = Array.from(new Set(lines.map((r) => r.status)));
    const combinedStatus = statusSet.length === 1 ? statusSet[0] : 'Mixed';
    const distinctNotes = Array.from(new Set(lines.map((r) => (r.notes || '').trim()).filter(Boolean)));
    return { reqSum, issSum, approvers, issuers, combinedStatus, distinctNotes };
  }, [lines]);

  if (!requisition) return null;

  const isMultiLine = lines.length > 1;

  return (
    <div
      className="print-only-modal fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="challan-print-title"
    >
      <div className="flex max-h-[92vh] w-full max-w-4xl flex-col overflow-hidden rounded-lg border border-[#CBD5E1] bg-white shadow-xl">
        <div className="no-print flex items-center justify-between border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2 id="challan-print-title" className="text-base font-semibold text-[#0F172A]">
              Yarn Requisition Challan Preview
            </h2>
            <p className="text-xs text-[#64748B]">
              {loadingLines
                ? 'Loading all order lines for this challan...'
                : `${lines.length} order line${lines.length === 1 ? '' : 's'} on this challan · browser print dialog (no PDF stored).`}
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
                  Status: {totals.combinedStatus}
                  {isMultiLine ? ` (${lines.length} Orders)` : ''}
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
            </div>

            <table className="mt-6 w-full border-collapse border border-[#CBD5E1] text-[11px]">
              <thead>
                <tr className="bg-[#F1F5F9]">
                  <th className="border border-[#CBD5E1] px-2 py-2 text-left font-semibold whitespace-nowrap">Order Number</th>
                  <th className="border border-[#CBD5E1] px-2 py-2 text-left font-semibold whitespace-nowrap">Fabric Type</th>
                  <th className="border border-[#CBD5E1] px-2 py-2 text-left font-semibold whitespace-nowrap">Yarn Count</th>
                  <th className="border border-[#CBD5E1] px-2 py-2 text-left font-semibold whitespace-nowrap">Yarn Lot</th>
                  <th className="border border-[#CBD5E1] px-2 py-2 text-left font-semibold whitespace-nowrap">Spinner</th>
                  <th className="border border-[#CBD5E1] px-2 py-2 text-right font-semibold whitespace-nowrap">Req. Qty (kg)</th>
                  <th className="border border-[#CBD5E1] px-2 py-2 text-right font-semibold whitespace-nowrap">Issued Qty (kg)</th>
                  <th className="border border-[#CBD5E1] px-2 py-2 text-center font-semibold whitespace-nowrap w-20">ID</th>
                  <th className="border border-[#CBD5E1] px-2 py-2 text-left font-semibold whitespace-nowrap w-28">Location Name</th>
                </tr>
              </thead>
              <tbody>
                {lines.map((row) => (
                  <tr key={row.id}>
                    <td className="border border-[#CBD5E1] px-2 py-2.5 font-mono font-medium whitespace-nowrap">
                      {row.allocated_order_wa}
                    </td>
                    <td className="border border-[#CBD5E1] px-2 py-2.5">{row.fabric_type}</td>
                    <td className="border border-[#CBD5E1] px-2 py-2.5 font-mono whitespace-nowrap">
                      {row.physical_count}
                    </td>
                    <td className="border border-[#CBD5E1] px-2 py-2.5 font-mono whitespace-nowrap">
                      {row.physical_lot}
                    </td>
                    <td className="border border-[#CBD5E1] px-2 py-2.5 whitespace-nowrap">
                      {row.spinner}
                    </td>
                    <td className="border border-[#CBD5E1] px-2 py-2.5 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                      {formatQty(row.required_qty)}
                    </td>
                    <td className="border border-[#CBD5E1] px-2 py-2.5 text-right font-mono tabular-nums whitespace-nowrap">
                      {row.issued_qty > 0 ? formatQty(row.issued_qty) : '—'}
                    </td>
                    <td className="border border-[#CBD5E1] px-2 py-2.5 min-w-[72px]">&nbsp;</td>
                    <td className="border border-[#CBD5E1] px-2 py-2.5 min-w-[100px]">&nbsp;</td>
                  </tr>
                ))}
              </tbody>
              {isMultiLine && (
                <tfoot>
                  <tr className="bg-[#F8FAFC] font-semibold">
                    <td colSpan={5} className="border border-[#CBD5E1] px-2 py-2 text-right">
                      Total ({lines.length} Orders)
                    </td>
                    <td className="border border-[#CBD5E1] px-2 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                      {formatQty(totals.reqSum)}
                    </td>
                    <td className="border border-[#CBD5E1] px-2 py-2 text-right font-mono tabular-nums whitespace-nowrap">
                      {totals.issSum > 0 ? formatQty(totals.issSum) : '—'}
                    </td>
                    <td className="border border-[#CBD5E1] px-2 py-2" />
                    <td className="border border-[#CBD5E1] px-2 py-2" />
                  </tr>
                </tfoot>
              )}
            </table>

            {totals.distinctNotes.length > 0 && (
              <div className="mt-5 rounded border border-[#E2E8F0] bg-[#F8FAFC] p-3 text-xs">
                <div className="font-semibold text-[#334155]">Remarks / Notes</div>
                <p className="mt-1 whitespace-pre-wrap text-[#475569]">
                  {totals.distinctNotes.join('\n')}
                </p>
              </div>
            )}

            <div className="mt-14 grid grid-cols-3 gap-6 text-center text-xs">
              <div>
                <div className="border-t border-[#334155] pt-2 font-medium">Requested By</div>
                <div className="mt-0.5 text-[11px] text-[#64748B]">{requisition.requester_name}</div>
              </div>
              <div>
                <div className="border-t border-[#334155] pt-2 font-medium">Approved By</div>
                <div className="mt-0.5 text-[11px] text-[#64748B]">{totals.approvers || 'Pending'}</div>
              </div>
              <div>
                <div className="border-t border-[#334155] pt-2 font-medium">Issued By (Store)</div>
                <div className="mt-0.5 text-[11px] text-[#64748B]">{totals.issuers || 'Pending'}</div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
