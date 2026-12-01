// @vitest-environment node
import { fileURLToPath } from 'node:url';

import { build, type Rolldown } from 'vite';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

/**
 * Builds exactly as `npm run build` does. Vitest sets NODE_ENV=test, and Vite then keeps
 * `import.meta.env.DEV` true even in production mode, so the variable is set for the build.
 */
async function productionOutput(): Promise<Array<Rolldown.OutputChunk | Rolldown.OutputAsset>> {
  const previous = process.env['NODE_ENV'];
  process.env['NODE_ENV'] = 'production';
  let result: Awaited<ReturnType<typeof build>>;
  try {
    result = await build({
      root,
      configFile: `${root}vite.config.ts`,
      mode: 'production',
      logLevel: 'silent',
      build: { write: false },
    });
  } finally {
    process.env['NODE_ENV'] = previous;
  }
  const outputs = Array.isArray(result) ? result : [result];
  return outputs.flatMap((o) => ('output' in o ? o.output : []));
}

describe('production build', () => {
  it('production build contains no fixture module', async () => {
    const output = await productionOutput();
    const chunks = output.filter((o): o is Rolldown.OutputChunk => o.type === 'chunk');
    const moduleIds = chunks.flatMap((c) => c.moduleIds).map((id) => id.split('\\').join('/'));

    // Control: the build really contains the app, so the checks below are not vacuous.
    expect(moduleIds.some((id) => id.endsWith('/src/main.tsx'))).toBe(true);
    expect(moduleIds.some((id) => id.endsWith('/src/data/source.ts'))).toBe(true);

    expect(moduleIds.filter((id) => id.includes('/src/fixtures/'))).toEqual([]);
    for (const chunk of chunks) {
      expect(chunk.code, chunk.fileName).not.toContain('walkthrough fixture');
      expect(chunk.code, chunk.fileName).not.toContain('usr_blairfrontend1');
    }
  }, 120_000);
});
