import { useMemo } from 'react';
import { SearchableComboBox } from './SearchableComboBox';
import type { StockCombination, YarnFilterSelection } from '../types';

interface DependentYarnFiltersProps {
  combinations: StockCombination[];
  availableOrders?: string[];
  availableCounts?: string[];
  availableSpinners?: string[];
  loadingOrder?: boolean;
  onOrderSelected?: (order: string) => void | Promise<void>;
  value: YarnFilterSelection;
  onChange: (next: YarnFilterSelection) => void;
  idPrefix: string;
  required?: boolean;
  disabled?: boolean;
  /** When true, clearing Order resets dependent Count/Lot/Spinner so user starts fresh. */
  resetChildrenOnOrderClear?: boolean;
}

function fastCompare(a: string, b: string): number {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (al < bl) return -1;
  if (al > bl) return 1;
  return 0;
}

function fastOrderCompare(a: string, b: string): number {
  const al = a.trim().toLowerCase();
  const bl = b.trim().toLowerCase();
  const aBlank = al === '(blank)' || al === 'blank';
  const bBlank = bl === '(blank)' || bl === 'blank';
  if (aBlank !== bBlank) return aBlank ? 1 : -1;
  if (al < bl) return -1;
  if (al > bl) return 1;
  return 0;
}

function matchesNorm(rowVal: string, targetLower: string): boolean {
  if (!targetLower) return true;
  return rowVal.trim().toLowerCase() === targetLower;
}

