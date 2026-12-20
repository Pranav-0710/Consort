// The real GitHub port (#19, src/auth/github.ts) over a mocked `fetch`. Nothing here reaches GitHub.
import { describe, expect, it } from 'vitest';

import { CLIENT, GITHUB_TOKEN, mockedGitHub } from './support/directory.js';

const INPUT = {
  code: 'the-code',
  verifier: 'the-verifier',
  redirect_uri: 'https://c.test/auth/github/callback',
};

describe('the authorization URL', () => {
  it('carries the state and an S256 challenge, asks for no scope and never holds the secret', () => {
    const url = new URL(
      mockedGitHub().port.authorizeUrl({ state: 's', challenge: 'c', redirect_uri: INPUT.redirect_uri }),
    );
    expect(url.origin + url.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT.client_id,
      redirect_uri: INPUT.redirect_uri,
      state: 's',
      code_challenge: 'c',
      code_challenge_method: 'S256',
      scope: '',
    });
    expect(url.toString()).not.toContain(CLIENT.client_secret);
  });
});

describe('identify', () => {
  it('exchanges the code server-side, then reads the profile once with the token', async () => {
    const { port, requests } = mockedGitHub();
    // Exactly the ID and login: no token, and nothing else from the profile.
    expect(await port.identify(INPUT)).toEqual({ id: 1001, login: 'alice' });
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'POST https://github.com/login/oauth/access_token',
      'GET https://api.github.com/user',
    ]);
    const [exchange, profile] = requests;
    // GitHub answers form-encoded text unless asked for JSON.
    expect(exchange!.headers.get('accept')).toBe('application/json');
    expect(Object.fromEntries(new URLSearchParams(await exchange!.text()))).toEqual({
      ...CLIENT,
      code: INPUT.code,
      redirect_uri: INPUT.redirect_uri,
      code_verifier: INPUT.verifier,
    });
    expect(profile!.headers.get('authorization')).toBe(`Bearer ${GITHUB_TOKEN}`);
    // GitHub's API refuses requests without a user agent.
    expect(profile!.headers.get('user-agent')).toBe('consort-coordinator');
  });

  it.each<[string, () => Response]>([
    // GitHub reports a bad or reused code with status 200 and an error body.
    ['an error body with status 200', () => Response.json({ error: 'bad_verification_code' })],
    ['an error status', () => Response.json({ access_token: GITHUB_TOKEN }, { status: 500 })],
    ['an empty token', () => Response.json({ access_token: '' })],
    ['a token that is not a string', () => Response.json({ access_token: 42 })],
    ['a null body', () => Response.json(null)],
    ['a body that is not JSON', () => new Response('<html>')],
    [
      'a network failure',
      () => {
        throw new TypeError('network down');
      },
    ],
  ])('an exchange answered with %s identifies nobody and reads no profile', async (_name, token) => {
    const { port, requests } = mockedGitHub({ token });
    expect(await port.identify(INPUT)).toBeUndefined();
    expect(requests).toHaveLength(1);
  });

  it.each<[string, () => Response]>([
    ['an error status', () => Response.json({ id: 1001, login: 'alice' }, { status: 403 })],
    ['no ID', () => Response.json({ login: 'alice' })],
    ['an ID that is a string', () => Response.json({ id: '1001', login: 'alice' })],
    ['an ID of zero', () => Response.json({ id: 0, login: 'alice' })],
    ['an ID too large to be exact', () => Response.json({ id: 2 ** 53, login: 'alice' })],
    ['no login', () => Response.json({ id: 1001 })],
    ['a body that is not JSON', () => new Response('<html>')],
    [
      'a network failure',
      () => {
        throw new TypeError('network down');
      },
    ],
  ])('a profile read answered with %s identifies nobody', async (_name, user) => {
    const { port, requests } = mockedGitHub({ user });
    expect(await port.identify(INPUT)).toBeUndefined();
    expect(requests).toHaveLength(2);
  });
});
