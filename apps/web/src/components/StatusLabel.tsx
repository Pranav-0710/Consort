import { useEffect, useId, useState } from 'react';

import type { StatusText } from '../status';

/**
 * A status label whose meaning shows on hover, on keyboard focus and on click. The meaning is
 * always the label's accessible description, so screen reader users get it without hovering.
 * Escape dismisses it wherever focus is (WCAG 1.4.13), and pointer users can move onto the tip
 * without it closing.
 */
export function StatusLabel({ status, tone }: { status: StatusText; tone?: 'neutral' | 'attention' }) {
  const tipId = useId();
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);

  return (
    <span
      className="status-label"
      data-tone={tone ?? 'neutral'}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        className="status-label__trigger"
        aria-describedby={tipId}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setOpen(true)}
      >
        {status.label}
      </button>
      <span role="tooltip" id={tipId} className="status-label__tip" hidden={!open}>
        {status.meaning}
      </span>
    </span>
  );
}
