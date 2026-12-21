import { isId, protocolError } from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import { CoordinatorClient, OutcomeUnknownError } from '../src/index.js';
import { FakeCoordinator, PROJECT } from './fake-coordinator.js';

const TIMEOUT_MS = 25;
const ACCEPT = { change_request_id: 'cr_changerequest01' } as const;
const AUTHORITY = { record_version: 3, owner_version: 1, membership_policy_version: 2 } as const;

function setup() {
  const coordinator = new FakeCoordinator();
  const client = new CoordinatorClient({
    transport: coordinator,
    projectId: PROJECT,
    principal: 'human',
    timeoutMs: TIMEOUT_MS,
    now: () => coordinator.now,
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
      coordinator.now += 16 * 60 * 1000;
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
