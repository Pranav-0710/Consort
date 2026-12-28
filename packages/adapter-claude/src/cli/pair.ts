// `consort pair <project-url>`: gets this computer a platform credential for one project.
//
// It shows a short code that a member types into the panel, waits for their decision and saves the
// credential in a private file. The credential and the device code are never printed. It works with
// the daemon running or not: a running one is told to read its credentials again.
import { hostname, release, type } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  ErrorResponseSchema,
  PollPairingResponseSchema,
  PROTOCOL_VERSION,
  StartPairingResponseSchema,
  type StartPairingRequest,
} from '@consort/protocol';

import { parseProjectUrl, reserveCredential } from '../connection/credentials.js';
import { callDaemon } from '../ipc/client.js';
import { dataDir as defaultDataDir, securePrivateDir } from '../store/paths.js';

export interface PairOptions {
  readonly dataDir?: string;
  readonly fetch?: typeof fetch;
  readonly sleep?: (ms: number) => Promise<unknown>;
}

export async function runPair(address: string | undefined, options: PairOptions = {}): Promise<number> {
  const target = address === undefined ? undefined : parseProjectUrl(address);
  if (target === undefined) {
    console.error('Usage: consort pair <project-url>, such as https://consort.example/projects/prj_…');
    return 2;
  }
  const { origin, projectId } = target;
  const wait = options.sleep ?? sleep;
  const dir = options.dataDir ?? defaultDataDir();
  const post = async (path: string, body: object): Promise<unknown> => {
    try {
      const response = await (options.fetch ?? fetch)(`${origin}/v1/projects/${projectId}/pairings${path}`, {
        method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      return await response.json();
    } catch {
      return undefined;
    }
  };

  let file: ReturnType<typeof reserveCredential>;
  try {
    securePrivateDir(dir);
    file = reserveCredential(dir);
  } catch {
    return fail('the data folder could not be made private to this user. Check its permissions.');
  }
  try {
    const request: StartPairingRequest = {
      kind: 'adapter',
      machine_label: hostname(),
      os: `${type()} ${release()}`,
      client: { name: 'claude-code', version: 'unknown' },
      adapter_version: '0.0.0',
      protocol_version: { major: PROTOCOL_VERSION.major, minor: PROTOCOL_VERSION.minor },
    };
    const answer = await post('', request);
    const started = StartPairingResponseSchema.safeParse(answer).data;
    if (started === undefined) return fail(`pairing could not start (${codeOf(answer)}).`);
    console.log(`Code: ${started.user_code}`);
    console.log(`Enter it in the project's connection panel: ${origin}/connection`);
    console.log('Never paste it into an agent conversation. Waiting for approval…');

    for (let seconds = started.interval_seconds; ;) {
      await wait(seconds * 1000);
      const reply = await post('/poll', { device_code: started.device_code });
      const poll = PollPairingResponseSchema.safeParse(reply).data;
      // A lost answer may have been the credential itself: the next poll then says `consumed`.
      if (poll === undefined || poll.status === 'pending') {
        if (Date.now() > Date.parse(started.expires_at)) return fail('the code expired. Run it again.');
        if (codeOf(reply) === 'pairing_invalid') return fail('the request is no longer valid. Run it again.');
        seconds = poll?.interval_seconds ?? seconds;
        continue;
      }
      if (poll.status === 'denied') return fail('the request was denied.');
      if (poll.status === 'expired') return fail('the code expired. Run it again.');
      if (poll.status === 'consumed')
        return fail('the credential was issued but did not arrive. Run it again.');
      if (poll.project_id !== projectId || poll.kind !== 'adapter') {
        return fail('the coordinator answered for another project.');
      }
      file.save(poll.credential_id, { project_id: projectId, origin, credential: poll.credential });
      break;
    }
  } catch {
    return fail('the credential could not be saved. Run it again.');
  } finally {
    file.discard();
  }
  console.log(`Paired with ${projectId}, for the packages chosen in the panel.`);
  const reloaded = await callDaemon('reload', null, { dataDir: dir, deadlineMs: 20_000 });
  console.log(reloaded.ok ? 'The running daemon is connecting.' : 'Start the daemon with: consort daemon');
  return 0;
}

function codeOf(answer: unknown): string {
  return ErrorResponseSchema.safeParse(answer).data?.error.code ?? 'no readable answer';
}

function fail(message: string): number {
  console.error(`consort pair: ${message}`);
  return 1;
}
