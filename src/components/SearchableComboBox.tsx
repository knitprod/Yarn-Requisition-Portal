import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';

interface SearchableComboBoxProps {
  id?: string;
  label: string;
  placeholder?: string;
  options: string[];
  value: string;
  onChange: (value: string) => void;
  required?: boolean;
  disabled?: boolean;
  mono?: boolean;
  emptyText?: string;
  /** If true, allows typing a custom value not currently in options list (still shows matches). */
  allowCustomValue?: boolean;
}

export function SearchableComboBox({
  id,
  label,
  placeholder = 'Search or select...',
  options,
  value,
  onChange,
  required = false,
  disabled = false,
  mono = false,
  emptyText = 'No matching options',
  allowCustomValue = false,
}: SearchableComboBoxProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [query, setQuery] = useState(value);
  const [highlightIdx, setHighlightIdx] = useState(0);
  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    function handleOutside(e: PointerEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
        if (!allowCustomValue) {
          setQuery(value);
        } else if (query !== value) {
          onChange(query.trim());
        }
      }
    }
    document.addEventListener('pointerdown', handleOutside);
    return () => document.removeEventListener('pointerdown', handleOutside);
  }, [allowCustomValue, onChange, query, value]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options.slice(0, 120);
    // Prioritize prefix matches, then substring matches
    const prefix: string[] = [];
    const contains: string[] = [];
    for (const opt of options) {
      const lower = opt.toLowerCase();
      if (lower.startsWith(q)) prefix.push(opt);
      else if (lower.includes(q)) contains.push(opt);
      if (prefix.length + contains.length >= 120) break;
    }
    return [...prefix, ...contains];
  }, [options, query]);

  useEffect(() => {
    setHighlightIdx(0);
  }, [filtered.length, isOpen]);

  function handleSelect(opt: string) {
    setQuery(opt);
    onChange(opt);
    setIsOpen(false);
  }

  function handleClear() {
    setQuery('');
    onChange('');
    setIsOpen(true);
    inputRef.current?.focus();
  }

  function handleKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (disabled) return;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!isOpen) {
        setIsOpen(true);
      } else {
        setHighlightIdx((prev) => (filtered.length > 0 ? (prev + 1) % filtered.length : 0));
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (isOpen && filtered.length > 0) {
        setHighlightIdx((prev) => (prev - 1 + filtered.length) % filtered.length);
      }
    } else if (e.key === 'Enter') {
      if (isOpen && filtered[highlightIdx] !== undefined) {
        e.preventDefault();
        handleSelect(filtered[highlightIdx]);
      } else if (allowCustomValue) {
        onChange(query.trim());
        setIsOpen(false);
      }
    } else if (e.key === 'Escape') {
      setIsOpen(false);
      setQuery(value);
    }
  }

  return (
    <div ref={containerRef} className="relative flex flex-col gap-1.5">
      <label
        htmlFor={id}
        className="flex items-center justify-between text-xs font-medium text-[#334155]"
      >
        <span>
          {label}
          {required && <span className="ml-0.5 text-[#B91C1C]">*</span>}
        </span>
        <span className="font-mono text-[11px] font-normal text-[#64748B] tabular-nums">
          {options.length}
        </span>
      </label>

      <div className="relative flex items-center">
        <input
          ref={inputRef}
          id={id}
          type="text"
          enterKeyHint="search"
          value={query}
          disabled={disabled}
          autoComplete="off"
          placeholder={placeholder}
          role="combobox"
          aria-expanded={isOpen}
          aria-autocomplete="list"
          onFocus={() => setIsOpen(true)}
          onChange={(e) => {
            const next = e.target.value;
            setQuery(next);
            setIsOpen(true);
            // Immediately propagate clears or exact matches so dependent filters react live
            if (next.trim() === '') {
              onChange('');
            } else {
              const exact = options.find((o) => o.toLowerCase() === next.trim().toLowerCase());
              if (exact) {
                onChange(exact);
              } else if (allowCustomValue) {
                onChange(next);
              }
            }
          }}
          onKeyDown={handleKeyDown}
          className={`w-full rounded-md border border-[#CBD5E1] bg-white py-2 pl-3 pr-14 text-sm text-[#0F172A] placeholder:text-[#94A3B8] transition-colors focus:border-[#1E3A5F] focus:outline-none focus:ring-2 focus:ring-[#1E3A5F]/15 disabled:bg-[#F1F5F9] disabled:text-[#64748B] ${
            mono ? 'font-mono' : ''
          }`}
        />

        <div className="absolute right-1.5 flex items-center gap-0.5">
          {(query || value) && !disabled && (
            <button
              type="button"
              onClick={handleClear}
              aria-label={`Clear ${label}`}
              title={`Clear ${label}`}
              className="flex h-7 w-7 items-center justify-center rounded text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#0F172A] transition-colors"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              if (isOpen) {
                setIsOpen(false);
              } else {
                setIsOpen(true);
                inputRef.current?.focus();
              }
            }}
            aria-label={`Toggle ${label} options`}
            className="flex h-7 w-7 items-center justify-center rounded text-[#64748B] hover:bg-[#F1F5F9] hover:text-[#0F172A] transition-colors disabled:opacity-50"
          >
            <ChevronDown className={`h-3.5 w-3.5 transition-transform duration-150 ${isOpen ? 'rotate-180' : ''}`} />
          </button>
        </div>
      </div>

      {isOpen && !disabled && (
        <ul
          role="listbox"
          className="absolute left-0 right-0 top-full z-40 mt-1 max-h-60 overflow-y-auto rounded-md border border-[#CBD5E1] bg-white py-1 shadow-lg"
        >
          {filtered.length === 0 ? (
            <li className="px-3 py-2 text-xs text-[#64748B]">{emptyText}</li>
          ) : (
            filtered.map((opt, idx) => {
              const isSelected = opt.toLowerCase() === value.toLowerCase();
              const isHighlighted = idx === highlightIdx;
              return (
                <li
                  key={opt}
                  role="option"
                  aria-selected={isSelected}
                  onClick={() => handleSelect(opt)}
                  onMouseEnter={() => setHighlightIdx(idx)}
                  className={`flex cursor-pointer items-center justify-between px-3 py-2.5 sm:py-1.5 text-sm transition-colors ${
                    mono ? 'font-mono' : ''
                  } ${
                    isSelected
                      ? 'bg-[#1E3A5F]/10 font-medium text-[#1E3A5F]'
                      : isHighlighted
                      ? 'bg-[#F1F5F9] text-[#0F172A]'
                      : 'text-[#334155]'
                  }`}
                >
                  <span className="truncate">{opt}</span>
                  {isSelected && <span className="ml-2 text-xs font-sans text-[#1E3A5F]">Selected</span>}
                </li>
              );
            })
          )}
          {options.length > 120 && filtered.length >= 120 && (
            <li className="border-t border-[#E2E8F0] px-3 py-1.5 text-[11px] text-[#64748B]">
              Showing first 120 matches. Type to narrow further.
            </li>
          )}
        </ul>
      )}
    </div>
  );
}
