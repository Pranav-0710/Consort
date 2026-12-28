# Runbook: staging and demo environments

**Traces to:** rule H12, ARCHITECTURE_BLUEPRINT §3, FIRST_RELEASE_SPEC §7, issue #18.

Consort deploys to two environments. There is no production environment yet (#75).

| | Staging | Demo |
|---|---|---|
| Purpose | The team's shared, real two-machine testing | A stable copy to show |
| Worker | `consort-coordinator-staging` | `consort-coordinator-demo` |
| Gets | Every commit on `main` that passes CI | A commit promoted by hand from staging |
| Workflow | `deploy-staging.yml` | `deploy-demo.yml`, approved by a reviewer |

**State on 2026-12-28: staging is live, demo has not been deployed to.** Staging was turned on and first deployed on 2026-12-27, at <https://consort-coordinator-staging.consort-app.workers.dev>. A GitHub sign-in was checked by hand, and the log scan found nothing. Demo has only the Cloudflare account, which both share. Update this page after its first deploy.

The two environments share no storage, secrets, OAuth app or rate limiter counts. The Worker serves the built web app and the API from one origin, so the session cookie stays first-party and the CSRF check has exactly one site to allow ([ADR 0002](../decisions/0002-pre-project-identity-store.md), "Cookies and Origin"). Walkthrough fixtures never ship: the web build fails if one is included.

## Cloudflare plan and allowances

**Plan in use:** Workers Free, on the Cloudflare account "Consort", created on 2026-12-23. Update this if the plan changes.

Allowances below are from Cloudflare's documentation, read on 2026-12-22 and 2026-12-23. **No capacity has been measured**: these are the provider's figures, not what Consort can carry. #69 measures and sets real limits.

| Allowance on Workers Free | Figure | Source |
|---|---|---|
| Durable Objects with SQLite storage | Available, and the only kind Free allows. Both of Consort's classes use it. | [Pricing][do-pricing] |
| Worker requests | 100,000 a day | [Limits][w-limits] |
| Worker CPU time | 10 ms per HTTP request | [Limits][w-limits] |
| Durable Object requests | 100,000 a day. Incoming web socket messages count at 20 to 1. | [Pricing][do-pricing] |
| Durable Object duration | 13,000 GB-s a day | [Pricing][do-pricing] |
| SQLite rows read / written | 5 million / 100,000 a day | [Pricing][do-pricing] |
| SQLite storage | 5 GB in total, 1 GB per object. The limits page's table says 10 GB per object without naming a plan, but its FAQ gives 1 GB for Free. | [Pricing][do-pricing], [limits][do-limits] |
| Static files | Requests are free and unlimited | [Billing][assets] |
| Workers Logs | 500 MB a day, kept at most 7 days | [Workers Logs][logs] |

- Daily allowances reset at 00:00 UTC and apply to the whole account, so staging can use up demo's. When one runs out, requests fail until the reset.
- The rate limiter binding counts per Cloudflare location and is approximate ([rate limiting][ratelimit]). Its page does not say which plans include it, but staging's first deploy, on Workers Free, accepted it.

## One-time setup

Do this for staging first, then repeat it for demo. Keep every value in the team's password manager, never in chat, an issue or the repo. [.env.example](../../.env.example) lists all the names.

1. **Cloudflare.** Create the account, turn on two-factor authentication and choose the `workers.dev` subdomain. The environment's origin is then `https://consort-coordinator-<environment>.<subdomain>.workers.dev`. Ours is `consort-app`.
2. **GitHub OAuth app.** Create one app per environment, so that each has its own client secret.

   | Field | Value |
   |---|---|
   | Homepage URL | the environment's origin |
   | Authorization callback URL | the environment's origin followed by `/auth/github/callback` |

3. **Worker secrets.** Use Node 22.19 or later: Wrangler refuses to run on anything older, although the repo itself allows 22.13. After `npm ci`, from `apps/coordinator`, run `npx wrangler login`, then this for each name. Wrangler asks for the value, so it never reaches your shell history. The first time, it also asks to create the Worker: accept.

   ```
   npx wrangler secret put <NAME> --env staging
   ```

   | Name | Value |
   |---|---|
   | `SESSION_EPOCH` | `1`. Only ever raised. Record the highest value used, outside Cloudflare. |
   | `USER_ID_KEY` | 32 or more random characters. **Never change it**: every person would get a new ID and lose their projects. Keep a copy outside Cloudflare. |
   | `OAUTH_STATE_KEY` | 32 or more random characters, different from the one above. |
   | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | From step 2. |

   Make a random value with `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
4. **Cloudflare API token.** Create an account API token with the "Edit Cloudflare Workers" permissions, limited to this one account. Use a separate token per environment.
5. **GitHub environments.** In the repository's Settings, Environments, create `staging` and `demo`.
   - Limit both to the `main` branch.
   - Give `demo` a required reviewer.
   - Add the secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`, and the variable `WEB_ORIGIN` (the origin from step 1, with no trailing slash).
6. **Turn staging on.** Set the repository variable `STAGING_DEPLOY_ENABLED` to `true`. Until then merges deploy nothing.

## Deploy

- **Staging** needs nothing: merge to `main`. If `main` moves on before a commit's CI ends, that commit is skipped and the newer one deploys.
- **Demo:** in Actions, run "Deploy demo" from `main` with the full SHA of a commit that reached staging. The workflow refuses any other commit, then waits for the reviewer.
- **Neither goes back to an older commit.** Before uploading, the workflow reads the commit the environment runs and refuses to deploy one that doesn't include it, or one that doesn't keep its storage migrations.

After uploading, the workflow asks the environment for its version and its web page, and sends sign-in a made-up session. It passes only if the version is the commit just deployed, the page loads and the session is refused with 401. That takes the Worker, its secrets and the Directory's storage all working. It does not test a real GitHub sign-in: sign in once by hand after the first deploy.

## Which version is running

The footer of the web app shows `Version` and the first 12 characters of the deployed commit, `/version.txt` gives all 40, and the Worker version carries the same 12 as its tag. Every line in Workers Logs carries that version's ID as `$workers.scriptVersion.id`. To match an ID to its tag, from `apps/coordinator`:

```
npx wrangler versions list --env staging
```

Cloudflare's own invocation logs are turned off on purpose, because they record request URLs and headers, client addresses included. Only the coordinator's allowlisted log lines are kept.

## If a deploy fails

| What you see | What to do |
|---|---|
| A required secret is missing | Set it (setup, step 3) and re-run the job. Nothing was uploaded. |
| "does not come after it" | The environment already runs a newer commit, or one that isn't on `main`. Nothing was uploaded. If it's newer, fix forward, as below. If it isn't on `main`, someone deployed it by hand: check that `main` has all of its storage migrations, with the same names in the same order, then deploy `main` by hand, as below. |
| "Can't tell which version" | `/version.txt` didn't answer with a commit. Nothing was uploaded. Open it in a browser, and re-run the job once it answers. If it shows a web page, someone deployed by hand without that file: deploy the same commit by hand again, as below. |
| "storage migrations" | The commit removes, replaces or renames a migration that the environment has already run, or the file named in the message could not be read. It covers projects (`db/migrations.ts`) and the Directory (`directory/schema.ts`). Nothing was uploaded. Put the migration back as it was and fix forward, as below. |
| The new version never shows | The upload worked but the old version still answers. Check what is live with `npx wrangler deployments status --env staging`, then re-run the job. |
| Sign-in answers 503 | A secret is malformed (a key under 32 characters, an epoch that isn't a positive whole number), or the Directory could not start. The Worker's logs show which. |
| Sign-in answers 200, or the page isn't 200 | The routing in `wrangler.jsonc` is wrong. |
| "Deploy log scan" fails | Treat it as an exposure: follow [SECRET_EXPOSURE.md](SECRET_EXPOSURE.md), rotate first, then delete that run's logs. |

**To undo a bad change, revert it on `main`** and let staging deploy the revert. **If the change added a storage migration, don't revert it: fix it with a new commit.** Project storage that has been migrated can't be opened by code without that migration, so a revert would make every migrated project unavailable. The Directory survives a revert, but the next migration would take the reverted one's number and nobody could sign in. The workflow refuses such a revert. Don't use `wrangler rollback`: an old version brings back its old secrets, session epoch included, and may not read storage that a newer version has migrated.

**To deploy by hand**, only when a row above says so: check out the commit, run `npm ci`, run `npm run build` with the environment variable `VITE_DEPLOYMENT_ID` set to the commit's full SHA, and write the same SHA to `apps/web/dist/site/version.txt`. Then, from `apps/coordinator`, run `npx wrangler deploy --env staging --var WEB_ORIGIN:<origin> --tag <first 12 characters of the SHA>`. The workflow reads that file before the next deploy.

[do-pricing]: https://developers.cloudflare.com/durable-objects/platform/pricing/
[do-limits]: https://developers.cloudflare.com/durable-objects/platform/limits/
[w-limits]: https://developers.cloudflare.com/workers/platform/limits/
[assets]: https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/
[logs]: https://developers.cloudflare.com/workers/observability/logs/workers-logs/
[ratelimit]: https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/
