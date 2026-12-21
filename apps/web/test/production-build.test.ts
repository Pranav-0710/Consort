// @vitest-environment node
import { fileURLToPath } from 'node:url';

import { build, type Rolldown } from 'vite';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

type Output = Array<Rolldown.OutputChunk | Rolldown.OutputAsset>;

/**
 * Builds as `npm run build` does (`vite build`, so mode is production unless given), with
 * NODE_ENV set as a deploy pipeline might set it. Vitest's own NODE_ENV=test is restored after.
 */
async function buildWith(nodeEnv: string | undefined, mode?: string): Promise<Output> {
  const previous = process.env['NODE_ENV'];
  if (nodeEnv === undefined) delete process.env['NODE_ENV'];
  else process.env['NODE_ENV'] = nodeEnv;
  let result: Awaited<ReturnType<typeof build>>;
  try {
    result = await build({
      root,
      configFile: `${root}vite.config.ts`,
      ...(mode === undefined ? {} : { mode }),
      logLevel: 'silent',
      build: { write: false },
    });
  } finally {
    process.env['NODE_ENV'] = previous;
  }
  const outputs = Array.isArray(result) ? result : [result];
  return outputs.flatMap((o) => ('output' in o ? o.output : []));
}

function expectNoFixtures(output: Output): void {
  const chunks = output.filter((o): o is Rolldown.OutputChunk => o.type === 'chunk');
  const moduleIds = chunks.flatMap((c) => c.moduleIds).map((id) => id.split('\\').join('/'));

  // Control: the build really contains the app, so the checks below are not vacuous.
  expect(moduleIds.some((id) => id.endsWith('/src/main.tsx'))).toBe(true);
  expect(moduleIds.some((id) => id.endsWith('/src/data/source.ts'))).toBe(true);

  expect(moduleIds.filter((id) => id.includes('/src/fixtures/'))).toEqual([]);
  for (const chunk of chunks) {
    expect(chunk.code, chunk.fileName).not.toContain('walkthrough fixture');
    expect(chunk.code, chunk.fileName).not.toContain('usr_blairfrontend1');
    expect(chunk.code, chunk.fileName).not.toContain('run_alexbackend001');
  }
}

describe('production build', () => {
  for (const nodeEnv of ['production', 'development', 'test', undefined]) {
    it(`production build contains no fixture module with NODE_ENV=${nodeEnv ?? '(unset)'}`, async () => {
      expectNoFixtures(await buildWith(nodeEnv));
    }, 120_000);
  }

  it('a build that would include fixtures fails instead of shipping them', async () => {
    // Development mode is the one mode that loads fixtures; building in it must stop.
    await expect(buildWith('development', 'development')).rejects.toThrow(/fixtures never ship/);
  }, 120_000);
});
