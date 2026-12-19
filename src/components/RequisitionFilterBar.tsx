import { Download, X } from 'lucide-react';
import type { RequisitionStatus } from '../types';

export interface RequisitionFilterState {
  date: string;
  challan: string;
  order: string;
  count: string;
  fabric: string;
  status: 'All' | RequisitionStatus;
}

export const EMPTY_REQ_FILTERS: RequisitionFilterState = {
  date: '',
  challan: '',
  order: '',
  count: '',
  fabric: '',
  status: 'All',
};

interface RequisitionFilterBarProps {
  value: RequisitionFilterState;
  onChange: (next: RequisitionFilterState) => void;
  statusOptions: Array<{ value: 'All' | RequisitionStatus; label: string; count?: number }>;
  onDownloadExcel: () => void;
  exportDisabled?: boolean;
  exporting?: boolean;
  idPrefix: string;
  /** Optional datalist suggestions pulled directly from browser-cached rows (zero DB queries). */
  orderSuggestions?: string[];
  countSuggestions?: string[];
  fabricSuggestions?: string[];
}

export function RequisitionFilterBar({
  value,
  onChange,
  statusOptions,
  onDownloadExcel,
  exportDisabled = false,
  exporting = false,
  idPrefix,
  orderSuggestions = [],
  countSuggestions = [],
  fabricSuggestions = [],
}: RequisitionFilterBarProps) {
  const hasFilters = Boolean(
    value.date || value.challan || value.order || value.count || value.fabric || value.status !== 'All'
  );

  function setField<K extends keyof RequisitionFilterState>(key: K, fieldVal: RequisitionFilterState[K]) {
    onChange({ ...value, [key]: fieldVal });
  }

  return (
    <div className="space-y-3 border-b border-[#E2E8F0] bg-[#F8FAFC] px-4 py-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap gap-1 rounded-lg border border-[#CBD5E1] bg-[#E2E8F0]/60 p-1">
          {statusOptions.map((opt) => (
            <button
              key={opt.value}
              type="button"
              onClick={() => setField('status', opt.value)}
              className={`rounded-md px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 active:scale-[0.98] ${
                value.status === opt.value
                  ? 'bg-white text-[#0F172A] shadow-sm'
                  : 'text-[#475569] hover:text-[#0F172A]'
              }`}
            >
              {opt.label}
              {opt.count !== undefined && (
                <span className="ml-1 font-mono text-[11px] text-[#64748B] tabular-nums">{opt.count}</span>
              )}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-2">
          {hasFilters && (
            <button
              type="button"
              onClick={() => onChange({ ...EMPTY_REQ_FILTERS, status: value.status === 'All' ? 'All' : statusOptions[0]?.value ?? 'All' })}
              className="inline-flex items-center gap-1 rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs font-medium text-[#475569] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
            >
              <X className="h-3 w-3" />
              Clear Filters
            </button>
          )}
          <button
            type="button"
            disabled={exportDisabled || exporting}
            onClick={onDownloadExcel}
            className="inline-flex items-center gap-1.5 rounded-md bg-[#15803D] px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-[#166534] disabled:opacity-50 whitespace-nowrap shrink-0 active:scale-[0.98]"
          >
            <Download className="h-3.5 w-3.5" />
            {exporting ? 'Exporting...' : 'Download Excel'}
          </button>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5">
        <div>
          <label htmlFor={`${idPrefix}-f-date`} className="block text-[11px] font-medium text-[#475569]">
            Date
          </label>
          <input
            id={`${idPrefix}-f-date`}
            type="date"
            value={value.date}
            onChange={(e) => setField('date', e.target.value)}
            className="mt-1 w-full rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 font-mono text-xs text-[#0F172A] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
          />
        </div>

        <div>
          <label htmlFor={`${idPrefix}-f-challan`} className="block text-[11px] font-medium text-[#475569]">
            Challan No
          </label>
          <input
            id={`${idPrefix}-f-challan`}
            type="search"
            value={value.challan}
            onChange={(e) => setField('challan', e.target.value)}
            placeholder="e.g. CHL-20261219"
            className="mt-1 w-full rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 font-mono text-xs text-[#0F172A] placeholder:font-sans placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
          />
        </div>

        <div>
          <label htmlFor={`${idPrefix}-f-order`} className="block text-[11px] font-medium text-[#475569]">
            Order WA
          </label>
          <input
            id={`${idPrefix}-f-order`}
            type="search"
            list={`${idPrefix}-orders-list`}
            value={value.order}
            onChange={(e) => setField('order', e.target.value)}
            placeholder="Filter Order WA"
            className="mt-1 w-full rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 font-mono text-xs text-[#0F172A] placeholder:font-sans placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
          />
          {orderSuggestions.length > 0 && (
            <datalist id={`${idPrefix}-orders-list`}>
              {orderSuggestions.slice(0, 100).map((o) => (
                <option key={o} value={o} />
              ))}
            </datalist>
          )}
        </div>

        <div>
          <label htmlFor={`${idPrefix}-f-count`} className="block text-[11px] font-medium text-[#475569]">
            Yarn Count
          </label>
          <input
            id={`${idPrefix}-f-count`}
            type="search"
            list={`${idPrefix}-counts-list`}
            value={value.count}
            onChange={(e) => setField('count', e.target.value)}
            placeholder="Filter Yarn Count"
            className="mt-1 w-full rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 font-mono text-xs text-[#0F172A] placeholder:font-sans placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
          />
          {countSuggestions.length > 0 && (
            <datalist id={`${idPrefix}-counts-list`}>
              {countSuggestions.slice(0, 100).map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          )}
        </div>

        <div>
          <label htmlFor={`${idPrefix}-f-fabric`} className="block text-[11px] font-medium text-[#475569]">
            Fabric Type
          </label>
          <input
            id={`${idPrefix}-f-fabric`}
            type="search"
            list={`${idPrefix}-fabrics-list`}
            value={value.fabric}
            onChange={(e) => setField('fabric', e.target.value)}
            placeholder="Filter Fabric Type"
            className="mt-1 w-full rounded-md border border-[#CBD5E1] bg-white px-2.5 py-1.5 text-xs text-[#0F172A] placeholder:text-[#94A3B8] focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15"
          />
          {fabricSuggestions.length > 0 && (
            <datalist id={`${idPrefix}-fabrics-list`}>
              {fabricSuggestions.slice(0, 100).map((f) => (
                <option key={f} value={f} />
              ))}
            </datalist>
          )}
        </div>
      </div>
    </div>
  );
}