export function DependentYarnFilters({
  combinations,
  availableOrders,
  availableCounts,
  availableSpinners,
  loadingOrder = false,
  onOrderSelected,
  value,
  onChange,
  idPrefix,
  required = false,
  disabled = false,
  resetChildrenOnOrderClear = false,
}: DependentYarnFiltersProps) {
  const selOrder = value.allocated_order_wa.trim().toLowerCase();
  const selCount = value.physical_count.trim().toLowerCase();
  const selLot = value.physical_lot.trim().toLowerCase();
  const selSpinner = value.spinner.trim().toLowerCase();

  const hasFullOrderIndex = Array.isArray(availableOrders) && availableOrders.length > 0;
  const hasFullCountIndex = Array.isArray(availableCounts) && availableCounts.length > 0;
  const hasFullSpinnerIndex = Array.isArray(availableSpinners) && availableSpinners.length > 0;

  // Single-pass extraction for all 4 dependent dropdowns using browser-cached memory (no DB queries, no slow localeCompare)
  const { orderOptions, countOptions, lotOptions, spinnerOptions } = useMemo(() => {
    const orders = new Map<string, string>();
    const counts = new Map<string, string>();
    const lots = new Map<string, string>();
    const spinners = new Map<string, string>();

    for (let i = 0; i < combinations.length; i++) {
      const row = combinations[i];
      const o = row.allocated_order_wa.trim();
      const c = row.physical_count.trim();
      const l = row.physical_lot.trim();
      const s = row.spinner.trim();

      const mOrder = !selOrder || o.toLowerCase() === selOrder;
      const mCount = !selCount || c.toLowerCase() === selCount;
      const mLot = !selLot || l.toLowerCase() === selLot;
      const mSpinner = !selSpinner || s.toLowerCase() === selSpinner;

      if (o && mCount && mLot && mSpinner) {
        const key = o.toLowerCase();
        if (!orders.has(key)) orders.set(key, o);
      }
      if (c && mOrder && mLot && mSpinner) {
        const key = c.toLowerCase();
        if (!counts.has(key)) counts.set(key, c);
      }
      if (l && mOrder && mCount && mSpinner) {
        const key = l.toLowerCase();
        if (!lots.has(key)) lots.set(key, l);
      }
      if (s && mOrder && mCount && mLot) {
        const key = s.toLowerCase();
        if (!spinners.has(key)) spinners.set(key, s);
      }
    }

    // Use the full lightweight Tier-1 index when available so orders beyond 50k rows are always selectable
    const useFullOrders = hasFullOrderIndex && !selCount && !selLot && !selSpinner;
    const useFullCounts = hasFullCountIndex && !selOrder && !selLot && !selSpinner;
    const useFullSpinners = hasFullSpinnerIndex && !selOrder && !selCount && !selLot;

    return {
      orderOptions: useFullOrders
        ? availableOrders!
        : hasFullOrderIndex && orders.size === 0 && !selOrder
        ? availableOrders!
        : Array.from(orders.values()).sort(fastOrderCompare),
      countOptions: useFullCounts
        ? availableCounts!
        : Array.from(counts.values()).sort(fastCompare),
      lotOptions: Array.from(lots.values()).sort(fastCompare),
      spinnerOptions: useFullSpinners
        ? availableSpinners!
        : Array.from(spinners.values()).sort(fastCompare),
    };
  }, [
    combinations,
    availableOrders,
    availableCounts,
    availableSpinners,
    hasFullOrderIndex,
    hasFullCountIndex,
    hasFullSpinnerIndex,
    selOrder,
    selCount,
    selLot,
    selSpinner,
  ]);

  function pruneInvalid(next: YarnFilterSelection): YarnFilterSelection {
    const nOrder = next.allocated_order_wa.trim().toLowerCase();
    const nCount = next.physical_count.trim().toLowerCase();
    const nLot = next.physical_lot.trim().toLowerCase();
    const nSpinner = next.spinner.trim().toLowerCase();

    let countOk = !nCount;
    let lotOk = !nLot;
    let spinnerOk = !nSpinner;

    for (let i = 0; i < combinations.length; i++) {
      const row = combinations[i];
      const mO = matchesNorm(row.allocated_order_wa, nOrder);
      const mC = matchesNorm(row.physical_count, nCount);
      const mL = matchesNorm(row.physical_lot, nLot);
      const mS = matchesNorm(row.spinner, nSpinner);

      if (!countOk && mO && mL && mS && row.physical_count.trim().toLowerCase() === nCount) countOk = true;
      if (!lotOk && mO && mC && mS && row.physical_lot.trim().toLowerCase() === nLot) lotOk = true;
      if (!spinnerOk && mO && mC && mL && row.spinner.trim().toLowerCase() === nSpinner) spinnerOk = true;
      if (countOk && lotOk && spinnerOk) break;
    }

    return {
      allocated_order_wa: next.allocated_order_wa,
      physical_count: countOk ? next.physical_count : '',
      physical_lot: lotOk ? next.physical_lot : '',
      spinner: spinnerOk ? next.spinner : '',
    };
  }

  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <SearchableComboBox
        id={`${idPrefix}-order`}
        label="Order Number"
        placeholder="Select or search Order WA"
        options={orderOptions}
        value={value.allocated_order_wa}
        onChange={(nextOrder) => {
          if (!nextOrder && resetChildrenOnOrderClear) {
            onChange({ allocated_order_wa: '', physical_count: '', physical_lot: '', spinner: '' });
            return;
          }
          if (nextOrder && onOrderSelected) {
            // Reset children when switching to a brand-new order so dependent options populate cleanly
            const switchingOrder = nextOrder.trim().toLowerCase() !== value.allocated_order_wa.trim().toLowerCase();
            if (switchingOrder && resetChildrenOnOrderClear) {
              onChange({ allocated_order_wa: nextOrder, physical_count: '', physical_lot: '', spinner: '' });
            } else {
              onChange(pruneInvalid({ ...value, allocated_order_wa: nextOrder }));
            }
            void onOrderSelected(nextOrder);
          } else {
            onChange(pruneInvalid({ ...value, allocated_order_wa: nextOrder }));
          }
        }}
        required={required}
        disabled={disabled}
        mono
        emptyText="No orders available"
      />
      <SearchableComboBox
        id={`${idPrefix}-count`}
        label="Yarn Count"
        placeholder={loadingOrder ? 'Loading counts...' : 'Select Yarn Count'}
        options={countOptions}
        value={value.physical_count}
        onChange={(nextCount) => onChange(pruneInvalid({ ...value, physical_count: nextCount }))}
        required={required}
        disabled={disabled}
        mono
        emptyText={
          loadingOrder
            ? 'Loading counts for this order...'
            : value.allocated_order_wa
            ? 'No counts for this order'
            : 'No counts available'
        }
      />
      <SearchableComboBox
        id={`${idPrefix}-lot`}
        label="Yarn Lot"
        placeholder={loadingOrder ? 'Loading lots...' : 'Select Yarn Lot'}
        options={lotOptions}
        value={value.physical_lot}
        onChange={(nextLot) => onChange(pruneInvalid({ ...value, physical_lot: nextLot }))}
        required={required}
        disabled={disabled}
        mono
        emptyText={
          loadingOrder
            ? 'Loading lots for this order...'
            : value.allocated_order_wa
            ? 'No lots matching selection'
            : 'Select an Order first or no lots'
        }
      />
      <SearchableComboBox
        id={`${idPrefix}-spinner`}
        label="Spinner"
        placeholder={loadingOrder ? 'Loading spinners...' : 'Select Spinner'}
        options={spinnerOptions}
        value={value.spinner}
        onChange={(nextSpinner) => onChange(pruneInvalid({ ...value, spinner: nextSpinner }))}
        required={required}
        disabled={disabled}
        emptyText={
          loadingOrder
            ? 'Loading spinners for this order...'
            : value.allocated_order_wa
            ? 'No spinners matching selection'
            : 'No spinners available'
        }
      />
    </div>
  );
}
