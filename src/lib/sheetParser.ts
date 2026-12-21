import { parseNumberSafe } from './date';
import {
  loadSheetJS,
  type SheetJSReadOptions,
  type SheetJSStatic,
  type SheetJSWorkBook,
} from './sheetLoader';

export interface ParsedStockInsertRow {
  upload_date: string;
  allocated_order_wa: string;
  spinner: string;
  physical_lot: string;
  physical_count: string;
  order_status: string;
  shipment_closed: string;
  issued_qty: number;
  excess_issue: number;
  net_received_qty: number;
  stock_qty: number;
}

export interface StockParseResult {
  sheetName: string;
  headerRowIndex: number; // 1-indexed for user display
  totalRawRows: number;
  skippedBlankRows: number;
  ignoredDefinedNames: string[];
  detectedColumns: Record<string, string>;
  rows: ParsedStockInsertRow[];
}

const HEADER_MARKERS = [
  'allocated order wa',
  'physical lot',
  'physical count',
  'spinner',
  'stock qty',
];

type TargetField =
  | 'allocated_order_wa'
  | 'spinner'
  | 'physical_lot'
  | 'physical_count'
  | 'order_status'
  | 'shipment_closed'
  | 'issued_qty'
  | 'excess_issue'
  | 'net_received_qty'
  | 'stock_qty';

const FIELD_ALIASES: Record<TargetField, string[]> = {
  allocated_order_wa: [
    'allocated order wa',
    'allocated order / wa',
    'allocated_order_wa',
    'allocated order',
    'order wa',
    'order no',
    'order number',
    'work order',
    'wa',
    'order',
  ],
  spinner: [
    'spinner',
    'spinner name',
    'mill',
    'supplier',
    'brand',
  ],
  physical_lot: [
    'physical lot',
    'physical_lot',
    'yarn lot',
    'lot no',
    'lot number',
    'lot',
  ],
  physical_count: [
    'physical count',
    'physical_count',
    'yarn count',
    'count',
  ],
  order_status: [
    'order status',
    'order_status',
    'status',
  ],
  shipment_closed: [
    'shipment closed',
    'shipment_closed',
    'ship closed',
    'shipment status',
    'closed',
  ],
  issued_qty: [
    'issued qty',
    'issued_qty',
    'issue qty',
    'total issued',
    'issued',
    'issue',
  ],
  excess_issue: [
    'excess issue',
    'excess_issue',
    'excess qty',
    'excess',
  ],
  net_received_qty: [
    'net received',
    'net_received',
    'net received qty',
    'net_received_qty',
    'net recv',
    'net receive',
    'received qty',
    'total received',
    'received',
  ],
  stock_qty: [
    'stock qty',
    'stock_qty',
    'current stock',
    'closing stock',
    'balance stock',
    'balance qty',
    'available stock',
    'stock',
    'balance',
  ],
};

