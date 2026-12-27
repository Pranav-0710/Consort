// A coordinator stand-in for the live data source: each route answers what the test sets, and
// every request is recorded so a test can say what was, and was not, asked.
import type { FetchLike } from '@consort/client';
import { protocolError, type ErrorCode } from '@consort/protocol';

export const BASE = 'https://api.consort.test';
export const USER = { user_id: `usr_${'a'.repeat(32)}`, login: 'alex' };
export const OTHER = `usr_${'b'.repeat(32)}`;
export const PROJECT = 'prj_checkoutlive01';

export interface Sent {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

type Answer = { readonly status: number; readonly body?: unknown } | 'network';
type Handler = (sent: Sent) => Answer;

export const refuse = (status: number, code: ErrorCode): Answer => ({
  status,
  body: { ok: false, error: protocolError(code) },
});

export function fakeFetch(routes: Record<string, Handler | Answer>) {
  const sent: Sent[] = [];
  const fetch: FetchLike = (url, init) => {
    const path = url.slice(BASE.length);
    const request: Sent = {
      method: init.method,
      path,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
    };
    sent.push(request);
    const route = routes[`${init.method} ${path}`];
    const answer = typeof route === 'function' ? route(request) : (route ?? { status: 404 });
    if (answer === 'network') return Promise.reject(new TypeError('Failed to fetch'));
    const text = answer.body === undefined ? '' : JSON.stringify(answer.body);
    return Promise.resolve({ status: answer.status, text: () => Promise.resolve(text) });
  };
  return { fetch, sent, paths: () => sent.map((s) => `${s.method} ${s.path}`) };
}

export const me = (expiresAt = '2026-12-31T00:00:00Z'): Answer => ({
  status: 200,
  body: { user: USER, session: { expires_at: expiresAt }, projects: [{ project_id: PROJECT }] },
});

export const projectList: Answer = {
  status: 200,
  body: {
    projects: [
      { project_id: PROJECT, name: 'Checkout', repository_remote: 'example-org/checkout', role: 'admin' },
    ],
  },
};

export const overviewBody = (rooms: unknown[] = []): Answer => ({
  status: 200,
  body: { project_id: PROJECT, rooms },
});

export const room = {
  feature_id: 'feat_retrysafecheckout',
  title: 'Retry-safe checkout',
  goal: 'A retried checkout never charges twice.',
  responsible_owner_id: USER.user_id,
  packages: [
    { package_id: 'pkg_backend0001', title: 'Backend', owner_id: USER.user_id },
    { package_id: 'pkg_frontend001', title: 'Frontend', owner_id: OTHER },
  ],
  participating_run_ids: ['run_alexrun000001'],
  last_report_at: '2026-11-12T10:20:00Z',
  unresolved: { questions: 1, change_requests: 0, reconciliations: 2 },
};
