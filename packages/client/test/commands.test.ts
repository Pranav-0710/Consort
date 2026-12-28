import { isId, protocolError } from '@consort/protocol';
import { describe, expect, it, vi } from 'vitest';

import { CoordinatorClient, fetchTransport, OutcomeUnknownError, WEB_CLIENT_HEADER } from '../src/index.js';
import { FakeCoordinator, PROJECT } from './fake-coordinator.js';

const TIMEOUT_MS = 25;
const ACCEPT = { change_request_id: 'cr_changerequest01' } as const;
const AUTHORITY = { record_version: 3, owner_version: 1, membership_policy_version: 2 } as const;

/** `clockAheadMs`: how far the device clock runs ahead of the coordinator's. */
function setup(clockAheadMs = 0) {
  const coordinator = new FakeCoordinator();
  const client = new CoordinatorClient({
    transport: coordinator,
    projectId: PROJECT,
    principal: 'human',
    timeoutMs: TIMEOUT_MS,
    now: () => coordinator.now + clockAheadMs,
  });
  const accept = () => client.prepare('change_request.accept', ACCEPT, AUTHORITY);
  return { coordinator, client, accept };
}

const requestIdOf = (body: string | undefined) =>
  (JSON.parse(body ?? '{}') as { request_id?: string }).request_id;

