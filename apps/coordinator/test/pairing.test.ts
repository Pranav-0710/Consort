// Device-code pairing (#21), through the Worker's routes and the production authority. A device
// starts without a credential, a member reviews what it reported and confirms it for packages
// they own, and the device's next poll receives a credential exactly once. Only hashes of the
// device code, user code and credential are ever stored, and none of them is ever logged.
import {
  CATALOGUE,
  COMMAND_TYPES,
  DEVICE_CODE,
  PAIRED_CREDENTIAL,
  PairingReviewSchema,
  PROTOCOL_VERSION,
  PollPairingResponseSchema,
  StartPairingResponseSchema,
  type CommandType,
  type ExpectedVersions,
  type PairingReview,
  type StartPairingResponse,
} from '@consort/protocol';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { clientNetwork } from '../src/pairing/client.js';
import { DEFAULT_PAIRING_CONFIG } from '../src/pairing/config.js';
import { secretHash } from '../src/pairing/store.js';
import type { Principal } from '../src/mutations/principal.js';
import { handleRequest } from '../src/worker/router.js';

import { WORKER } from './support/directory.js';
import { commandText, requestId } from './support/harness.js';
import { ANA, BEN, CAL, projectId, world, type Human, type Project } from './support/projects.js';

const A = projectId(1);
const B = projectId(2);
const SHA = 'c'.repeat(40);
const IP = { 'cf-connecting-ip': '203.0.113.7' };

const START = {
  kind: 'adapter',
  machine_label: 'blair-laptop',
  os: 'macOS 27.0',
  client: { name: 'claude-code', version: '2.3.0' },
  adapter_version: '0.1.0',
  protocol_version: PROTOCOL_VERSION,
  checkout: {
    repository: 'acme/checkout',
    worktree: 'checkout-backend',
    branch: 'feat/retries',
    commit: SHA,
    dirty: false,
  },
} as const;

const AGREEMENT = {
  goal: 'Idempotent charges',
  requirements: [{ id: 'R1', text: 'Retries carry a request ID.' }],
  acceptance_criteria: [{ id: 'AC1', text: 'No double charge.' }],
};

type World = ReturnType<typeof world>;

function ok<T extends { ok: boolean }>(result: T): Extract<T, { ok: true }> {
  if (!result.ok) throw new Error(`expected success, got ${JSON.stringify(result)}`);
  return result as Extract<T, { ok: true }>;
}

/** Every text value stored anywhere in a project. */
function storedText(p: Project): string {
  const tables = p.storage.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  return tables
    .map((t) => JSON.stringify(p.storage.db.prepare(`SELECT * FROM "${t.name}"`).all()))
    .join('\n');
}

function eventsOf(p: Project): { type: string; record_id: string; payload: string; actor: string }[] {
  return p.storage.db.prepare('SELECT type, record_id, payload, actor FROM events ORDER BY seq').all() as {
    type: string;
    record_id: string;
    payload: string;
    actor: string;
  }[];
}

/**
 * Ana's project: Ben is a contributor who owns Backend, Ana an admin who owns Frontend, and Cal
 * a reader.
 */
function setup(w: World = world(), id = A) {
  const p = w.create(id, ANA);
  w.join(p, ANA, BEN, 'contributor');
  w.join(p, ANA, CAL, 'reader');
  const feature = (
    ok(w.send(p, ANA, 'feature.create', { title: 'Checkout', goal: 'Pay once' })).result as {
      feature_id: string;
    }
  ).feature_id;
  const pkg = (owner: Human, title: string) =>
    (
      ok(
        w.send(p, ANA, 'package.create', {
          feature_id: feature,
          title,
          owner_id: owner.user_id,
          agreement: AGREEMENT,
        }),
      ).result as { package_id: string }
    ).package_id;
  return { w, p, backend: pkg(BEN, 'Backend'), frontend: pkg(ANA, 'Frontend') };
}

async function start(w: World, body: object = START, project = A, address = IP['cf-connecting-ip']) {
  return w.http(null, 'POST', `/v1/projects/${project}/pairings`, body, { 'cf-connecting-ip': address });
}

/** Pairing requests and their records still stored, whatever their state. */
function storedRequests(p: Project): { pairings: number; records: number } {
  return p.storage.db
    .prepare(
      `SELECT (SELECT count(*) FROM pairings) AS pairings,
         (SELECT count(*) FROM records WHERE type = 'pairing') AS records`,
    )
    .get() as { pairings: number; records: number };
}

async function started(w: World, body: object = START, project = A): Promise<StartPairingResponse> {
  const response = await start(w, body, project);
  expect(response.status).toBe(201);
  return StartPairingResponseSchema.parse(response.body);
}

