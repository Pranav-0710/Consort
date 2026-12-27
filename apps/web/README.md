# @consort/web

**Area:** Web experience (`web`). Reviewers are listed in [CODEOWNERS](../../.github/CODEOWNERS).

React and TypeScript web client: project overview, shared feature room and connection panel (FIRST_RELEASE_SPEC §3).

**May import:** `@consort/protocol` and `@consort/client`. ESLint enforces this (`eslint.config.mjs`).

## Commands

| Command | What it does |
|---|---|
| `npm run dev -w @consort/web` | Vite dev server with the walkthrough fixture data |
| `npm run build -w @consort/web` | Type declarations to `dist/types`, site to `dist/site` |
| `npm test -w @consort/web` | Typechecks `test/`, then runs the tests (including a production build) |

## Layout

- `src/status/`: the status language module. The only place that turns recorded facts into words. `copy.ts` holds every label, meaning and next action; `facts.ts` holds the pure rules. Change wording here and nowhere else.
- `src/data/`: the `DataSource` interface the screens read through, and the view models. Production uses `unavailableSource` until the coordinator client (#27) exists.
- `src/fixtures/`: walkthrough data for development. **Dev builds only.** `loadDataSource` imports it behind `import.meta.env.DEV`, and `test/production-build.test.ts` fails if it reaches a production bundle.
- `src/components/`: `StatusLabel` (a label whose meaning shows on hover and focus) and `StatusFacts` (one row per fact).
- `src/screens/`: the three screens. `src/app/` holds the shell and routes. The shell's footer shows the deployed commit (`VITE_DEPLOYMENT_ID`, set by the deploy workflows, #18), or "Local build".
- `src/styles/tokens.css`: design tokens as CSS custom properties, light and dark.

## Rules this app keeps

- The six facts (delivery, context supplied, acknowledgement, adoption, reported implementation, verification) each get their own row. Nothing renders "synced", "done", "verified" or "safe to merge".
- A run that is not observed now is never shown as having acknowledged the current task.
- Silence is "Awaiting response", never a failure.
- Participant text renders as escaped text.
