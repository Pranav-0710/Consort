import { Route, Routes } from 'react-router';

import { Layout } from './app/Layout';
import { DataSourceProvider } from './data/context';
import type { DataSource } from './data/source';
import { ConnectionPanelScreen } from './screens/ConnectionPanel';
import { FeatureRoomScreen } from './screens/FeatureRoom';
import { NotFound } from './screens/NotFound';
import { ProjectOverviewScreen } from './screens/ProjectOverview';

/** The shell and the three first-release screens (FIRST_RELEASE_SPEC §3). Paths: app/routes.ts. */
export function App({ source }: { source: DataSource }) {
  return (
    <DataSourceProvider source={source}>
      <Routes>
        <Route element={<Layout sourceKind={source.kind} />}>
          <Route index element={<ProjectOverviewScreen />} />
          <Route path="features/:featureId" element={<FeatureRoomScreen />} />
          <Route path="connection" element={<ConnectionPanelScreen />} />
          <Route path="*" element={<NotFound />} />
        </Route>
      </Routes>
    </DataSourceProvider>
  );
}