async function review(w: World, who: Human, userCode: string, project = A) {
  return w.http(who, 'POST', `/v1/projects/${project}/pairings/review`, { user_code: userCode });
}

async function poll(w: World, deviceCode: string, project = A) {
  return w.http(null, 'POST', `/v1/projects/${project}/pairings/poll`, { device_code: deviceCode }, IP);
}

/** A pairing command from `who`, naming the request's current record version. */
function decide(
  p: Project,
  who: Principal,
  type: 'pairing.confirm' | 'pairing.deny',
  payload: object,
  expected: ExpectedVersions,
  agent = false,
) {
  const window = p.core.issueCommandWindow(who);
  return p.core.applyCommand(
    who,
    commandText(type, payload, {
      epoch: p.epoch,
      project: p.id,
      request: requestId(),
      as: who,
      agent,
      window: window.ok ? window.window.command_window_id : 'cw_none0000000000000',
      expected,
    }),
  );
}

async function reviewed(w: World, who: Human, userCode: string): Promise<PairingReview> {
  const response = await review(w, who, userCode);
  expect(response.status).toBe(200);
  return PairingReviewSchema.parse(response.body);
}

/** Starts a pairing of `kind`, has Ben confirm it for Backend, and claims the credential. */
async function paired(w: World, p: Project, backend: string, kind: 'adapter' | 'evidence_collector') {
  const codes = await started(w, { ...START, kind });
  const seen = await reviewed(w, BEN, codes.user_code);
  ok(
    decide(
      p,
      BEN,
      'pairing.confirm',
      { pairing_id: seen.pairing_id, package_ids: [backend] },
      {
        record_version: seen.record_version,
      },
    ),
  );
  const issued = PollPairingResponseSchema.parse((await poll(w, codes.device_code)).body);
  if (issued.status !== 'issued') throw new Error(`expected a credential, got ${issued.status}`);
  return { codes, issued };
}

