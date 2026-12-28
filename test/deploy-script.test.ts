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
const DIRECTORY = 'apps/coordinator/src/directory/schema.ts';
/** The line naming a migration. */
const NAME = /^ +name: '[^']+',$/gm;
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
    execFileSync(
      'git',
      ['-c', 'user.name=test', '-c', 'user.email=test@example.test', '-c', 'commit.gpgsign=false', ...args],
      { cwd: dir, encoding: 'utf8', stdio: 'pipe' },
    ).trim();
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
    write(DIRECTORY, real(DIRECTORY));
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

  it.each([
    ['project', MIGRATIONS],
    ['Directory', DIRECTORY],
  ])('deploys a new %s migration and an ordinary revert, but refuses to revert or replace it', (_, list) => {
    const migrations = real(list);
    const last = migrations.match(NAME)!.at(-1)!;
    write(list, migrations.replace(last, ''));
    const base = commit();
    write(list, migrations);
    const migration = commit();
    write('page.txt', 'a mistake');
    const mistake = commit();
    const ordinary = revert(mistake);
    const reverted = revert(migration);
    // The next migration written after that revert takes the same number.
    write(list, migrations.replace(last, "    name: 'another',"));
    const replaced = commit();

    for (const allowed of [base, mistake, ordinary]) expect(deploy(allowed).status).toBe(0);
    for (const sha of [reverted, replaced]) {
      const refused = deploy(sha);
      expect(refused.status).toBe(1);
      expect(refused.stdout).toContain('storage migrations');
      expect(running()).toBe(ordinary);
    }
  });

  it('refuses to revert a migration written on one line', () => {
    const base = commit();
    write(
      MIGRATIONS,
      real(MIGRATIONS).replace(/^\];$/m, "  { version: 99, name: 'short', statements: [] },\n];"),
    );
    const migration = commit();
    const reverted = revert(migration);
    for (const allowed of [base, migration]) expect(deploy(allowed).status).toBe(0);
    expect(deploy(reverted).status).toBe(1);
    expect(running()).toBe(migration);
  });

  it('refuses when it cannot read the migrations', () => {
    write(MIGRATIONS, 'export const MIGRATIONS = [];\n');
    const unreadable = commit();
    const next = commit();
    expect(deploy(unreadable).status).toBe(0);
    expect(deploy(next).status).toBe(1);
    expect(running()).toBe(unreadable);
  });
});