function normHeader(val: unknown): string {
  return String(val ?? '')
    .toLowerCase()
    .replace(/[_/\\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function arrayBufferToBinaryString(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let result = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    result += String.fromCharCode(...slice);
  }
  return result;
}

function matchColumnIndices(headerCells: unknown[]): {
  indices: Partial<Record<TargetField, number>>;
  labels: Record<string, string>;
} {
  const normalizedHeaders = headerCells.map(normHeader);
  const indices: Partial<Record<TargetField, number>> = {};
  const labels: Record<string, string> = {};
  const usedCols = new Set<number>();

  // Pass 1: exact alias matches
  (Object.keys(FIELD_ALIASES) as TargetField[]).forEach((field) => {
    const aliases = FIELD_ALIASES[field];
    for (const alias of aliases) {
      const idx = normalizedHeaders.findIndex((h, i) => !usedCols.has(i) && h === alias);
      if (idx !== -1) {
        indices[field] = idx;
        labels[field] = String(headerCells[idx] ?? '').trim();
        usedCols.add(idx);
        break;
      }
    }
  });

  // Pass 2: substring matches for any unmapped fields (preferring longer aliases)
  (Object.keys(FIELD_ALIASES) as TargetField[]).forEach((field) => {
    if (indices[field] !== undefined) return;
    const aliases = FIELD_ALIASES[field];
    for (const alias of aliases) {
      if (alias.length < 4) continue;
      const idx = normalizedHeaders.findIndex((h, i) => !usedCols.has(i) && h.includes(alias));
      if (idx !== -1) {
        indices[field] = idx;
        labels[field] = String(headerCells[idx] ?? '').trim();
        usedCols.add(idx);
        break;
      }
    }
  });

  return { indices, labels };
}

function detectHeaderRow(grid: unknown[][]): number {
  const scanLimit = Math.min(15, grid.length);
  let bestRow = -1;
  let bestScore = -1;

  for (let r = 0; r < scanLimit; r++) {
    const row = grid[r];
    if (!Array.isArray(row)) continue;
    const joinedCells = row.map(normHeader).filter(Boolean);
    if (joinedCells.length === 0) continue;

    let markerHits = 0;
    for (const marker of HEADER_MARKERS) {
      if (joinedCells.some((cell) => cell === marker || cell.includes(marker))) {
        markerHits += 1;
      }
    }

    const { indices } = matchColumnIndices(row);
    const mappedCount = Object.keys(indices).length;
    const score = markerHits * 10 + mappedCount;

    if (score > bestScore && (markerHits >= 1 || mappedCount >= 3)) {
      bestScore = score;
      bestRow = r;
    }
  }

  return bestRow;
}

function readWorkbookWithoutDefinedNameNoise(
  XLSX: SheetJSStatic,
  data: ArrayBuffer | Uint8Array | string,
  opts: SheetJSReadOptions,
  ignoredNames: Set<string>
): SheetJSWorkBook {
  const origError = console.error;
  const origWarn = console.warn;

  const isSheetJsNameNoise = (args: unknown[]): boolean => {
    const text = args.map((a) => (typeof a === 'string' ? a : String(a ?? ''))).join(' ');
    const match = text.match(/could not parse defined name\s+([^\s,;]+)/i);
    if (match) {
      ignoredNames.add(match[1]);
      return true;
    }
    return /unsupported\s+ptg|could not parse defined name/i.test(text);
  };

  console.error = (...args: unknown[]) => {
    if (isSheetJsNameNoise(args)) return;
    origError.apply(console, args);
  };
  console.warn = (...args: unknown[]) => {
    if (isSheetJsNameNoise(args)) return;
    origWarn.apply(console, args);
  };

  try {
    return XLSX.read(data, opts);
  } finally {
    console.error = origError;
    console.warn = origWarn;
  }
}

export async function parseStockFile(file: File, uploadDate: string): Promise<StockParseResult> {
  const XLSX = await loadSheetJS();
  const baseReadOpts = {
    cellDates: false,
    cellFormula: false,
    cellNF: false,
    cellStyles: false,
    cellHTML: false,
    bookDeps: false,
    WTF: false,
  };

  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  const ignoredNames = new Set<string>();
  let workbook: SheetJSWorkBook;

  if (ext === 'csv') {
    const text = await file.text();
    workbook = readWorkbookWithoutDefinedNameNoise(
      XLSX,
      text,
      { ...baseReadOpts, type: 'string' },
      ignoredNames
    );
  } else {
    const buffer = await file.arrayBuffer();
    try {
      workbook = readWorkbookWithoutDefinedNameNoise(
        XLSX,
        new Uint8Array(buffer),
        { ...baseReadOpts, type: 'array' },
        ignoredNames
      );
    } catch {
      // Binary-string fallback avoids Unsupported PtgList errors on certain .xlsb Excel Tables
      const binStr = arrayBufferToBinaryString(buffer);
      workbook = readWorkbookWithoutDefinedNameNoise(
        XLSX,
        binStr,
        { ...baseReadOpts, type: 'binary' },
        ignoredNames
      );
    }
  }

  if (!workbook.SheetNames || workbook.SheetNames.length === 0) {
    throw new Error('The uploaded workbook contains no readable sheets.');
  }

  let selectedSheetName = workbook.SheetNames[0];
  let selectedGrid: unknown[][] = [];
  let headerRowIdx = -1;

  // Prefer the first sheet where a valid header row is auto-detected
  for (const name of workbook.SheetNames) {
    const sheet = workbook.Sheets[name];
    const grid = XLSX.utils.sheet_to_json(sheet, {
      header: 1,
      defval: '',
      raw: true,
      blankrows: false,
    });
    const detected = detectHeaderRow(grid);
    if (detected !== -1) {
      selectedSheetName = name;
      selectedGrid = grid;
      headerRowIdx = detected;
      break;
    }
  }

  if (headerRowIdx === -1) {
    throw new Error(
      'Could not detect header row in the first 15 rows. Expected columns like Allocated Order WA, Physical Count, Physical Lot, Spinner, Stock Qty.'
    );
  }

  const headerCells = selectedGrid[headerRowIdx] ?? [];
  const { indices, labels } = matchColumnIndices(headerCells);

  if (indices.allocated_order_wa === undefined) {
    throw new Error(
      'Required column "Allocated Order WA" was not found on detected header row ' +
        (headerRowIdx + 1) +
        '.'
    );
  }

  const rows: ParsedStockInsertRow[] = [];
  let skippedBlankRows = 0;
  const dataRows = selectedGrid.slice(headerRowIdx + 1);

  for (const rawRow of dataRows) {
    if (!Array.isArray(rawRow)) {
      skippedBlankRows += 1;
      continue;
    }

    const orderVal = String(rawRow[indices.allocated_order_wa] ?? '').trim();
    const spinnerVal = indices.spinner !== undefined ? String(rawRow[indices.spinner] ?? '').trim() : '';
    const lotVal = indices.physical_lot !== undefined ? String(rawRow[indices.physical_lot] ?? '').trim() : '';
    const countVal = indices.physical_count !== undefined ? String(rawRow[indices.physical_count] ?? '').trim() : '';

    // Filter blank trailing / spacer rows and repeated header rows
    const allEmpty = !orderVal && !spinnerVal && !lotVal && !countVal;
    if (allEmpty || !orderVal) {
      skippedBlankRows += 1;
      continue;
    }

    const normOrder = normHeader(orderVal);
    if (normOrder === 'allocated order wa' || normOrder === 'total' || normOrder === 'grand total') {
      skippedBlankRows += 1;
      continue;
    }

    const orderStatusVal =
      indices.order_status !== undefined ? String(rawRow[indices.order_status] ?? '').trim() : '';
    const shipClosedVal =
      indices.shipment_closed !== undefined ? String(rawRow[indices.shipment_closed] ?? '').trim() : '';

    const issuedQty = indices.issued_qty !== undefined ? parseNumberSafe(rawRow[indices.issued_qty]) : 0;
    const excessIssue = indices.excess_issue !== undefined ? parseNumberSafe(rawRow[indices.excess_issue]) : 0;
    const netReceivedQty =
      indices.net_received_qty !== undefined ? parseNumberSafe(rawRow[indices.net_received_qty]) : 0;
    const stockQty = indices.stock_qty !== undefined ? parseNumberSafe(rawRow[indices.stock_qty]) : 0;

    rows.push({
      upload_date: uploadDate,
      allocated_order_wa: orderVal,
      spinner: spinnerVal,
      physical_lot: lotVal,
      physical_count: countVal,
      order_status: orderStatusVal,
      shipment_closed: shipClosedVal,
      issued_qty: issuedQty,
      excess_issue: excessIssue,
      net_received_qty: netReceivedQty,
      stock_qty: stockQty,
    });
  }

  if (rows.length === 0) {
    throw new Error('Header row was detected, but zero valid data rows were found below it.');
  }

  return {
    sheetName: selectedSheetName,
    headerRowIndex: headerRowIdx + 1,
    totalRawRows: dataRows.length,
    skippedBlankRows,
    ignoredDefinedNames: Array.from(ignoredNames),
    detectedColumns: labels,
    rows,
  };
}
