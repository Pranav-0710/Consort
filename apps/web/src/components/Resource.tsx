import type { ReactNode } from 'react';

import type { Resource } from '../data/context';
import { DataUnavailableError, type StaleReason } from '../data/source';
import { EXTRA_LABELS, type StatusText } from '../status';
import { StatusLabel } from './StatusLabel';

const STALE_REASONS: Record<StaleReason, string> = {
  catching_up: 'Earlier updates are still arriving.',
  gap: 'Some updates were missed and are being fetched.',
  snapshot_required: 'Too much was missed; the full state is being reloaded.',
  disconnected: 'The connection to the coordinator was lost.',
};

/**
 * Renders a loaded resource, or says plainly that it is loading, not current, unavailable or
 * no longer accessible. A stale value is shown under a notice; a removed one is not shown at all.
 */
export function ResourceView<T>({
  resource,
  children,
}: {
  resource: Resource<T>;
  children: (value: T) => ReactNode;
}) {
  switch (resource.state) {
    case 'loading':
      return (
        <p role="status" className="muted">
          Loading…
        </p>
      );
    case 'access_removed':
      return <Notice status={EXTRA_LABELS.accessRemoved} />;
    case 'no_access':
      return <Notice status={EXTRA_LABELS.noAccess} />;
    case 'unavailable': {
      const status =
        resource.error instanceof DataUnavailableError
          ? EXTRA_LABELS.coordinatorUnavailable
          : EXTRA_LABELS.readFailed;
      return <Notice status={status} />;
    }
    case 'stale':
      return (
        <>
          <Notice status={EXTRA_LABELS.notCurrent} detail={STALE_REASONS[resource.reason]} />
          {children(resource.value)}
        </>
      );
    case 'ready':
      return <>{children(resource.value)}</>;
  }
}

function Notice({ status, detail }: { status: StatusText; detail?: string }) {
  return (
    <div role="status" className="notice">
      <StatusLabel status={status} tone="attention" />
      <p>
        {detail !== undefined && <>{detail} </>}
        {status.nextAction}
      </p>
    </div>
  );
}

const TIME_FORMAT = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});

/** An ISO time, shown in UTC so every viewer reads the same value. A bad value is shown as is. */
export function Time({ iso }: { iso: string }) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return <time>{iso}</time>;
  return <time dateTime={iso}>{TIME_FORMAT.format(date)} UTC</time>;
}
