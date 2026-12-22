// Checks the deploy environments in apps/coordinator/wrangler.jsonc (#18). Wrangler environments do
// not inherit bindings, so one added only at the top level is missing from staging and demo, and the
// deployed Worker fails where it is used. Nothing else catches that before a deploy.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

interface RateLimiter {
  readonly name: string;
  readonly namespace_id: string;
  readonly simple: { readonly limit: number; readonly period: number };
}

interface Bindings {
  readonly durable_objects: { readonly bindings: readonly { name: string; class_name: string }[] };
  readonly ratelimits: readonly RateLimiter[];
  readonly secrets?: { readonly required: readonly string[] };
}

interface Config extends Bindings {
  readonly observability: { readonly logs: { readonly invocation_logs: boolean } };
  readonly env: Readonly<Record<string, Bindings>>;
}

const read = (path: string) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');

const parsed = ts.parseConfigFileTextToJson('wrangler.jsonc', read('apps/coordinator/wrangler.jsonc'));
if (parsed.error !== undefined) throw new Error('wrangler.jsonc does not parse');
const config = parsed.config as Config;
const environments = Object.entries(config.env);

/** Every key set in .env.example, and whether any has a value. */
const example = read('.env.example')
  .split(/\r?\n/)
  .filter((line) => line !== '' && !line.startsWith('#'))
  .map((line) => ({ name: line.slice(0, line.indexOf('=')), value: line.slice(line.indexOf('=') + 1) }));

describe('deploy environments', () => {
  it('are staging and demo', () => {
    expect(environments.map(([name]) => name)).toEqual(['staging', 'demo']);
  });

  it.each(environments)('%s binds every Durable Object the Worker uses', (_name, env) => {
    expect(env.durable_objects).toEqual(config.durable_objects);
  });

  it.each(environments)('%s has every rate limiter, with the same limits', (_name, env) => {
    const limits = (limiters: readonly RateLimiter[]) =>
      limiters.map(({ name, simple }) => ({ name, simple }));
    expect(limits(env.ratelimits)).toEqual(limits(config.ratelimits));
  });

  it('share no rate limiter counts, which would let one environment use up the other', () => {
    const ids = [config, ...Object.values(config.env)].flatMap((env) =>
      env.ratelimits.map((limiter) => limiter.namespace_id),
    );
    expect(new Set(ids).size).toBe(ids.length);
  });

  it.each(environments)('%s refuses to deploy without the secrets sign-in needs', (_name, env) => {
    expect(env.secrets?.required).toEqual([
      'SESSION_EPOCH',
      'USER_ID_KEY',
      'OAUTH_STATE_KEY',
      'GITHUB_CLIENT_ID',
      'GITHUB_CLIENT_SECRET',
    ]);
  });

  it("keep Cloudflare's invocation logs off, because they record client addresses", () => {
    expect(config.observability.logs.invocation_logs).toBe(false);
  });
});

describe('.env.example', () => {
  it('lists every required Worker secret', () => {
    const names = example.map(({ name }) => name);
    for (const [, env] of environments)
      expect(names).toEqual(expect.arrayContaining([...env.secrets!.required]));
  });

  it('holds no values', () => {
    expect(example.filter(({ value }) => value !== '')).toEqual([]);
  });
});
