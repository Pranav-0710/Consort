import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import type { DataSource, Listener, Snapshot, Unsubscribe } from './source';

const DataSourceContext = createContext<DataSource | null>(null);

export function DataSourceProvider({ source, children }: { source: DataSource; children: ReactNode }) {
  return <DataSourceContext.Provider value={source}>{children}</DataSourceContext.Provider>;
}

export function useDataSource(): DataSource {
  const source = useContext(DataSourceContext);
  if (source === null) throw new Error('useDataSource must be used inside DataSourceProvider');
  return source;
}

/** What a screen renders for one read. Same as a source snapshot. */
export type Resource<T> = Snapshot<T>;

/**
 * Subscribes to one read and follows every snapshot the source pushes. A failed read is shown,
 * never replaced by empty data. `validate` checks the protocol-defined parts of each value at
 * the seam; a value that fails is reported as unavailable, never rendered.
 */
export function useResource<T>(
  subscribe: (source: DataSource, listener: Listener<T>) => Unsubscribe,
  key: string,
  validate: (value: T) => void = () => undefined,
): Resource<T> {
  const source = useDataSource();
  const [resource, setResource] = useState<Resource<T>>({ state: 'loading' });

  useEffect(() => {
    setResource({ state: 'loading' });
    return subscribe(source, (snapshot) => {
      if (snapshot.state === 'ready' || snapshot.state === 'stale') {
        try {
          validate(snapshot.value);
        } catch (error: unknown) {
          setResource({ state: 'unavailable', error });
          return;
        }
      }
      setResource(snapshot);
    });
    // `subscribe` and `validate` are recreated on every render, so `key` names what is read.
  }, [source, key]);

  return resource;
}

/**
 * The source's clock, read on every render, plus a re-render when the earliest of the live
 * observations expires, so a connection flips to Disconnected without waiting for new data.
 */
export function useNow(nextExpiry: (now: number) => number | undefined): number {
  const source = useDataSource();
  const [, rerender] = useState(0);
  const now = source.now();
  const expiry = nextExpiry(now);

  useEffect(() => {
    if (expiry === undefined) return;
    // One extra millisecond so the re-read lands strictly after the expiry.
    const delay = Math.max(0, expiry - source.now()) + 1;
    const timer = setTimeout(() => rerender((n) => n + 1), delay);
    return () => clearTimeout(timer);
  }, [source, expiry]);

  return now;
}
