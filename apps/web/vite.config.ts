import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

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

// The site build. TypeScript declarations go to dist/types (tsc -b); the site goes to dist/site.
// test/production-build.test.ts builds under several NODE_ENV values and checks no fixture ships.
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), noFixturesInBuild()],
  build: {
    outDir: 'dist/site',
    emptyOutDir: true,
  },
});
