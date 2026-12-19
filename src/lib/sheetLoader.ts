const SHEETJS_CDN_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';

export interface SheetJSReadOptions {
  type: 'array' | 'binary' | 'string';
  cellDates?: boolean;
  cellFormula?: boolean;
  cellNF?: boolean;
  cellStyles?: boolean;
  cellHTML?: boolean;
  bookDeps?: boolean;
  WTF?: boolean;
}

export interface SheetJSWorkBook {
  SheetNames: string[];
  Sheets: Record<string, unknown>;
}

export interface SheetJSStatic {
  read: (data: ArrayBuffer | Uint8Array | string, opts: SheetJSReadOptions) => SheetJSWorkBook;
  writeFile: (wb: SheetJSWorkBook, filename: string) => void;
  utils: {
    sheet_to_json: (
      sheet: unknown,
      opts: { header: 1; defval: string; raw: boolean; blankrows?: boolean }
    ) => unknown[][];
    json_to_sheet: (data: Record<string, unknown>[]) => unknown;
    book_new: () => SheetJSWorkBook;
    book_append_sheet: (wb: SheetJSWorkBook, ws: unknown, name: string) => void;
  };
}

declare global {
  interface Window {
    XLSX?: SheetJSStatic;
  }
}

let sheetJsPromise: Promise<SheetJSStatic> | null = null;

export function loadSheetJS(): Promise<SheetJSStatic> {
  if (typeof window !== 'undefined' && window.XLSX) {
    return Promise.resolve(window.XLSX);
  }
  if (sheetJsPromise) return sheetJsPromise;

  sheetJsPromise = new Promise<SheetJSStatic>((resolve, reject) => {
    const existing = document.querySelector<HTMLScriptElement>(`script[src="${SHEETJS_CDN_URL}"]`);
    if (existing) {
      existing.addEventListener('load', () => {
        if (window.XLSX) resolve(window.XLSX);
        else reject(new Error('SheetJS 0.20.3 failed to initialize on window.'));
      });
      existing.addEventListener('error', () => {
        sheetJsPromise = null;
        reject(new Error('Failed to load SheetJS 0.20.3 from CDN. Check internet connectivity.'));
      });
      return;
    }

    const script = document.createElement('script');
    script.src = SHEETJS_CDN_URL;
    script.async = true;
    script.crossOrigin = 'anonymous';
    script.onload = () => {
      if (window.XLSX) {
        resolve(window.XLSX);
      } else {
        sheetJsPromise = null;
        reject(new Error('SheetJS 0.20.3 loaded but XLSX global was unavailable.'));
      }
    };
    script.onerror = () => {
      sheetJsPromise = null;
      reject(new Error('Could not load SheetJS 0.20.3. Verify CDN access and retry.'));
    };
    document.head.appendChild(script);
  });

  return sheetJsPromise;
}
