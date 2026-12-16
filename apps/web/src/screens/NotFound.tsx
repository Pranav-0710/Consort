import { Link } from 'react-router';

import { usePageTitle } from '../app/Layout';
import { ROUTES } from '../app/routes';

export function NotFound() {
  usePageTitle('Page not found');
  return (
    <>
      <h1>Page not found</h1>
      <p>
        <Link to={ROUTES.overview}>Go to the project overview</Link>
      </p>
    </>
  );
}
