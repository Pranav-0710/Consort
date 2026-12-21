// GitHub's side of sign-in (#19): exchange the code for a token, read the profile, drop the token.
//
// The token never leaves `identify`: it is not returned, stored or logged, and it is used for the
// one profile read only (stress E08). No scope is requested, so it grants only public profile
// data. Tests replace this port with a fake; nothing here is exercised against GitHub in CI.

export interface GitHubProfile {
  /** GitHub's numeric account ID, which is never reused. The key for the user. */
  readonly id: number;
  /** Display data only: logins can be renamed and then claimed by someone else. */
  readonly login: string;
}

export interface GitHubPort {
  /** The authorization URL to send the browser to. */
  authorizeUrl(input: { state: string; challenge: string; redirect_uri: string }): string;
  /** The profile behind an authorization code, or undefined if GitHub refuses or fails. */
  identify(input: {
    code: string;
    verifier: string;
    redirect_uri: string;
  }): Promise<GitHubProfile | undefined>;
}

export interface GitHubConfig {
  readonly client_id: string;
  readonly client_secret: string;
  readonly fetch?: typeof fetch;
}

const AUTHORIZE = 'https://github.com/login/oauth/authorize';
const TOKEN = 'https://github.com/login/oauth/access_token';
const USER = 'https://api.github.com/user';

export function githubOAuth(config: GitHubConfig): GitHubPort {
  const send = config.fetch ?? fetch;
  return {
    authorizeUrl: ({ state, challenge, redirect_uri }) => {
      const url = new URL(AUTHORIZE);
      url.searchParams.set('client_id', config.client_id);
      url.searchParams.set('redirect_uri', redirect_uri);
      url.searchParams.set('state', state);
      url.searchParams.set('code_challenge', challenge);
      url.searchParams.set('code_challenge_method', 'S256');
      url.searchParams.set('scope', '');
      return url.toString();
    },
    identify: async ({ code, verifier, redirect_uri }) => {
      try {
        const exchanged = await send(TOKEN, {
          method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: config.client_id,
            client_secret: config.client_secret,
            code,
            redirect_uri,
            code_verifier: verifier,
          }),
        });
        if (!exchanged.ok) return undefined;
        const token = ((await exchanged.json()) as { access_token?: unknown }).access_token;
        if (typeof token !== 'string' || token.length === 0) return undefined;
        const profile = await send(USER, {
          headers: {
            accept: 'application/vnd.github+json',
            authorization: `Bearer ${token}`,
            'user-agent': 'consort-coordinator',
            'x-github-api-version': '2022-11-28',
          },
        });
        if (!profile.ok) return undefined;
        const { id, login } = (await profile.json()) as { id?: unknown; login?: unknown };
        if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof login !== 'string') {
          return undefined;
        }
        return { id, login };
      } catch {
        return undefined;
      }
    },
  };
}
