import { useState } from 'react';
import { Trash2 } from 'lucide-react';

interface InlineDeleteButtonProps {
  label?: string;
  confirmLabel?: string;
  busy?: boolean;
  onConfirm: () => Promise<void> | void;
  title?: string;
}

export function InlineDeleteButton({
  label = 'Delete',
  confirmLabel = 'Confirm',
  busy = false,
  onConfirm,
  title = 'Delete permanently',
}: InlineDeleteButtonProps) {
  const [confirming, setConfirming] = useState(false);

  if (confirming) {
    return (
      <span className="inline-flex items-center gap-1 whitespace-nowrap shrink-0">
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            await onConfirm();
            setConfirming(false);
          }}
          className="rounded bg-[#B91C1C] px-2 py-1 text-[11px] font-medium text-white hover:bg-[#991B1B] disabled:opacity-50 whitespace-nowrap shrink-0"
        >
          {busy ? '...' : confirmLabel}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setConfirming(false)}
          className="rounded border border-[#CBD5E1] bg-white px-2 py-1 text-[11px] font-medium text-[#334155] hover:bg-[#F1F5F9] whitespace-nowrap shrink-0"
        >
          No
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      disabled={busy}
      title={title}
      onClick={() => setConfirming(true)}
      className="inline-flex items-center gap-1 rounded border border-[#FECACA] bg-white px-2 py-1 text-[11px] font-medium text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-50 whitespace-nowrap shrink-0"
    >
      <Trash2 className="h-3 w-3" />
      {label}
    </button>
  );
}
