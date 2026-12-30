# @consort/web

**Area:** Web experience (`web`). Reviewers are listed in [CODEOWNERS](../../.github/CODEOWNERS).

React and TypeScript web client: sign-in, invitation links, the project overview, the shared feature room and the connection panel (FIRST_RELEASE_SPEC §3).

**May import:** `@consort/protocol` and `@consort/client`. ESLint enforces this (`eslint.config.mjs`).

## Commands

| Command | What it does |
|---|---|
| `npm run dev -w @consort/web` | Vite dev server with the walkthrough fixture data |
| `VITE_COORDINATOR_URL=http://localhost:8787 npm run dev -w @consort/web` | The same against a running coordinator, through the dev server's proxy (see below) |
| `npm run build -w @consort/web` | Type declarations to `dist/types`, site to `dist/site` |
| `npm test -w @consort/web` | Typechecks `test/`, then runs the tests (including a production build) |

## Layout

- `src/status/`: the status language module. The only place that turns recorded facts into words. `copy.ts` holds every label, meaning and next action; `facts.ts` holds the pure rules. Change wording here and nowhere else.
- `src/data/`: the `DataSource` interface the screens read through, and the view models. `coordinator.ts` is the live source over `@consort/client`. A production build always uses it, at the page's own origin; the dev server uses the fixtures unless `VITE_COORDINATOR_URL` is set (`chooseDataSource` in `source.ts`).
- `src/routes/auth/`: sign-in, the session, signing out and `RequireSession`, which sends a signed-out person to sign-in and back to the page they asked for.
- `src/routes/invite/`: invitation links, `/invite/:projectId#<token>`.
- `src/routes/overview/`: your projects, the project overview, the owned filter and creating invitation links.
- `src/fixtures/`: walkthrough data for development. **Dev builds only.** `loadDataSource` imports it behind `import.meta.env.DEV`, and `test/production-build.test.ts` fails if it reaches a production bundle.
- `src/components/`: `StatusLabel` (a label whose meaning shows on hover and focus) and `StatusFacts` (one row per fact).
- `src/screens/`: the feature room and connection panel. `src/app/` holds the shell and the paths (`app/routes.ts`). The shell's footer shows the deployed commit (`VITE_DEPLOYMENT_ID`, set by the deploy workflows, #18), or "Local build".
- `src/styles/tokens.css`: design tokens as CSS custom properties, light and dark.

## Rules this app keeps

- The six facts (delivery, context supplied, acknowledgement, adoption, reported implementation, verification) each get their own row. Nothing renders "synced", "done", "verified" or "safe to merge".
- A run that is not observed now is never shown as having acknowledged the current task.
- Silence is "Awaiting response", never a failure.
- Participant text renders as escaped text.
- On the overview, what was reported (the last report and the unresolved counts) sits apart from presence, and neither the connection nor the time since anything happened changes it.
- An invitation token travels in the link's fragment and in request bodies, never in a URL path or query, so no server log or Referer header sees it.

## Sign-in and the live coordinator

- **One origin.** The coordinator sends no CORS headers, so the browser only lets the app call it from the coordinator's own origin. A deployed coordinator serves this app itself (#18), and the app calls the origin it was loaded from. Serving the app from any other address, even on the same site, can't work.
- **Dev against a coordinator.** With `VITE_COORDINATOR_URL` set, the dev server passes `/v1` and `/auth` through to that coordinator, so the browser still sees one origin. Set the coordinator's `WEB_ORIGIN` to the dev server's origin (`http://localhost:5173` by default).
- **Coming back after sign-in.** The coordinator always returns to `/`. The page that needed sign-in, such as an invitation link with its token, is kept in `sessionStorage` for that tab and opened once.
- **A session that ends** (a 401 from any request, or its expiry time passing) sends every screen behind sign-in back to the sign-in page, which says the session ended.

### Not shown yet, because the coordinator does not record it

- **Why an invitation link can't be used.** Expired, revoked, used and another project's links are all `invitation_invalid`, so they share one state that names every cause.
- **Names.** Only the viewer's GitHub login is readable. Everyone else is shown by a short user ID.
- **Agents.** The overview lists run IDs only. Agent names and connection state come with run registration (#24).
- **The last report's text.** Only its time is recorded.
- **Evidence.** It shows "No evidence recorded yet" until evidence is recorded (#54, #56).
- **Watching.** There is no watch record, so there is only an "Owned by me" filter.
- **Live updates.** The overview is read once per visit. Following the event stream comes with #60.
- **Feature rooms and connections.** These still read the fixture in dev and say they could not load against a live coordinator (#31, #32).
