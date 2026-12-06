import { describe, expect, it } from 'vitest';

import { CoordinatorClient, fetchTransport, type Credentials, type FetchLike } from '../src/index.js';
import { FakeCoordinator, PROJECT } from './fake-coordinator.js';

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  credentials: string;
}

/** A `fetch` that forwards to the fake coordinator and records exactly what was sent. */
function recordingFetch(coordinator: FakeCoordinator, captured: Captured[]): FetchLike {
  return async (url, init) => {
    captured.push({
      url,
      method: init.method,
      headers: init.headers,
      body: init.body,
      credentials: init.credentials,
    });
    const path = url.replace('https://coordinator.example', '');
    const response = await coordinator.send({
      method: init.method as 'GET' | 'POST',
      path,
      ...(init.body === undefined ? {} : { body: init.body }),
    });
    return {
      status: response.status,
      text: () => Promise.resolve(response.body === undefined ? '' : JSON.stringify(response.body)),
    };
  };
}

async function runScenario(credentials: Credentials) {
  const coordinator = new FakeCoordinator();
  const captured: Captured[] = [];
  let ids = 0;
  const client = new CoordinatorClient({
    transport: fetchTransport({
      baseUrl: 'https://coordinator.example/',
      credentials,
      fetch: recordingFetch(coordinator, captured),
    }),
    projectId: PROJECT,
    principal: 'human',
    timeoutMs: 25,
    now: () => coordinator.now,
    newRequestId: () => `req_fixedrequest${String(++ids).padStart(4, '0')}`,
  });
  const accept = client.prepare(
    'change_request.accept',
    { change_request_id: 'cr_changerequest01' },
    { record_version: 3, owner_version: 1, membership_policy_version: 2 },
  );
  coordinator.loseNextResponse = true;
  const outcomes = [await client.send(accept), await client.send(accept)];
  return { captured, outcomes };
}

describe('transports', () => {
  it('browser (session) and tool (bearer) transports share the same command logic', async () => {
    const browser = await runScenario({ kind: 'session' });
    const tool = await runScenario({ kind: 'bearer', token: () => 'platform-credential-for-test' });

    // Same outcomes, same requests and bytes, in the same order.
    expect(tool.outcomes).toEqual(browser.outcomes);
    const shape = (c: Captured) => ({ url: c.url, method: c.method, body: c.body });
    expect(tool.captured.map(shape)).toEqual(browser.captured.map(shape));
    expect(browser.captured.map((c) => `${c.method} ${c.url.replace(/^.*\/v1/, '/v1')}`)).toEqual([
      `POST /v1/projects/${PROJECT}/command-windows`,
      `POST /v1/projects/${PROJECT}/commands`,
      `GET /v1/projects/${PROJECT}/commands/req_fixedrequest0001`,
    ]);

    // They differ only in how they authenticate.
    for (const c of browser.captured) {
      expect(c.credentials).toBe('include');
      expect(c.headers['authorization']).toBeUndefined();
    }
    for (const c of tool.captured) {
      expect(c.credentials).toBe('omit');
      expect(c.headers['authorization']).toBe('Bearer platform-credential-for-test');
    }
  });

  it('never puts the credential in a command body', async () => {
    const tool = await runScenario({ kind: 'bearer', token: () => 'platform-credential-for-test' });
    for (const c of tool.captured) expect(c.body ?? '').not.toContain('platform-credential-for-test');
  });

  it('a network failure on a command is an unknown outcome', async () => {
    const client = new CoordinatorClient({
      transport: fetchTransport({
        baseUrl: 'https://coordinator.example',
        credentials: { kind: 'session' },
        fetch: async (url) => {
          if (url.endsWith('/command-windows')) {
            return {
              status: 201,
              text: () =>
                Promise.resolve(
                  JSON.stringify({
                    command_window_id: 'cw_window000001',
                    recovery_epoch: 'ep_recoveryepoch01',
                    expires_at: '2099-01-01T00:00:00Z',
                  }),
                ),
            };
          }
          throw new TypeError('fetch failed');
        },
      }),
      projectId: PROJECT,
      principal: 'human',
      timeoutMs: 25,
    });
    const intent = client.prepare(
      'change_request.accept',
      { change_request_id: 'cr_changerequest01' },
      { record_version: 3, owner_version: 1, membership_policy_version: 2 },
    );
    expect(await client.send(intent)).toMatchObject({ status: 'outcome_unknown', reason: 'network' });
  });
});
