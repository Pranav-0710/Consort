import { useEffect, useRef } from 'react';
import { NavLink, Outlet, useLocation } from 'react-router';

import { ScreenErrorBoundary } from '../components/ErrorBoundary';
import type { DataSource } from '../data/source';
import { AccountMenu } from '../routes/auth/AccountMenu';
import { ROUTES } from './routes';

/**
 * The shell: skip link, main navigation and one <main> landmark. After an in-app navigation,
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
    </div>
  );
}

/** Sets the document title for the current screen. */
export function usePageTitle(title: string): void {
  useEffect(() => {
    document.title = `${title} · Consort`;
  }, [title]);
}