describe('starting a pairing', () => {
  it('POST .../pairings needs no credential and returns the codes once', async () => {
    const { w, p } = setup();
    const codes = await started(w);
    expect(codes.device_code).toMatch(DEVICE_CODE);
    expect(codes.user_code).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
    expect(codes.interval_seconds).toBe(DEFAULT_PAIRING_CONFIG.pollIntervalSeconds);
    const stored = storedText(p);
    expect(stored).not.toContain(codes.device_code);
    expect(stored).not.toContain(codes.user_code.replace('-', ''));
    expect(stored).toContain(secretHash(codes.device_code));
    // An unauthenticated caller adds nothing to the project's history.
    expect(eventsOf(p).filter((e) => e.type.startsWith('pairing.'))).toEqual([]);
  });

  it('POST .../pairings is rate-limited per client', async () => {
    const { w } = setup();
    w.rateBudget.set(`pairing:${IP['cf-connecting-ip']}`, 1);
    expect((await start(w)).status).toBe(201);
    const limited = await start(w);
    expect(limited).toMatchObject({ status: 429, body: { error: { code: 'limit_exceeded' } } });
    // Polling counts against the same limit.
    const polled = await poll(w, `consort_device_${'A'.repeat(43)}`);
    expect(polled.status).toBe(429);
  });

  it('the rate limit counts an IPv6 client as its /64, so changing address does not reset it', async () => {
    const { w } = setup();
    w.rateBudget.set('pairing:2001:db8:0:1::/64', 1);
    expect((await start(w, START, A, '2001:db8:0:1::1')).status).toBe(201);
    expect((await start(w, START, A, '2001:db8:0:1:ffff::2')).status).toBe(429);
    expect((await start(w, START, A, '2001:db8:0:2::1')).status).toBe(201);
  });

  it('without a rate limiter the unauthenticated routes refuse rather than run unlimited', async () => {
    const { w } = setup();
    const unlimited = { ...w.router };
    delete unlimited.rateLimit;
    const response = await handleRequest(
      new Request(`${WORKER}/v1/projects/${A}/pairings`, { method: 'POST', body: JSON.stringify(START) }),
      unlimited,
    );
    expect(response.status).toBe(503);
  });

  it('a project holds a bounded number of undecided requests', async () => {
    const { w } = setup();
    for (let i = 0; i < DEFAULT_PAIRING_CONFIG.maxPending; i += 1) {
      expect((await start(w, START, A, `198.51.100.${i}`)).status).toBe(201);
    }
    expect(await start(w)).toMatchObject({ status: 429, body: { error: { code: 'limit_exceeded' } } });
    // Expired requests no longer count.
    w.time.advance(DEFAULT_PAIRING_CONFIG.codeLifetimeMs);
    expect((await start(w)).status).toBe(201);
  });

  it('one client cannot hold every slot, and a decision frees one of its own', async () => {
    const { w, p } = setup();
    const first = await started(w);
    for (let i = 1; i < DEFAULT_PAIRING_CONFIG.maxPendingPerClient; i += 1) await started(w);
    expect(await start(w)).toMatchObject({ status: 429, body: { error: { code: 'limit_exceeded' } } });
    // A teammate at another address still pairs.
    expect((await start(w, START, A, '198.51.100.9')).status).toBe(201);
    // The address itself is not stored, and its hash goes once the request is decided.
    expect(storedText(p)).not.toContain(IP['cf-connecting-ip']);
    const seen = await reviewed(w, BEN, first.user_code);
    ok(
      decide(
        p,
        BEN,
        'pairing.deny',
        { pairing_id: seen.pairing_id },
        { record_version: seen.record_version },
      ),
    );
    expect(
      p.storage.db.prepare('SELECT client_hash FROM pairings WHERE pairing_id = ?').get(seen.pairing_id),
    ).toEqual({ client_hash: null });
    expect((await start(w)).status).toBe(201);
  });

  it('an IPv6 client counts as its /64, whichever address in it is used', async () => {
    const { w } = setup();
    for (let i = 0; i < DEFAULT_PAIRING_CONFIG.maxPendingPerClient; i += 1) {
      expect((await start(w, START, A, `2001:db8:0:1::${i + 1}`)).status).toBe(201);
    }
    expect((await start(w, START, A, '2001:db8:0:1:ffff::1')).status).toBe(429);
    expect((await start(w, START, A, '2001:db8:0:2::1')).status).toBe(201);
    expect(clientNetwork('2001:0DB8::1')).toBe(clientNetwork('2001:db8:0:0:9:9:9:9'));
    expect(clientNetwork('::1')).toBe('0:0:0:0::/64');
    expect(clientNetwork('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(clientNetwork('203.0.113.7')).toBe('203.0.113.7');
  });

  it('requests that expire undecided are deleted when the next one starts', async () => {
    const { w, p, backend } = setup();
    // A decided request stays, because its events and credential name it.
    const { codes } = await paired(w, p, backend, 'adapter');
    expect(p.storage.db.prepare('SELECT client_hash FROM pairings').all()).toEqual([{ client_hash: null }]);
    const old = await started(w);
    for (let round = 0; round < 3; round += 1) {
      w.time.advance(DEFAULT_PAIRING_CONFIG.codeLifetimeMs);
      for (let i = 0; i < DEFAULT_PAIRING_CONFIG.maxPendingPerClient; i += 1) await started(w);
    }
    const kept = 1 + DEFAULT_PAIRING_CONFIG.maxPendingPerClient;
    expect(storedRequests(p)).toEqual({ pairings: kept, records: kept });
    expect((await poll(w, codes.device_code)).body).toEqual({ status: 'consumed' });
    expect((await poll(w, old.device_code)).body.error?.code).toBe('pairing_invalid');
  });

  it('a request appears in the snapshot only once someone has decided on it', async () => {
    const { w, p } = setup();
    const codes = await started(w);
    const inSnapshot = () => ok(p.core.snapshot(CAL)).value.records.filter((r) => r.type === 'pairing');
    expect(inSnapshot()).toEqual([]);
    const seen = await reviewed(w, BEN, codes.user_code);
    ok(
      decide(
        p,
        BEN,
        'pairing.deny',
        { pairing_id: seen.pairing_id },
        { record_version: seen.record_version },
      ),
    );
    expect(inSnapshot()).toEqual([{ id: seen.pairing_id, type: 'pairing', version: 2 }]);
  });

  it('a start request carrying a credential is refused and nothing is stored', async () => {
    const { w, p } = setup();
    const leaked = `ghp_${'a'.repeat(36)}`;
    const response = await start(w, { ...START, machine_label: leaked });
    expect(response).toMatchObject({ status: 400, body: { error: { code: 'secret_detected' } } });
    expect(storedText(p)).not.toContain(leaked);
  });

  it('pairing on a nonexistent project creates nothing', async () => {
    const { w } = setup();
    expect(await start(w, START, B)).toMatchObject({
      status: 404,
      body: { error: { code: 'project_not_found' } },
    });
    const untouched = w.project(B);
    expect(untouched.inits).toEqual([]);
    expect(untouched.storage.db.prepare('SELECT name FROM sqlite_master').all()).toEqual([]);
  });

  it('an adapter speaking an unsupported protocol version is refused and nothing is stored', async () => {
    const { w, p } = setup();
    const newer = { major: PROTOCOL_VERSION.major, minor: PROTOCOL_VERSION.minor + 1 };
    expect(await start(w, { ...START, protocol_version: newer })).toMatchObject({
      status: 400,
      body: { error: { code: 'unsupported_protocol_version', field: 'body.protocol_version' } },
    });
    expect(p.storage.db.prepare('SELECT count(*) AS n FROM pairings').get()).toEqual({ n: 0 });
  });

  it.each(['os', 'protocol_version'])('a start request without %s is refused', async (field) => {
    const { w } = setup();
    const body: Record<string, unknown> = { ...START };
    delete body[field];
    expect(await start(w, body)).toMatchObject({
      status: 400,
      body: { error: { code: 'invalid_payload', field: `body.${field}` } },
    });
  });
});

describe('reviewing a request', () => {
  it('the review shows the metadata and machine label, labelled as reported by the adapter', async () => {
    const { w } = setup();
    const codes = await started(w);
    const seen = await reviewed(w, BEN, codes.user_code);
    expect(seen).toMatchObject({
      pairing_id: codes.pairing_id,
      record_version: 1,
      kind: 'adapter',
      machine_label: 'blair-laptop',
      os: 'macOS 27.0',
      client: { name: 'claude-code', version: '2.3.0' },
      adapter_version: '0.1.0',
      protocol_version: PROTOCOL_VERSION,
      reported_by: 'adapter',
      checkout: START.checkout,
      expires_at: codes.expires_at,
    });
  });

  it('a user code may be typed in lower case and without the dash', async () => {
    const { w } = setup();
    const codes = await started(w);
    const typed = codes.user_code.replace('-', '').toLowerCase();
    expect((await review(w, BEN, typed)).status).toBe(200);
  });

  it('a user code from another project, an expired one and a made-up one are pairing_invalid', async () => {
    const w = world();
    setup(w, A);
    setup(w, B);
    const other = await started(w, START, B);
    expect(await review(w, BEN, other.user_code)).toMatchObject({
      status: 404,
      body: { error: { code: 'pairing_invalid' } },
    });
    const codes = await started(w);
    w.time.advance(DEFAULT_PAIRING_CONFIG.codeLifetimeMs);
    expect((await review(w, BEN, codes.user_code)).status).toBe(404);
    expect((await review(w, BEN, 'BCDF-GHJK')).status).toBe(404);
  });

  it('only a member reviews, and never without signing in', async () => {
    const { w } = setup();
    const codes = await started(w);
    const outsider: Human = { kind: 'human', user_id: 'usr_outsiderAAAAA01' };
    expect((await review(w, outsider, codes.user_code)).body).toMatchObject({
      error: { code: 'not_a_member' },
    });
    const anonymous = await w.http(null, 'POST', `/v1/projects/${A}/pairings/review`, {
      user_code: codes.user_code,
    });
    expect(anonymous.status).toBe(401);
  });
});

describe('confirming and denying', () => {
  it("confirming another owner's package is forbidden", async () => {
    const { w, p, backend, frontend } = setup();
    const codes = await started(w);
    const seen = await reviewed(w, BEN, codes.user_code);
    expect(
      decide(
        p,
        BEN,
        'pairing.confirm',
        { pairing_id: seen.pairing_id, package_ids: [backend, frontend] },
        {
          record_version: 1,
        },
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_authorized', field: 'payload.package_ids.1' } });
    // An admin owns nothing by being an admin: Ana cannot confirm Ben's package either.
    expect(
      decide(
        p,
        ANA,
        'pairing.confirm',
        { pairing_id: seen.pairing_id, package_ids: [backend] },
        {
          record_version: 1,
        },
      ),
    ).toMatchObject({ ok: false, error: { code: 'not_authorized', field: 'payload.package_ids.0' } });
    expect(PollPairingResponseSchema.parse((await poll(w, codes.device_code)).body).status).toBe('pending');
  });

  it('a reader cannot confirm, and an agent cannot confirm at all', async () => {
    const { w, p, backend } = setup();
    const codes = await started(w);
    const seen = await reviewed(w, BEN, codes.user_code);
    const payload = { pairing_id: seen.pairing_id, package_ids: [backend] };
    expect(decide(p, CAL, 'pairing.confirm', payload, { record_version: 1 })).toMatchObject({
      ok: false,
      error: { code: 'not_authorized', field: 'type' },
    });
    const agent: Principal = { kind: 'agent_run', user_id: BEN.user_id, connection_id: 'conn_benBBBBBBB01' };
    expect(decide(p, agent, 'pairing.confirm', payload, { record_version: 1 }, true)).toMatchObject({
      ok: false,
      error: { code: 'principal_not_allowed' },
    });
  });

  it('pairing.deny records the refusal and the device is told', async () => {
    const { w, p } = setup();
    const codes = await started(w);
    const seen = await reviewed(w, BEN, codes.user_code);
    ok(
      decide(
        p,
        BEN,
        'pairing.deny',
        { pairing_id: seen.pairing_id, reason: 'Not my machine.' },
        { record_version: 1 },
      ),
    );
    expect(eventsOf(p).at(-1)).toMatchObject({ type: 'pairing.denied', record_id: seen.pairing_id });
    expect(
      p.storage.db
        .prepare('SELECT state, decided_by, deny_reason FROM pairings WHERE pairing_id = ?')
        .get(seen.pairing_id),
    ).toEqual({ state: 'denied', decided_by: BEN.user_id, deny_reason: 'Not my machine.' });
    expect((await poll(w, codes.device_code)).body).toEqual({ status: 'denied' });
    // A denied request cannot be confirmed afterwards.
    expect((await review(w, BEN, codes.user_code)).status).toBe(404);
  });

  it('a decision from a stale review screen is refused', async () => {
    const { w, p, backend } = setup();
    const codes = await started(w);
    const seen = await reviewed(w, BEN, codes.user_code);
    ok(
      decide(
        p,
        ANA,
        'pairing.deny',
        { pairing_id: seen.pairing_id },
        { record_version: seen.record_version },
      ),
    );
    expect(
      decide(
        p,
        BEN,
        'pairing.confirm',
        { pairing_id: seen.pairing_id, package_ids: [backend] },
        {
          record_version: seen.record_version,
        },
      ),
    ).toMatchObject({ ok: false, error: { code: 'stale_version' } });
  });

  it('an expired request cannot be confirmed', async () => {
    const { w, p, backend } = setup();
    const codes = await started(w);
    const seen = await reviewed(w, BEN, codes.user_code);
    w.time.advance(DEFAULT_PAIRING_CONFIG.codeLifetimeMs);
    expect(
      decide(
        p,
        BEN,
        'pairing.confirm',
        { pairing_id: seen.pairing_id, package_ids: [backend] },
        {
          record_version: 1,
        },
      ),
    ).toMatchObject({ ok: false, error: { code: 'pairing_invalid' } });
  });
});

describe('polling', () => {
  it('the user code alone cannot obtain the credential', async () => {
    const { w, p, backend } = setup();
    const codes = await started(w);
    const seen = await reviewed(w, BEN, codes.user_code);
    ok(
      decide(
        p,
        BEN,
        'pairing.confirm',
        { pairing_id: seen.pairing_id, package_ids: [backend] },
        { record_version: seen.record_version },
      ),
    );
    // Confirmed and waiting to be claimed: as typed, bare, and dressed up as a device code.
    const bare = codes.user_code.replace('-', '');
    for (const guess of [codes.user_code, bare, `consort_device_${bare.padEnd(43, 'A')}`]) {
      expect(await poll(w, guess)).toMatchObject({
        status: 404,
        body: { error: { code: 'pairing_invalid' } },
      });
    }
    // Nor does the project object take the user code's hash in place of the device code's.
    expect(p.core.pollPairing(secretHash(bare))).toMatchObject({
      ok: false,
      error: { code: 'pairing_invalid' },
    });
    expect(p.storage.db.prepare('SELECT count(*) AS n FROM credentials').get()).toEqual({ n: 0 });
    // The guesses used nothing up: the device still gets its credential.
    expect((await poll(w, codes.device_code)).body).toMatchObject({ status: 'issued' });
  });

  it('polling returns pending, then the credential once, then consumed', async () => {
    const { w, p, backend } = setup();
    const codes = await started(w);
    expect((await poll(w, codes.device_code)).body).toEqual({
      status: 'pending',
      expires_at: codes.expires_at,
      interval_seconds: DEFAULT_PAIRING_CONFIG.pollIntervalSeconds,
    });
    const seen = await reviewed(w, BEN, codes.user_code);
    ok(
      decide(
        p,
        BEN,
        'pairing.confirm',
        { pairing_id: seen.pairing_id, package_ids: [backend] },
        { record_version: 1 },
      ),
    );
    const issued = PollPairingResponseSchema.parse((await poll(w, codes.device_code)).body);
    expect(issued).toMatchObject({
      status: 'issued',
      project_id: A,
      kind: 'adapter',
      package_ids: [backend],
    });
    if (issued.status !== 'issued') throw new Error('unreachable');
    expect(issued.credential).toMatch(PAIRED_CREDENTIAL);
    expect(issued.credential_id).toMatch(/^cred_/);
  });

  it('a second poll after success returns no credential', async () => {
    const { w, p, backend } = setup();
    const { codes, issued } = await paired(w, p, backend, 'adapter');
    const again = await poll(w, codes.device_code);
    expect(again.body).toEqual({ status: 'consumed' });
    expect(JSON.stringify(again.body)).not.toContain(issued.credential);
  });

  it('an unconfirmed request expires', async () => {
    const { w } = setup();
    const codes = await started(w);
    w.time.advance(DEFAULT_PAIRING_CONFIG.codeLifetimeMs);
    expect((await poll(w, codes.device_code)).body).toEqual({ status: 'expired' });
  });

  it('an unknown device code, or one from another project, is pairing_invalid', async () => {
    const w = world();
    setup(w, A);
    setup(w, B);
    const other = await started(w, START, B);
    expect(await poll(w, other.device_code)).toMatchObject({
      status: 404,
      body: { error: { code: 'pairing_invalid' } },
    });
    expect((await poll(w, 'not a device code')).status).toBe(404);
  });

  it('the credential is returned once and stored only as a hash', async () => {
    const { w, p, backend } = setup();
    const { codes, issued } = await paired(w, p, backend, 'adapter');
    const stored = storedText(p);
    expect(stored).not.toContain(issued.credential);
    expect(stored).toContain(secretHash(issued.credential));
    const issuedEvent = eventsOf(p).find((e) => e.type === 'credential.issued');
    expect(issuedEvent).toMatchObject({
      record_id: issued.credential_id,
      actor: JSON.stringify({ kind: 'system' }),
    });
    expect(JSON.parse(issuedEvent!.payload)).toEqual({
      kind: 'adapter',
      user_id: BEN.user_id,
      package_ids: [backend],
      pairing_id: codes.pairing_id,
    });
  });

  it('a confirmation that no longer holds is denied instead of issued', async () => {
    const { w, p, backend } = setup();
    const codes = await started(w);
    const seen = await reviewed(w, BEN, codes.user_code);
    ok(
      decide(
        p,
        BEN,
        'pairing.confirm',
        { pairing_id: seen.pairing_id, package_ids: [backend] },
        { record_version: 1 },
      ),
    );
    ok(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'Left the team.' }));
    expect((await poll(w, codes.device_code)).body).toEqual({ status: 'denied' });
    expect(p.storage.db.prepare('SELECT count(*) AS n FROM credentials').get()).toEqual({ n: 0 });
  });
});

describe('using a paired credential', () => {
  it('an evidence collector credential is bound to its confirmer and to no run', async () => {
    const { w, p, backend } = setup();
    const { issued } = await paired(w, p, backend, 'evidence_collector');
    expect(issued.credential_id).toMatch(/^col_/);
    expect(
      p.storage.db
        .prepare('SELECT kind, user_id, package_ids FROM credentials WHERE credential_id = ?')
        .get(issued.credential_id),
    ).toEqual({ kind: 'evidence_collector', user_id: BEN.user_id, package_ids: JSON.stringify([backend]) });
    // It holds a command window, but no run: its window's scope names its packages and no run.
    const window = await w.http(null, 'POST', `/v1/projects/${A}/command-windows`, undefined, {
      authorization: `Bearer ${issued.credential}`,
    });
    expect(window.status).toBe(201);
    const scope = p.storage.db
      .prepare('SELECT scope FROM command_windows WHERE principal_key = ?')
      .get(`evidence_collector:${issued.credential_id}`) as { scope: string };
    expect(scope.scope).toBe(`scope:${backend}`);
  });

  it('a collector credential reads no room, overview, summary, snapshot or events', async () => {
    const { w, p, backend } = setup();
    const { issued } = await paired(w, p, backend, 'evidence_collector');
    const bearer = { authorization: `Bearer ${issued.credential}` };
    const { rooms } = ok(p.core.overview(BEN)).value;
    const cursor = ok(p.core.snapshot(BEN)).value.cursor;
    // The room holds Ben's package, which the credential covers, and Ana's, which it does not.
    for (const path of [
      `rooms/${rooms[0]!.feature_id}`,
      'overview',
      'snapshot',
      `events?cursor=${encodeURIComponent(cursor)}`,
    ]) {
      expect(await w.http(null, 'GET', `/v1/projects/${A}/${path}`, undefined, bearer), path).toEqual({
        status: 403,
        body: { ok: false, error: expect.objectContaining({ code: 'principal_not_allowed' }) as unknown },
      });
    }
    const collector: Principal = { kind: 'evidence_collector', collector_id: issued.credential_id };
    expect(p.core.summary(collector)).toMatchObject({
      ok: false,
      error: { code: 'principal_not_allowed' },
    });
  });

  it('a collector credential calling run.register, or any command, is forbidden', async () => {
    const { w, p, backend } = setup();
    const { issued } = await paired(w, p, backend, 'evidence_collector');
    const collector: Principal = { kind: 'evidence_collector', collector_id: issued.credential_id };
    const before = eventsOf(p).length;
    const send = async (type: CommandType | string, payload: object) => {
      const window = (
        await w.http(null, 'POST', `/v1/projects/${A}/command-windows`, undefined, {
          authorization: `Bearer ${issued.credential}`,
        })
      ).body as { command_window_id: string };
      return w.http(
        null,
        'POST',
        `/v1/projects/${A}/commands`,
        JSON.parse(
          commandText(type, payload, {
            epoch: p.epoch,
            project: A,
            as: collector,
            window: window.command_window_id,
          }),
        ),
        { authorization: `Bearer ${issued.credential}` },
      );
    };
    // run.register arrives with #24; until then it is not a command at all, and still refused.
    expect((await send('run.register', { package_id: backend })).body.error?.code).toBe('unknown_command');
    // The two commands the catalogue opens to collectors are refused until #54 enables them.
    const open = COMMAND_TYPES.filter((type) => CATALOGUE[type].principals.includes('evidence_collector'));
    expect(open.sort()).toEqual(['evidence.submit_collected', 'handoff.record_retrieval']);
    const payloads: Record<string, object> = {
      'handoff.record_retrieval': { handoff_id: 'ho_test00000001', result: 'matched', observed_commit: SHA },
      'evidence.submit_collected': {
        package_id: backend,
        criterion_id: 'AC1',
        agreement_version: 1,
        artifact: { repository: 'acme/checkout', commit: SHA, dirty: false },
        check: { description: 'retries are idempotent', method: 'npm test' },
        result: 'passed',
      },
    };
    for (const type of COMMAND_TYPES) {
      const response = await send(type, payloads[type] ?? {});
      expect(response.status, type).toBe(403);
      expect(response.body.error?.code, type).toBe('principal_not_allowed');
    }
    expect(eventsOf(p)).toHaveLength(before);
  });

  it('an adapter credential authenticates nothing until run binding exists (#24)', async () => {
    const { w, p, backend } = setup();
    const { issued } = await paired(w, p, backend, 'adapter');
    const response = await w.http(null, 'POST', `/v1/projects/${A}/command-windows`, undefined, {
      authorization: `Bearer ${issued.credential}`,
    });
    expect(response.status).toBe(401);
  });

  it('a credential works only in its own project and never from a browser', async () => {
    const w = world();
    const first = setup(w, A);
    setup(w, B);
    const { issued } = await paired(w, first.p, first.backend, 'evidence_collector');
    const bearer = { authorization: `Bearer ${issued.credential}` };
    expect((await w.http(null, 'POST', `/v1/projects/${B}/command-windows`, undefined, bearer)).status).toBe(
      401,
    );
    // Even from the web app's own origin, which the router lets through, a credential is refused.
    const fromWebApp = await handleRequest(
      new Request(`${WORKER}/v1/projects/${A}/command-windows`, {
        method: 'POST',
        headers: { ...bearer, origin: 'https://consort.test' },
      }),
      { ...w.router, allowedOrigins: ['https://consort.test'] },
    );
    expect(fromWebApp.status).toBe(403);
    expect(await fromWebApp.json()).toMatchObject({ error: { code: 'origin_refused' } });
  });

  it('removing the confirming member revokes the credential in the same change', async () => {
    const { w, p, backend } = setup();
    const { issued } = await paired(w, p, backend, 'evidence_collector');
    ok(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'Left the team.' }));
    expect(p.storage.db.prepare('SELECT state, revoked_reason FROM credentials').get()).toEqual({
      state: 'revoked',
      revoked_reason: 'member_removed',
    });
    const response = await w.http(null, 'POST', `/v1/projects/${A}/command-windows`, undefined, {
      authorization: `Bearer ${issued.credential}`,
    });
    expect(response.status).toBe(401);
  });
});

