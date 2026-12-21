import { useEffect, useMemo, useState } from 'react';
import { Printer, X } from 'lucide-react';
import { formatQty } from '../lib/date';
import { requireSupabase } from '../lib/supabase';
import type { RequisitionRow } from '../types';

interface ChallanPrintModalProps {
  requisition: RequisitionRow | null;
  onClose: () => void;
}

const MIN_MRS_ROWS = 10;

const UNIT_COMPANY_MAP: Record<string, string> = {
  EKL: 'Epyllion Knitex Limited.',
  EFL: 'Epyllion Fabrics Limited.',
  'EFL-02': 'Epyllion Fabrics Limited-02',
  EXT: 'Epyllion Fabric Limited-Extension',
  'ESL-EXT': 'Epyllion Style Limited-Extension',
  'ESL-EXT-02': 'Epyllion Style Limited-Extension 02',
};

function resolveCompanyName(unit?: string | null): string {
  const raw = (unit ?? '').trim();
  if (!raw) return 'Epyllion Fabrics Limited.';
  const normalized = raw.toUpperCase().replace(/\s+/g, '-');
  if (UNIT_COMPANY_MAP[normalized]) return UNIT_COMPANY_MAP[normalized];
  const compact = raw.toUpperCase().replace(/\s+/g, '');
  if (compact === 'EFL02') return UNIT_COMPANY_MAP['EFL-02'];
  if (compact === 'ESLEXT') return UNIT_COMPANY_MAP['ESL-EXT'];
  if (compact === 'ESLEXT02') return UNIT_COMPANY_MAP['ESL-EXT-02'];
  return raw;
}

