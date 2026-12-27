// Runs .github/scripts/deploy.sh in a throwaway repository, with stand-ins for curl and npx, to check
// what it agrees to upload (#113). Nothing here reaches the network. The script only ever runs on
// Linux, so Windows skips this.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = '.github/scripts/deploy.sh';
const MIGRATIONS = 'apps/coordinator/src/db/migrations.ts';
const real = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');

// The environment is one file, $LIVE, holding the version.txt it serves. Without it, nothing is deployed.
const CURL = `#!/usr/bin/env bash
case "\${!#}" in
  */version.txt)
    code=404
    if [ -f "$LIVE" ]; then cat "$LIVE"; code=200; fi
    case " $* " in *" -w "*) printf '\\n%s' "$code" ;; esac ;;
  */v1/me) printf 401 ;;
  *) printf 200 ;;
esac
`;
const NPX = `#!/usr/bin/env bash
cp ../web/dist/site/version.txt "$LIVE"
`;

describe.skipIf(process.platform === 'win32')('deploy.sh', () => {
  let dir: string;
  let live: string;

  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text, { mode: 0o755 });
  };
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.test', ...args], {
      cwd: dir,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim();
  const commit = () => {
    git('add', '.');
    git('commit', '-q', '--allow-empty', '-m', 'change');
    return git('rev-parse', 'HEAD');
  };
  const revert = (sha: string) => {
    git('revert', '--no-edit', sha);
    return git('rev-parse', 'HEAD');
  };
  const running = () => (existsSync(live) ? readFileSync(live, 'utf8').trim() : undefined);
  const deploy = (sha: string) => {
    git('checkout', '-q', sha);
    return spawnSync('bash', [SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${join(dir, 'bin')}:${process.env['PATH']}`,
        LIVE: live,
        DEPLOY_ENV: 'staging',
        DEPLOY_COMMIT: sha,
        WEB_ORIGIN: 'https://staging.example.test',
        CLOUDFLARE_API_TOKEN: 'unused',
        CLOUDFLARE_ACCOUNT_ID: 'unused',
        SMOKE_ATTEMPTS: '1',
        SMOKE_DELAY: '0',
      },
    });
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'consort-deploy-'));
    live = join(dir, 'live.txt');
    write('.gitignore', 'bin/\nlive.txt\napps/web/\n');
    write('bin/curl', CURL);
    write('bin/npx', NPX);
    write('apps/web/dist/site/index.html', 'page');
    write(SCRIPT, real(SCRIPT));
    write(MIGRATIONS, real(MIGRATIONS));
    git('init', '-q');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('deploys to an empty environment, then moves it forward but never back', () => {
    const older = commit();
    const newer = commit();
    expect(deploy(older).status).toBe(0);
    expect(running()).toBe(older);
    expect(deploy(newer).status).toBe(0);
    expect(running()).toBe(newer);

    const back = deploy(older);
    expect(back.status).toBe(1);
    expect(back.stdout).toContain('does not come after it');
    expect(running()).toBe(newer);
  });

  it('deploys an ordinary revert, but refuses to revert a storage migration', () => {
    write(MIGRATIONS, real(MIGRATIONS).replace(/^ +version: 1,$/m, ''));
    commit();
    write(MIGRATIONS, real(MIGRATIONS));
    const migration = commit();
    write('page.txt', 'a mistake');
    const mistake = commit();
    const ordinary = revert(mistake);
    const dropsMigration = revert(migration);

    expect(deploy(mistake).status).toBe(0);
    expect(deploy(ordinary).status).toBe(0);
    const refused = deploy(dropsMigration);
    expect(refused.status).toBe(1);
    expect(refused.stdout).toContain('storage migrations');
    expect(running()).toBe(ordinary);
  });

  it('refuses when it cannot count the migrations', () => {
    write(MIGRATIONS, 'export const MIGRATIONS = [];\n');
    const uncounted = commit();
    const next = commit();
    expect(deploy(uncounted).status).toBe(0);
    expect(deploy(next).status).toBe(1);
    expect(running()).toBe(uncounted);
  });
});
