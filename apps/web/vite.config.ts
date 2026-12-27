import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig, loadEnv, type Plugin } from 'vite';

/**
 * Fails any build whose output contains a module from src/fixtures/. Fixtures load only in
 * Vite's development mode, but this check does not rely on that: whatever the mode or NODE_ENV,
 * a build that would ship fixture data stops with an error instead (issue #15).
 */
function noFixturesInBuild(): Plugin {
  return {
    name: 'no-fixtures-in-build',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        const fixture = output.moduleIds.find((id) => id.split('\\').join('/').includes('/src/fixtures/'));
        if (fixture !== undefined) {
          this.error(`fixture module ${fixture} is in build output ${output.fileName}; fixtures never ship`);
        }
      }
    },
  };
}

/**
 * In dev, `VITE_COORDINATOR_URL` names a running coordinator (`wrangler dev`, say). The browser
 * then sees one origin, as in production (#18): the dev server passes `/v1` and `/auth` through
 * to the coordinator, which sends no CORS headers. The Host header is kept, so the coordinator
 * sees the dev server's origin; its `WEB_ORIGIN` must be that origin.
 */
function coordinatorProxy(target: string | undefined) {
  if (target === undefined || target === '') return undefined;
  const route = { target, changeOrigin: false, ws: true };
  return { '/v1': route, '/auth': route };
}

const root = fileURLToPath(new URL('.', import.meta.url));

// The site build. TypeScript declarations go to dist/types (tsc -b); the site goes to dist/site.
// test/production-build.test.ts builds under several NODE_ENV values and checks no fixture ships.
// The proxy only applies to the dev server, which runs in development mode.
const proxy = coordinatorProxy(loadEnv('development', root, 'VITE_')['VITE_COORDINATOR_URL']);

export default defineConfig({
  root,
  plugins: [react(), noFixturesInBuild()],
  ...(proxy === undefined ? {} : { server: { proxy } }),
  build: {
    outDir: 'dist/site',
    emptyOutDir: true,
  },
});