describe('commands', () => {
  it('a timed-out acceptance is queried by its original ID and never re-sent with a new ID', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();

    // The acceptance commits, but its response never arrives.
    coordinator.loseNextResponse = true;
    expect(await client.send(intent)).toEqual({
      status: 'outcome_unknown',
      request_id: intent.request_id,
      reason: 'timeout',
    });

    // Nothing new may start until this is resolved.
    expect(() => accept()).toThrow(OutcomeUnknownError);

    // Sending again asks for the receipt by the original ID, finds the commit, and stops there.
    const settled = await client.send(intent);
    expect(settled).toMatchObject({ status: 'committed', request_id: intent.request_id });
    expect(coordinator.receiptReads.map((r) => r.path)).toEqual([
      `/v1/projects/${PROJECT}/commands/${intent.request_id}`,
    ]);
    expect(coordinator.commandPosts).toHaveLength(1);
    expect(requestIdOf(coordinator.commandPosts[0]?.body)).toBe(intent.request_id);

    // Resolved: a new intent is allowed, and it gets a different ID.
    expect(accept().request_id).not.toBe(intent.request_id);
  });

  it('a sign-in refusal of a resend does not settle the earlier send', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    coordinator.nextCommandAnswer = { status: 502, body: undefined };
    expect(await client.send(intent)).toMatchObject({ status: 'outcome_unknown' });

    // The first send may still arrive and commit, so this refusal is not its outcome.
    coordinator.nextCommandAnswer = {
      status: 401,
      body: { ok: false, error: protocolError('unauthenticated') },
    };
    expect(await client.send(intent)).toMatchObject({ status: 'outcome_unknown' });
    expect(() => accept()).toThrow(OutcomeUnknownError);
    expect(await client.send(intent)).toMatchObject({ status: 'committed' });
  });

  it('a lost request with no receipt is resent with the same ID and identical bytes', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    coordinator.nextCommandAnswer = {
      status: 503,
      body: { ok: false, error: protocolError('outcome_unknown') },
    };

    expect(await client.send(intent)).toMatchObject({
      status: 'outcome_unknown',
      reason: 'coordinator_unsure',
    });
    expect(await client.send(intent)).toMatchObject({ status: 'committed', replayed: false });

    const [first, second] = coordinator.commandPosts;
    expect(second?.body).toBe(first?.body);
    expect(requestIdOf(second?.body)).toBe(intent.request_id);
    expect(coordinator.receiptReads).toHaveLength(1);
  });

  it('same request ID with a different payload surfaces a conflict and does not retry', async () => {
    const { coordinator, client } = setup();
    const intent = client.prepare('change_request.accept', ACCEPT, AUTHORITY);
    // The coordinator already holds this request ID with other content.
    coordinator.seedReceipt(intent.request_id, '{"other":"content"}');

    const outcome = await client.send(intent);
    expect(outcome).toMatchObject({ status: 'conflict', error: { code: 'request_id_conflict' } });
    expect(intent.state).toBe('conflict');

    const before = coordinator.requests.length;
    expect(await client.send(intent)).toBe(outcome);
    expect(await client.query(intent)).toBe(outcome);
    expect(coordinator.requests).toHaveLength(before);
  });

  it('an expired window or epoch mismatch surfaces reconcile-required and never replays silently', async () => {
    // The coordinator refuses an expired window.
    {
      const { coordinator, client, accept } = setup();
      await client.send(accept()); // caches a window
      const intent = accept();
      coordinator.nextCommandAnswer = {
        status: 409,
        body: { ok: false, error: protocolError('command_window_invalid') },
      };
      expect(await client.send(intent)).toMatchObject({
        status: 'reconcile_required',
        reason: 'window_invalid',
      });
      const posts = coordinator.commandPosts.length;
      expect(await client.send(intent)).toMatchObject({ status: 'reconcile_required' });
      expect(coordinator.commandPosts).toHaveLength(posts);

      // The next intent gets a fresh window rather than the refused one.
      const windowsBefore = coordinator.requests.filter((r) => r.path.endsWith('/command-windows')).length;
      await client.send(accept());
      expect(coordinator.requests.filter((r) => r.path.endsWith('/command-windows'))).toHaveLength(
        windowsBefore + 1,
      );
    }

    // The project was restored under a new recovery epoch.
    {
      const { coordinator, client, accept } = setup();
      await client.send(accept());
      coordinator.epoch = 'ep_restoredepoch02';
      const intent = accept();
      expect(await client.send(intent)).toMatchObject({
        status: 'reconcile_required',
        reason: 'epoch_mismatch',
        error: { code: 'recovery_epoch_mismatch' },
      });
      const posts = coordinator.commandPosts.length;
      expect(await client.send(intent)).toMatchObject({ status: 'reconcile_required' });
      expect(coordinator.commandPosts).toHaveLength(posts);
    }

    // A timed-out command whose window has since expired, with no receipt, is not replayed.
    {
      const { coordinator, client, accept } = setup();
      const intent = accept();
      coordinator.nextCommandAnswer = { status: 503, body: undefined };
      expect(await client.send(intent)).toMatchObject({
        status: 'outcome_unknown',
        reason: 'unreadable_response',
      });
      coordinator.now += 21 * 60 * 1000;
      expect(await client.send(intent)).toMatchObject({
        status: 'reconcile_required',
        reason: 'window_expired',
      });
      expect(coordinator.commandPosts).toHaveLength(1);
      expect(coordinator.receiptReads).toHaveLength(1);
    }
  });

  it('creates the request ID once per intent and keeps it for every send', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    expect(isId('request', intent.request_id)).toBe(true);
    coordinator.loseNextResponse = true;
    await client.send(intent);
    await client.send(intent);
    await client.send(intent);
    const ids = coordinator.requests
      .filter((r) => r.path.includes('/commands'))
      .map((r) => (r.body === undefined ? r.path.split('/').pop() : requestIdOf(r.body)));
    expect(new Set(ids)).toEqual(new Set([intent.request_id]));
  });

  it('a committed intent is never sent again', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    const outcome = await client.send(intent);
    expect(outcome).toMatchObject({ status: 'committed', events: [101], replayed: false });
    expect(await client.send(intent)).toBe(outcome);
    expect(coordinator.commandPosts).toHaveLength(1);
  });

  it('a command that fails local validation is rejected before anything is sent', async () => {
    const { coordinator, client } = setup();
    // Missing the authority versions an acceptance must name.
    const intent = client.prepare('change_request.accept', ACCEPT, { record_version: 3 });
    expect(await client.send(intent)).toMatchObject({
      status: 'rejected',
      sent: false,
      error: { code: 'missing_expected_version' },
    });
    expect(coordinator.commandPosts).toHaveLength(0);
  });

  it('without a command window nothing is sent and the intent can be sent later', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    coordinator.windowsUnavailable = true;
    expect(await client.send(intent)).toEqual({ status: 'not_sent', request_id: intent.request_id });
    expect(coordinator.commandPosts).toHaveLength(0);
    // Not sending is not an unknown outcome: new intents stay allowed.
    expect(() => accept()).not.toThrow();

    coordinator.windowsUnavailable = false;
    expect(await client.send(intent)).toMatchObject({ status: 'committed', request_id: intent.request_id });
  });

  it('a refusal is final for that request ID', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    coordinator.nextCommandAnswer = {
      status: 409,
      body: { ok: false, error: protocolError('stale_version') },
    };
    const outcome = await client.send(intent);
    expect(outcome).toMatchObject({ status: 'rejected', sent: true, error: { code: 'stale_version' } });
    expect(await client.send(intent)).toBe(outcome);
    expect(coordinator.commandPosts).toHaveLength(1);
  });

  it('an unreadable success body is an unknown outcome, not a success', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    coordinator.nextCommandAnswer = { status: 200, body: { ok: true, request_id: 'req_someoneelse0001' } };
    expect(await client.send(intent)).toMatchObject({
      status: 'outcome_unknown',
      reason: 'unreadable_response',
    });
  });

  it('browser commands carry the web-client header the coordinator requires', async () => {
    const seen: Record<string, string>[] = [];
    const coordinator = new FakeCoordinator();
    const transport = fetchTransport({
      baseUrl: 'https://coordinator.example',
      credentials: { kind: 'session' },
      fetch: async (url, init) => {
        seen.push(init.headers);
        const response = await coordinator.send({
          method: init.method as 'GET' | 'POST',
          path: url.replace('https://coordinator.example', ''),
          ...(init.body === undefined ? {} : { body: init.body }),
        });
        return { status: response.status, text: () => Promise.resolve(JSON.stringify(response.body)) };
      },
    });
    const client = new CoordinatorClient({ transport, projectId: PROJECT, principal: 'human' });
    const intent = client.prepare('change_request.accept', ACCEPT, AUTHORITY);
    expect(await client.send(intent)).toMatchObject({ status: 'committed' });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const headers of seen) expect(headers[WEB_CLIENT_HEADER]).toBe('web');
  });

  it('a refused resend never makes an earlier send final unless the refusal was recorded', async () => {
    for (const code of [
      'sign_in_unavailable',
      'limit_exceeded',
      'project_unavailable',
      'internal_error',
      'unauthenticated',
    ] as const) {
      const { coordinator, client, accept } = setup();
      const intent = accept();
      // The first send is slow: it reaches the coordinator only after the resend is refused.
      coordinator.nextCommandAnswer = { status: 504, body: undefined };
      expect(await client.send(intent), code).toMatchObject({ status: 'outcome_unknown' });
      coordinator.nextCommandAnswer = { status: 503, body: { ok: false, error: protocolError(code) } };
      expect(await client.send(intent), code).toMatchObject({ status: 'outcome_unknown' });
      expect(() => accept(), code).toThrow(OutcomeUnknownError);

      // The first send arrives and commits; the next send finds it by its receipt.
      coordinator.commitLate(intent.request_id, coordinator.commandPosts[0]!.body!);
      expect(await client.send(intent), code).toMatchObject({ status: 'committed', replayed: true });
      expect(coordinator.committedCount(), code).toBe(1);
    }
  });

  it('a refused resend is final once the coordinator recorded the refusal', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    coordinator.nextCommandAnswer = { status: 504, body: undefined };
    await client.send(intent);
    coordinator.recordRefusals = true;
    coordinator.nextCommandAnswer = {
      status: 409,
      body: { ok: false, error: protocolError('stale_version') },
    };
    expect(await client.send(intent)).toMatchObject({ status: 'rejected', error: { code: 'stale_version' } });
    expect(client.unresolved()).toEqual([]);
  });

  it('nothing new can be sent while an outcome is unknown, even while it is being settled', async () => {
    const { coordinator, client, accept } = setup();
    const first = accept();
    const second = accept();
    coordinator.nextCommandAnswer = { status: 504, body: undefined };
    expect(await client.send(first)).toMatchObject({ status: 'outcome_unknown' });

    // An intent prepared before the timeout still waits.
    await expect(client.send(second)).rejects.toThrow(OutcomeUnknownError);
    expect(coordinator.commandPosts).toHaveLength(1);

    // While the unknown one is being settled, nothing new can start either.
    coordinator.holdReceipts = true;
    const settling = client.send(first);
    expect(() => accept()).toThrow(OutcomeUnknownError);
    await expect(client.send(second)).rejects.toThrow(OutcomeUnknownError);
    coordinator.holdReceipts = false;
    coordinator.releaseReceipts();
    expect(await settling).toMatchObject({ status: 'committed' });
    expect(await client.send(second)).toMatchObject({ status: 'committed' });
  });

  it('a refusal with a code from a newer coordinator is still settled, never stuck', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    coordinator.recordRefusals = true;
    coordinator.nextCommandAnswer = {
      status: 422,
      body: { ok: false, error: { code: 'pairing_expired', message: 'newer' } },
    };
    const outcome = await client.send(intent);
    expect(outcome).toMatchObject({
      status: 'rejected',
      error: { code: 'unrecognised', reported_code: 'pairing_expired' },
    });
    expect(client.unresolved()).toEqual([]);
    expect(accept().request_id).not.toBe(intent.request_id);
  });

  it('an unreadable answer from a newer coordinator says the client is outdated', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    coordinator.nextCommandAnswer = {
      status: 200,
      body: { ok: true, request_id: intent.request_id, outcome: 'committed_later', events: [] },
    };
    expect(await client.send(intent)).toMatchObject({ status: 'outcome_unknown', reason: 'client_outdated' });
  });

  it('query reads the receipt but never resends', async () => {
    const { coordinator, client, accept } = setup();
    const intent = accept();
    coordinator.nextCommandAnswer = {
      status: 503,
      body: { ok: false, error: protocolError('outcome_unknown') },
    };
    await client.send(intent);
    expect(await client.query(intent)).toMatchObject({ status: 'outcome_unknown' });
    expect(coordinator.commandPosts).toHaveLength(1);
    expect(coordinator.receiptReads).toHaveLength(1);
  });

  it('an agent run sends its identity chain, frozen when the intent was prepared', async () => {
    const coordinator = new FakeCoordinator();
    let generation = 4;
    const client = new CoordinatorClient({
      transport: coordinator,
      projectId: PROJECT,
      principal: 'agent_run',
      timeoutMs: TIMEOUT_MS,
      now: () => coordinator.now,
      agentIdentity: () => ({
        connection_id: 'conn_connection001',
        connection_generation: 1,
        run_id: 'run_agentrun000001',
        context_generation: generation,
        checkout_id: 'chk_checkout000001',
      }),
    });
    const intent = client.prepare('question.ask', {
      to: { kind: 'member', user_id: 'usr_backendowner01' },
      text: 'Is it safe to retry a timed-out purchase request?',
    });
    generation = 5;
    expect(await client.send(intent)).toMatchObject({ status: 'committed' });
    const sent = JSON.parse(coordinator.commandPosts[0]?.body ?? '{}') as {
      agent?: { context_generation: number };
    };
    expect(sent.agent?.context_generation).toBe(4);
  });
});

