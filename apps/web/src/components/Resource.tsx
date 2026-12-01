import type { ReactNode } from 'react';

import type { Resource } from '../data/context';
import { DataUnavailableError } from '../data/source';
import { EXTRA_LABELS } from '../status';
import { StatusLabel } from './StatusLabel';

/** Renders a loaded resource, or says plainly that it is loading or unavailable. */
export function ResourceView<T>({
  resource,
  children,
}: {
  resource: Resource<T>;
  children: (value: T) => ReactNode;
}) {
  if (resource.state === 'loading') {
    return (
      <p role="status" className="muted">
        Loading…
      </p>
    );
  }
  if (resource.state === 'unavailable') {
    const status = EXTRA_LABELS.coordinatorUnavailable;
    return (
      <div role="status" className="notice">
        <StatusLabel status={status} tone="attention" />
        <p>
          {resource.error instanceof DataUnavailableError
            ? status.nextAction
            : 'The read failed. Nothing shown here is current.'}
        </p>
      </div>
    );
  }
  return <>{children(resource.value)}</>;
}

/** An ISO time, shown in UTC so every viewer reads the same value. */
export function Time({ iso }: { iso: string }) {
  const formatted = new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(iso));
  return <time dateTime={iso}>{formatted} UTC</time>;
}