describe('removing a member who confirmed a pairing the device has not collected', () => {
  const confirmed = async (w: World, p: Project, who: Human, packageId: string) => {
    const codes = await started(w);
    const seen = await reviewed(w, who, codes.user_code);
    ok(
      decide(
        p,
        who,
        'pairing.confirm',
        { pairing_id: seen.pairing_id, package_ids: [packageId] },
        { record_version: seen.record_version },
      ),
    );
    return { ...codes, pairing_id: seen.pairing_id };
  };
  const remove = (w: World, p: Project) =>
    ok(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'Left the team.' }));
  const stored = (p: Project, id: string) =>
    p.storage.db
      .prepare(
        `SELECT p.state, p.decided_by, p.deny_reason, r.version
         FROM pairings p JOIN records r ON r.id = p.pairing_id WHERE p.pairing_id = ?`,
      )
      .get(id);

  it('denies it for good, so adding them back does not let the device collect', async () => {
    const { w, p, backend } = setup();
    const pairing = await confirmed(w, p, BEN, backend);
    remove(w, p);
    w.join(p, ANA, BEN, 'contributor');
    expect((await poll(w, pairing.device_code)).body).toEqual({ status: 'denied' });
    expect(p.storage.db.prepare('SELECT count(*) AS n FROM credentials').get()).toEqual({ n: 0 });
  });

  it('denies it in the same change, with a new record version and one event', async () => {
    const { w, p, backend } = setup();
    const pairing = await confirmed(w, p, BEN, backend);
    expect(stored(p, pairing.pairing_id)).toMatchObject({ state: 'confirmed', version: 2 });
    remove(w, p);
    expect(stored(p, pairing.pairing_id)).toEqual({
      state: 'denied',
      decided_by: BEN.user_id,
      deny_reason: 'confirmation_no_longer_valid',
      version: 3,
    });
    await poll(w, pairing.device_code);
    const denied = eventsOf(p).filter((event) => event.type === 'pairing.denied');
    expect(denied).toHaveLength(1);
    expect(denied[0]).toMatchObject({ record_id: pairing.pairing_id });
    expect(JSON.parse(denied[0]!.payload)).toEqual({
      kind: 'adapter',
      reason: 'confirmation_no_longer_valid',
    });
  });

  it("leaves other people's pairings and undecided requests alone", async () => {
    const { w, p, frontend } = setup();
    const anas = await confirmed(w, p, ANA, frontend);
    const undecided = await started(w);
    remove(w, p);
    expect((await poll(w, anas.device_code)).body).toMatchObject({ status: 'issued' });
    expect((await poll(w, undecided.device_code)).body).toMatchObject({ status: 'pending' });
  });

  it('leaves it confirmed when the removal is refused', async () => {
    const { w, p, frontend } = setup();
    const anas = await confirmed(w, p, ANA, frontend);
    expect(w.send(p, ANA, 'member.remove', { user_id: ANA.user_id, reason: 'Leaving.' })).toMatchObject({
      ok: false,
      error: { code: 'last_admin' },
    });
    expect((await poll(w, anas.device_code)).body).toMatchObject({ status: 'issued' });
  });

  it('leaves one that had already expired as expired', async () => {
    const { w, p, backend } = setup();
    const pairing = await confirmed(w, p, BEN, backend);
    w.time.advance(DEFAULT_PAIRING_CONFIG.codeLifetimeMs);
    remove(w, p);
    expect((await poll(w, pairing.device_code)).body).toEqual({ status: 'expired' });
    expect(eventsOf(p).filter((event) => event.type === 'pairing.denied')).toEqual([]);
  });
});

describe('secret hygiene', () => {
  afterEach(() => vi.restoreAllMocks());

  it('pairing logs contain no device code, user code or credential', async () => {
    const lines: string[] = [];
    for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        lines.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
      });
    }
    const { w, p, backend } = setup();
    const { codes, issued } = await paired(w, p, backend, 'evidence_collector');
    // Failures too: a reused device code, a wrong user code, a revoked credential.
    await poll(w, codes.device_code);
    await review(w, BEN, codes.user_code);
    ok(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'Left the team.' }));
    await w.http(null, 'POST', `/v1/projects/${A}/command-windows`, undefined, {
      authorization: `Bearer ${issued.credential}`,
    });
    const secrets = [codes.device_code, codes.user_code, codes.user_code.replace('-', ''), issued.credential];
    const logged = [...lines, ...p.errors.map(String)].join('\n');
    const history = JSON.stringify(eventsOf(p));
    for (const secret of secrets) {
      expect(logged).not.toContain(secret);
      expect(history).not.toContain(secret);
    }
  });
});