export function ChallanPrintModal({ requisition, onClose }: ChallanPrintModalProps) {
  const [lines, setLines] = useState<RequisitionRow[]>([]);
  const [requesterPhone, setRequesterPhone] = useState('');
  const [loadingLines, setLoadingLines] = useState(false);

  useEffect(() => {
    if (!requisition) {
      setLines([]);
      setRequesterPhone('');
      return;
    }
    let cancelled = false;
    setLines([requisition]);
    setRequesterPhone('');
    setLoadingLines(true);

    (async () => {
      try {
        const client = requireSupabase();
        const [linesRes, userRes] = await Promise.all([
          client
            .from('requisitions')
            .select('*')
            .eq('challan_no', requisition.challan_no)
            .order('line_no', { ascending: true })
            .order('id', { ascending: true }),
          requisition.requester_name
            ? client
                .from('app_users')
                .select('phone_number')
                .eq('user_name', requisition.requester_name)
                .limit(1)
            : Promise.resolve({ data: null, error: null }),
        ]);
        if (!cancelled && !linesRes.error && Array.isArray(linesRes.data) && linesRes.data.length > 0) {
          setLines(linesRes.data as RequisitionRow[]);
        }
        if (!cancelled && !userRes.error && Array.isArray(userRes.data) && userRes.data.length > 0) {
          setRequesterPhone(String((userRes.data[0] as { phone_number?: string }).phone_number ?? '').trim());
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
    const dueSum = lines.reduce((s, r) => {
      const req = Number(r.required_qty || 0);
      const iss = Number(r.issued_qty || 0);
      return s + (iss > 0 ? Math.max(req - iss, 0) : req);
    }, 0);
    const approvers = Array.from(new Set(lines.map((r) => r.approved_by).filter(Boolean))).join(', ');
    const issuers = Array.from(
      new Set(
        lines
          .filter((r) => r.issued_by)
          .map((r) => `${r.issued_by}${r.issued_date ? ` (${r.issued_date})` : ''}`)
      )
    ).join(', ');
    return { reqSum, issSum, dueSum, approvers, issuers };
  }, [lines]);

  if (!requisition) return null;

  const companyName = resolveCompanyName(requisition.assigned_unit);
  const totalSlots = Math.max(MIN_MRS_ROWS, lines.length);
  const paddedRows: Array<RequisitionRow | null> = Array.from(
    { length: totalSlots },
    (_, idx) => lines[idx] ?? null
  );

  return (
    <div
      className="print-only-modal fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="mrs-print-title"
    >
      <div className="flex max-h-[92vh] w-full max-w-6xl flex-col overflow-hidden rounded-lg border border-[#CBD5E1] bg-white shadow-xl">
        <div className="no-print flex items-center justify-between border-b border-[#E2E8F0] px-6 py-4">
          <div>
            <h2 id="mrs-print-title" className="text-base font-semibold text-[#0F172A]">
              Material Requisition Slip (MRS) Preview
            </h2>
            <p className="text-xs text-[#64748B]">
              {loadingLines
                ? 'Loading all order lines for this MRS...'
                : `${lines.length} order line${lines.length === 1 ? '' : 's'} on this MRS · A4 landscape print layout.`}
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A5F] px-3.5 py-2 text-xs font-medium text-white transition-colors hover:bg-[#162C49] whitespace-nowrap shrink-0"
            >
              <Printer className="h-3.5 w-3.5" />
              Print MRS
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

        <div className="overflow-auto p-6">
          <div className="print-sheet mx-auto min-w-[820px] border border-[#0F172A] bg-white px-8 py-6 text-[#0F172A]">
            {/* Top Header matching the MRS paper slip */}
            <div className="grid grid-cols-[1fr_auto_1fr] items-start gap-4">
              <div />
              <div className="text-center">
                <h1 className="text-2xl font-bold tracking-tight leading-tight text-[#0F172A] whitespace-nowrap">
                  {companyName}
                </h1>
                <p className="mt-0.5 text-xs font-medium text-[#1E293B]">
                  Banglabazar, Gazipur
                </p>
                <p className="mt-1 text-sm font-semibold text-[#0F172A]">
                  Daily Yarn Requisition Slip (MRS)
                </p>
              </div>
              <div className="justify-self-end text-left text-xs leading-6">
                <div>
                  <span className="font-semibold">MRS No:-</span>{' '}
                  <span className="font-mono font-semibold tabular-nums">
                    {requisition.challan_no}
                  </span>
                </div>
                <div>
                  <span className="font-semibold">Date:</span>{' '}
                  <span className="font-mono tabular-nums">{requisition.created_date}</span>
                </div>
              </div>
            </div>

            {/* Requestor Name & Phone No */}
            <div className="mt-4 flex items-center justify-between gap-8 text-xs font-semibold">
              <div className="flex items-baseline gap-1.5">
                <span>Requestor Name:-</span>
                <span className="inline-block min-w-[180px] border-b border-dotted border-[#0F172A] px-1 font-medium">
                  {requisition.requester_name}
                </span>
              </div>
              <div className="flex items-baseline gap-1.5">
                <span>Phone No:-</span>
                <span className="inline-block min-w-[160px] border-b border-dotted border-[#0F172A] px-1 font-mono font-medium">
                  {requesterPhone || '\u00A0'}
                </span>
              </div>
            </div>

            {/* 11-column, minimum 10-row MRS table */}
            <table className="mt-2.5 w-full border-collapse border border-[#0F172A] text-[11px]">
              <thead>
                <tr className="bg-[#F8FAFC]">
                  <th className="w-10 border border-[#0F172A] px-1.5 py-2 text-center font-semibold">
                    Sl No
                  </th>
                  <th className="w-20 border border-[#0F172A] px-1.5 py-2 text-center font-semibold">
                    W/O
                  </th>
                  <th className="w-28 border border-[#0F172A] px-1.5 py-2 text-center font-semibold">
                    Fabrics Type
                  </th>
                  <th className="border border-[#0F172A] px-2 py-2 text-center font-semibold">
                    Count of yarn
                  </th>
                  <th className="w-16 border border-[#0F172A] px-1.5 py-2 text-center font-semibold">
                    Lot
                  </th>
                  <th className="w-20 border border-[#0F172A] px-1.5 py-2 text-center font-semibold">
                    Brand
                  </th>
                  <th className="w-20 border border-[#0F172A] px-1.5 py-2 text-center font-semibold leading-tight">
                    Required
                    <br />
                    Qty (Kg)
                  </th>
                  <th className="w-20 border border-[#0F172A] px-1.5 py-2 text-center font-semibold leading-tight">
                    Issue
                    <br />
                    Due (Kgs)
                  </th>
                  <th className="w-20 border border-[#0F172A] px-1.5 py-2 text-center font-semibold leading-tight">
                    Issued
                    <br />
                    Qty. (Kg)
                  </th>
                  <th className="w-24 border border-[#0F172A] px-1.5 py-2 text-center font-semibold">
                    Location
                  </th>
                  <th className="w-28 border border-[#0F172A] px-1.5 py-2 text-center font-semibold">
                    Remarks
                  </th>
                </tr>
              </thead>
              <tbody>
                {paddedRows.map((row, idx) => {
                  const reqVal = row ? Number(row.required_qty || 0) : 0;
                  const issVal = row ? Number(row.issued_qty || 0) : 0;
                  const dueVal = row ? (issVal > 0 ? Math.max(reqVal - issVal, 0) : reqVal) : 0;
                  const noteText = row ? (row.notes || '').replace(/\s+/g, ' ').trim() : '';

                  return (
                    <tr key={row ? row.id : `blank-${idx}`} className="h-8">
                      <td className="border border-[#0F172A] px-1.5 py-1.5 text-center font-mono tabular-nums">
                        {idx + 1}
                      </td>
                      <td className="border border-[#0F172A] px-1.5 py-1.5 text-center font-mono whitespace-nowrap">
                        {row ? row.allocated_order_wa : ''}
                      </td>
                      <td className="border border-[#0F172A] px-1.5 py-1.5 text-left">
                        {row ? row.fabric_type : ''}
                      </td>
                      <td className="border border-[#0F172A] px-2 py-1.5 text-left font-mono">
                        {row ? row.physical_count : ''}
                      </td>
                      <td className="border border-[#0F172A] px-1.5 py-1.5 text-center font-mono whitespace-nowrap">
                        {row ? row.physical_lot : ''}
                      </td>
                      <td className="border border-[#0F172A] px-1.5 py-1.5 text-center whitespace-nowrap">
                        {row ? row.spinner : ''}
                      </td>
                      <td className="border border-[#0F172A] px-1.5 py-1.5 text-right font-mono tabular-nums whitespace-nowrap">
                        {row ? formatQty(reqVal) : ''}
                      </td>
                      <td className="border border-[#0F172A] px-1.5 py-1.5 text-right font-mono tabular-nums whitespace-nowrap">
                        {row && dueVal > 0 ? formatQty(dueVal) : ''}
                      </td>
                      <td className="border border-[#0F172A] px-1.5 py-1.5 text-right font-mono font-semibold tabular-nums whitespace-nowrap">
                        {row && issVal > 0 ? formatQty(issVal) : ''}
                      </td>
                      <td className="border border-[#0F172A] px-1.5 py-1.5">&nbsp;</td>
                      <td className="border border-[#0F172A] px-1.5 py-1.5 text-[10px] leading-tight">
                        {noteText}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>

            {/* Total Box aligned directly below the quantity columns */}
            <div className="mt-2.5 flex items-center justify-end gap-2 text-xs">
              <span className="font-semibold">Total =</span>
              <div className="flex min-w-[110px] items-center justify-end border border-[#0F172A] px-3 py-1 font-mono font-semibold tabular-nums">
                {totals.issSum > 0 ? formatQty(totals.issSum) : formatQty(totals.reqSum)}
              </div>
              <span className="text-[10px] text-[#475569] tabular-nums">
                (Req: {formatQty(totals.reqSum)} · Due: {formatQty(totals.dueSum)} · Issued:{' '}
                {totals.issSum > 0 ? formatQty(totals.issSum) : '0.00'} Kg)
              </span>
            </div>

            {/* Bottom Signature Row */}
            <div className="mt-14 grid grid-cols-3 items-start gap-12 text-xs">
              <div className="flex flex-col items-start">
                <div className="w-40 border-t border-[#0F172A] pt-1.5 text-center font-bold">
                  Requestor
                </div>
                <div className="w-40 pt-0.5 text-center text-[10px] text-[#475569]">
                  {requisition.requester_name}
                </div>
              </div>
              <div className="flex flex-col items-center">
                <div className="w-36 border-t border-[#0F172A] pt-1.5 text-center">
                  <span className="inline-block border border-[#0F172A] px-3 py-0.5 font-semibold">
                    Issued By
                  </span>
                </div>
                {totals.issuers && (
                  <div className="pt-0.5 text-center text-[10px] text-[#475569]">
                    {totals.issuers}
                  </div>
                )}
              </div>
              <div className="flex flex-col items-end">
                <div className="w-36 border-t border-[#0F172A] pt-1.5 text-center">
                  <span className="inline-block border border-[#0F172A] px-3 py-0.5 font-semibold">
                    Approved By
                  </span>
                </div>
                {totals.approvers && (
                  <div className="w-36 pt-0.5 text-center text-[10px] text-[#475569]">
                    {totals.approvers}
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
