import { fileURLToPath } from 'node:url';

import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// The site build. TypeScript declarations go to dist/types (tsc -b); the site goes to dist/site.
// Fixtures load only behind `import.meta.env.DEV`, so a production build drops them entirely
// (test/production-build.test.ts proves it).
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  build: {
    outDir: 'dist/site',
    emptyOutDir: true,
  },
});
