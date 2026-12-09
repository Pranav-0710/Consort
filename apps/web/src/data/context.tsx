import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';

import type { DataSource } from './source';

const DataSourceContext = createContext<DataSource | null>(null);

export function DataSourceProvider({ source, children }: { source: DataSource; children: ReactNode }) {
  return <DataSourceContext.Provider value={source}>{children}</DataSourceContext.Provider>;
}

export function useDataSource(): DataSource {
  const source = useContext(DataSourceContext);
  if (source === null) throw new Error('useDataSource must be used inside DataSourceProvider');
  return source;
}

export type Resource<T> =
  | { readonly state: 'loading' }
  | { readonly state: 'ready'; readonly value: T }
  | { readonly state: 'unavailable'; readonly error: unknown };

/** Loads one read from the data source. A failed read is shown, never replaced by empty data. */
export function useResource<T>(read: (source: DataSource) => Promise<T>, key: string): Resource<T> {
  const source = useDataSource();
  const [resource, setResource] = useState<Resource<T>>({ state: 'loading' });

  useEffect(() => {
    let active = true;
    setResource({ state: 'loading' });
    read(source).then(
      (value) => active && setResource({ state: 'ready', value }),
      (error: unknown) => active && setResource({ state: 'unavailable', error }),
    );
    return () => {
      active = false;
    };
    // `read` is recreated on every render, so `key` names what it reads instead.
  }, [source, key]);

  return resource;
}
