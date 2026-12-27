import { useEffect, useRef } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';

import { ScreenErrorBoundary } from '../components/ErrorBoundary';
import type { DataSource } from '../data/source';
import { AccountMenu } from '../routes/auth/AccountMenu';
import { ROUTES } from './routes';

/**
 * Which build this is (#18). The deploy workflows set VITE_DEPLOYMENT_ID to the full commit SHA; its
 * first 12 characters are also the deployed Worker version's tag. Any other build says it is local.
 */
function versionLabel(): string {
  const id: unknown = import.meta.env['VITE_DEPLOYMENT_ID'];
  return typeof id === 'string' && /^[0-9a-f]{40}$/.test(id) ? `Version ${id.slice(0, 12)}` : 'Local build';
}

/**
 * The shell: skip link, main navigation, one <main> landmark and a footer with the version. After an in-app navigation,
 * focus moves to <main> so keyboard and screen reader users land on the new screen.
 */
export function Layout({ sourceKind }: { sourceKind: DataSource['kind'] }) {
  const { pathname } = useLocation();
  const mainRef = useRef<HTMLElement>(null);
  const firstRender = useRef(true);

  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false;
      return;
    }
    mainRef.current?.focus();
  }, [pathname]);

  return (
    <div className="app">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <header className="app-header">
        <p className="app-name">Consort</p>
        <nav aria-label="Main">
          <ul className="nav-list">
            <li>
              <NavLink to={ROUTES.home} end>
                Your projects
              </NavLink>
            </li>
            <li>
              <NavLink to={ROUTES.connection}>Connection and setup</NavLink>
            </li>
          </ul>
        </nav>
        <AccountMenu />
      </header>
      {sourceKind === 'fixture' && (
        <p className="fixture-banner" role="note">
          Walkthrough fixture data. Nothing on these screens is a live observation.
        </p>
      )}
      <main id="main" ref={mainRef} tabIndex={-1} className="app-main">
        {/* Keyed by path, so moving to another screen clears an earlier failure. */}
        <ScreenErrorBoundary key={pathname}>
          <Outlet />
        </ScreenErrorBoundary>
      </main>
      <footer className="app-footer">{versionLabel()}</footer>
    </div>
  );
}

/** Sets the document title for the current screen. */
export function usePageTitle(title: string): void {
  useEffect(() => {
    document.title = `${title} · Consort`;
  }, [title]);
}
