import { Route, Routes } from 'react-router';

import { Layout } from './app/Layout';
import { DataSourceProvider } from './data/context';
import type { DataSource } from './data/source';
import { RequireSession } from './routes/auth/RequireSession';
import { SignInScreen } from './routes/auth/SignIn';
import { InviteScreen } from './routes/invite/Invite';
import { ProjectOverviewScreen } from './routes/overview/ProjectOverview';
import { ProjectsScreen } from './routes/overview/Projects';
import { ConnectionPanelScreen } from './screens/ConnectionPanel';
import { FeatureRoomScreen } from './screens/FeatureRoom';
import { NotFound } from './screens/NotFound';

/**
 * The shell and its screens (FIRST_RELEASE_SPEC §3). Paths: app/routes.ts. Sign-in and
 * invitation links are open to anyone; everything else needs a session.
 */
export function App({ source }: { source: DataSource }) {
  return (
    <DataSourceProvider source={source}>
      <Routes>
        <Route element={<Layout sourceKind={source.kind} />}>
          <Route path="sign-in" element={<SignInScreen />} />
          <Route path="invite/:projectId" element={<InviteScreen />} />
          <Route element={<RequireSession />}>
            <Route index element={<ProjectsScreen />} />
            <Route path="projects/:projectId" element={<ProjectOverviewScreen />} />
            <Route path="features/:featureId" element={<FeatureRoomScreen />} />
            <Route path="connection" element={<ConnectionPanelScreen />} />
            <Route path="*" element={<NotFound />} />
          </Route>
        </Route>
      </Routes>
    </DataSourceProvider>
  );
}