describe('the end of a command window (#111)', () => {
  const MINUTE = 60 * 1000;
  const WINDOW_MS = 15 * MINUTE;
  const windowsIssued = (coordinator: FakeCoordinator) =>
    coordinator.requests.filter((r) => r.path.endsWith('/command-windows')).length;

  // The client resends only while one timeout (here TIMEOUT_MS) is left in the window.
  /** Sends one intent `leftMs` before the end of a fresh window, held up on the network. */
  async function heldNearTheEnd(clockAheadMs = 0, leftMs = 1_000) {
    const { coordinator, client, accept } = setup(clockAheadMs);
    const issuedAt = coordinator.now;
    await client.send(accept()); // caches the window
    const end = issuedAt + WINDOW_MS;
    coordinator.now = end - leftMs;
    const intent = accept();
    coordinator.holdNextCommand = true;
    expect(await client.send(intent)).toMatchObject({ status: 'outcome_unknown', reason: 'timeout' });
    expect(windowsIssued(coordinator)).toBe(1); // sent under the first window
    return { coordinator, client, accept, intent, end };
  }

  it('a send held up near the end of its window and arriving late applies once', async () => {
    const { coordinator, client, accept, intent, end } = await heldNearTheEnd();
    const posts = coordinator.commandPosts.length;

    // Less than one timeout is left: too late to resend, but the held send can still commit.
    coordinator.now = end - TIMEOUT_MS / 2;
    expect(await client.send(intent)).toMatchObject({ status: 'outcome_unknown', reason: 'window_closing' });
    expect(intent.state).toBe('outcome_unknown');
    expect(coordinator.commandPosts).toHaveLength(posts);
    expect(() => accept()).toThrow(OutcomeUnknownError);

    // The held send arrives and commits.
    expect(await coordinator.deliverHeld()).toMatchObject({ status: 200 });
    expect(await client.send(intent)).toMatchObject({ status: 'committed', replayed: true });
    expect(coordinator.committedCount()).toBe(2); // the first intent, and this one once
  });

  it('becomes reconcile-required only once the window has really ended, after reading the receipt again', async () => {
    const { coordinator, client, accept, intent, end } = await heldNearTheEnd();

    coordinator.now = end + 60_000; // just past the end, inside the margin for the device clock
    expect(await client.send(intent)).toMatchObject({ status: 'outcome_unknown', reason: 'window_closing' });
    expect(() => accept()).toThrow(OutcomeUnknownError);

    // The held send arrives after the end and is refused, so it can never apply.
    expect(await coordinator.deliverHeld()).toMatchObject({ status: 409 });

    coordinator.now = end + 5 * MINUTE;
    const reads = coordinator.receiptReads.length;
    expect(await client.send(intent)).toMatchObject({
      status: 'reconcile_required',
      reason: 'window_expired',
    });
    expect(coordinator.receiptReads).toHaveLength(reads + 1);
    expect(coordinator.commandPosts.length).toBe(2);
    expect(() => accept()).not.toThrow();
  });

  it('a receipt read that began before the deadline never makes the outcome final', async () => {
    const { coordinator, client, intent, end } = await heldNearTheEnd();
    coordinator.now = end + 5 * MINUTE - 1;
    coordinator.holdReceipts = true;
    const reads = coordinator.receiptReads.length;
    const settling = client.send(intent);
    await vi.waitFor(() => expect(coordinator.receiptReads).toHaveLength(reads + 1));
    // The read is slow, and the deadline passes before it is answered.
    coordinator.now = end + 6 * MINUTE;
    coordinator.holdReceipts = false;
    coordinator.releaseReceipts();
    expect(await settling).toMatchObject({ status: 'outcome_unknown', reason: 'window_closing' });
  });

  it('a commit that arrives in the last moment is found by the final receipt read', async () => {
    const { coordinator, client, intent, end } = await heldNearTheEnd();
    coordinator.now = end - 1;
    await coordinator.deliverHeld();
    coordinator.now = end + 10 * MINUTE;
    expect(await client.send(intent)).toMatchObject({ status: 'committed' });
  });

  it('a device clock running fast does not make the outcome final early', async () => {
    // Four minutes fast: the device thinks the window ended before it really did.
    const { coordinator, client, accept, intent, end } = await heldNearTheEnd(4 * MINUTE, 4 * MINUTE + 1_000);
    coordinator.now = end - TIMEOUT_MS / 2;
    expect(await client.send(intent)).toMatchObject({ status: 'outcome_unknown', reason: 'window_closing' });
    expect(() => accept()).toThrow(OutcomeUnknownError);

    await coordinator.deliverHeld();
    expect(await client.send(intent)).toMatchObject({ status: 'committed' });
    expect(coordinator.committedCount()).toBe(2);
  });
});
