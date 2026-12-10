# 0002: Keep pre-project identity in a Directory Durable Object

- **Status:** Proposed
- **Date:** 2026-12-08, revised 2026-12-09 after review
- **Deciders:** pending team review
- **Issue:** #17

## Context

Each project's coordinator holds that project's membership (`../planning/ROOM_AGENT_CONTRACT.md §3`, "Coordination boundary"). Four things exist before or outside any project, and the baseline does not say where they live:

- GitHub users
- web sessions and OAuth state
- each person's list of projects
- tombstones for disabled and deleted projects

#19 and #20 build on the answer. The candidates are one global SQLite-backed Durable Object (the "Directory") and a D1 database.

**What the store needs:**

- A revoked session must stop working on the next request, so session reads can't come from a stale replica or cache.
- An OAuth state must be usable once, even if two callbacks race.
- Traffic is one session lookup per browser request, plus rare writes. Adapters don't use this store: their credentials live in the project (#21). This assumes the #21 user code is always entered inside a project's own page, as its project-scoped `POST .../pairings` route implies. A global verification page would need a global code-to-project map, and a revision of this record.

**What is assumed:** a small team's traffic. Nothing has been deployed or measured, and this comparison comes from Cloudflare's documentation and this repo's code.

## Decision

**Use one Durable Object class, `Directory`, with a single instance named `directory`.** Both options meet the needs above and perform alike, because a D1 database is itself one Durable Object. The Directory wins on three points:

1. The coordinator's storage port and test setup work for it unchanged, so #19 adds no second, asynchronous database API.
2. Its schema upgrades with the code that needs it. D1 migrations are a separate deploy step that can get out of step.
3. Checks and writes can share one synchronous transaction, as they already do in the coordinator.

D1's main advantage is that an operator can restore it without code we write. The rules under "Restore" below make up for that.

### What it holds

| Table | Columns | Notes |
| --- | --- | --- |
| `meta` | `schema_version`, `min_reader_version`, `max_session_epoch` | One row. See "Migrations" and "Session epoch". |
| `users` | `user_id`, `github_id` (unique), `login`, `state`, `created_at`, `updated_at` | See "User IDs" and "User lifecycle". `login` has no unique index. |
| `sessions` | `session_hash`, `session_id`, `user_id`, `epoch`, `created_at`, `expires_at`, `revoked_at`, `revoked_reason` | The cookie's value is stored only as a hash. `session_id` is a separate random, non-secret ID, used to tag sockets (#13). Logging out sets `revoked_at`; it does not delete the row. |
| `session_projects` | `session_id`, `project_id`, `created_at` | Every project a session has opened a socket on. Authoritative, unlike the index. See "Closing sockets". |
| `socket_closes` | `session_id`, `project_id`, `attempts`, `next_attempt_at` | An outbox of socket closures still to deliver. |
| `consumed_oauth_states` | `state_hash`, `expires_at` | States already used. Live states are not stored here. See "OAuth state". |
| `projects` | `project_id`, `state`, `created_by`, `request_id`, `content_hash`, `superseded_by`, `updated_at` | See "Project states" and "A deleted project ID can never come back". Rows are never removed. |
| `project_index` | `user_id`, `project_id`, `membership_version` | The listing hint. No role, and no project name. |
| `account_deletions` | `user_id`, `next_project_id`, `started_at` | Progress of an account deletion. See "User lifecycle". |

It never holds membership, roles, invitations, pairings, adapter credentials or GitHub tokens. GitHub tokens are not stored anywhere, and the rest belongs to the project coordinator.

An alarm sweeps expired rows from `consumed_oauth_states`, `session_projects` for expired or revoked sessions, and `sessions` once revoked or expired longer than the audit retention set in #69 and #73. The same alarm delivers `socket_closes` and advances `account_deletions`. It is set for the earliest pending time whenever such a row is written. The Directory sets no `setTimeout` or `setInterval`, so that it can hibernate between requests (see "Plan terms").

### User IDs

`user_id` is derived from GitHub's numeric account ID, never generated at random: `usr_gh` followed by the ID in decimal, left-padded with zeros to 12 digits. Padding to a fixed minimum width keeps the mapping one-to-one, and the result meets the protocol's ID rule of 10 to 64 letters and digits after the prefix.

- GitHub's numeric IDs are never reused. Logins can be renamed and then claimed by someone else, so `login` is display data only. It is refreshed at each sign-in, and the web client tells duplicate logins apart, for example by showing the user ID.
- A person who signs in again after a Directory restore gets the same `user_id`, so their memberships in project objects still match. Without this, a restore to before someone's first sign-in would give them a new ID, every project would answer `not_a_member`, and a project whose only admin they were could not be repaired.
- The numeric ID is already public on GitHub, so deriving from it reveals nothing new.

### The project index is a hint

**The project coordinator is the only authority on membership.** `project_index` says which projects to offer a person, and nothing else.

- No code may read it to decide access. Every project request goes to the coordinator, which checks current membership itself.
- It holds no names, so a removed member cannot learn a project's new name from it. The web client gets each name from the coordinator, after a membership check.

**It is kept close to the truth, but may lag:**

- The creator's row is written in the same transaction as the project's ID reservation, so a new project is never missing from its creator's list.
- A membership change writes an index-update row to the project's own outbox, in the same transaction as the change (rule H01). The project's alarm delivers it to the Directory with bounded retry, as #20 builds. The Directory applies it only if its `membership_version` is newer than the row it holds, so late or repeated deliveries do no harm.
- Until a delivery lands, the index can be wrong either way. An extra entry leads to `not_a_member`. A missing one hides a project from the list, but its link still works.

### Project states

```text
creating → active ⇄ disabled → deleted
           active → quarantined → active
           quarantined → superseded
```

- `disabled → active` is an admin's re-enable (#73), allowed until deletion starts, so an accidental disable can be undone. Rule H11 makes reopening an authorized, versioned transition, which this is. `deleted` is final.
- `quarantined` marks a project being restored (#71, #72). It refuses ordinary traffic until reopened.
- `superseded` is for the restore option that gives a project a new ID (rule H09). `superseded_by` names the new ID, so a late request to the old one can be answered with where the project went, after a membership check in the new project.
- #71 decides which restore path is used. These states leave room for either.

### A deleted project ID can never come back (rule H11, stress G08)

Two locks in separate storage cover different paths.

1. **The Directory never reissues an ID. This lock covers creation retries.**
   - Project IDs are random and generated by the server. Creating a project first reserves its ID here, keyed by `(created_by, request_id)`. The reservation stores the hash of the creation request's content, as invariant 5 requires (`../planning/ROOM_AGENT_CONTRACT.md §2`), and writes the creator's index row. Then it calls `init`, then marks the project `active`.
   - A retry with the same request ID and the same content hash gets the same reserved ID back.
   - A retry with the same request ID and a different content hash is refused with `request_id_conflict`, and `init` is not called. A client that timed out and then changed the project's name or remote must use a new request ID.
   - If the reserved project is `disabled`, `deleted`, `quarantined` or `superseded`, the retry is refused and `init` is not called.
   - If `init` answers that the project already exists, for an ID reserved for this request and content hash, #20 treats that as success and marks it `active`. This covers an `init` whose receipt has been pruned. Only this reservation could have created that ID, and only with content of this hash.
2. **The project's own object is never emptied. This lock covers everything else,** including an offline adapter retrying a command (stress G08), which goes straight to the project's commands route and never reaches the Directory.
   - Deletion (#73) purges content but keeps the project's `meta` row and a tombstone, and must not call `deleteAll()`.
   - `init` already refuses an object that holds a project, and #73 must make it refuse a tombstoned one even to the original request. This also covers a slow creation request that passed the first lock before the deletion.

Every other route already refuses an object with no project, and never creates one. Disabling writes the object's tombstone first and the Directory's second, and a failure between the two is safe to retry. Deleting a project also removes its `project_index` and `session_projects` rows, and clears `created_by`, which is personal data.

### Cookies and Origin

Browsers send cookies on cross-site requests, including cross-site WebSocket upgrades, so a valid session cookie alone does not prove the request came from Consort's web app. #19 must enforce these rules:

- **The session cookie** is named with the `__Host-` prefix and set `HttpOnly`, `Secure`, `SameSite=Lax` and path `/`. `SameSite` alone isn't enough, because it treats sibling subdomains as the same site.
- **Origin check.** The Worker refuses any cookie-authenticated request that can change state, including commands, logout and sign out everywhere. It also refuses every cookie-authenticated WebSocket upgrade. A request is refused when its `Origin` header is missing or isn't one of the configured web origins. This check runs before the Directory is called.
- **Exempt:** requests that authenticate with an adapter or collector credential (#21), because those send no cookies. Also the OAuth callback, which is a top-level navigation from GitHub and is protected by its state cookie instead.

If PR #93 adds an `allowedOrigins` check to the router, as Lakshmi asked in its review, #19 uses it rather than adding a second one.

### OAuth state

The start route stores nothing. A cap on stored live states would let anyone block every sign-in by looping `GET /auth/github/start`, so there is no such cap.

- `GET /auth/github/start` puts the state, the PKCE verifier and the creation time in a short-lived cookie: `HttpOnly`, `Secure`, `SameSite=Lax`, path `/auth/github`, signed with a Worker secret and valid for 10 minutes. This cookie also ties the state to the browser that started the flow, so an attacker can't sign a victim in to the attacker's account.
- The callback checks the cookie's signature and age and that its state matches the query, before anything reaches the Directory. Then, in one Directory transaction, it inserts the state's hash into `consumed_oauth_states`. If the hash is already there, the callback is refused. Of two racing callbacks with one state, exactly one inserts.
- Only after that does the Worker exchange the code with GitHub.
- The Worker rate-limits both routes per client before they reach the Directory. A flood can then add at most a bounded number of `consumed_oauth_states` rows, each removed by the sweep after it expires, and blocks nobody else.

### Session epoch

Restoring the Directory brings back sessions that had been logged out. Raising the session epoch signs everyone out, whatever a restore brought back.

- `SESSION_EPOCH` is a positive integer Worker secret. It only ever increases.
- Each session row records the epoch it was created in. A session is valid only if its epoch equals the Directory's `max_session_epoch`, it has not expired, and it has no `revoked_at`.
- Every call from the Worker to the Directory carries the Worker's epoch.
  - If it is higher than `max_session_epoch`, the Directory raises `max_session_epoch` to it in the same transaction, so every older session stops working.
  - If it is lower, the Directory refuses every request. This catches a rollback to a Worker version that captured an older epoch, which would otherwise revive the restored sessions. Sign-in is then visibly down instead of quietly unsafe.
- A gradual deployment must not span an epoch change. Deploy such a change at 100%. Otherwise the old version would be refused on every request during the rollout.
- After a Directory restore, the operator raises the epoch above any value ever used, before the Directory serves traffic. #72's runbook records the highest value used outside both stores.

### Closing sockets

Sockets live in project objects, tagged with the session's `session_id` (#13). Logout happens in the Directory. The index is only a hint, so it cannot say which projects to reach. Two mechanisms close them, and both are required.

1. **An authoritative list, filled before a socket opens.**
   - Before the Worker forwards a WebSocket upgrade to a project, it asks the Directory to authenticate the session for that project. In one transaction, the Directory checks the session and records `(session_id, project_id)` in `session_projects`. If logout committed first, the check fails and no socket opens. If logout commits afterwards, it finds the row.
   - Logging out sets `revoked_at` and, in the same transaction, copies the session's `session_projects` rows into `socket_closes`. The alarm calls `closeSubscriptions({credential: session_id})` on each listed project, retrying with backoff for a bounded number of attempts. When attempts run out, the row is kept and reported to the operator, never dropped silently.
   - **Sign out everywhere** revokes every session of the user in one transaction, and queues closures for all of their `session_projects` rows.
2. **A bound on how long any socket lasts.** Each socket's attachment records its session's `expires_at`. The project closes a socket past that time at its next refresh, on any message from it, and from an alarm set for the earliest expiry among its sockets. A socket whose closure is never delivered therefore lasts no longer than its session would have. #19 picks a session lifetime short enough for that to be an acceptable worst case.

This depends on `closeSubscriptions({credential})` and the `credential` tag that PR #93 (#13) adds. #13's coordinator resolves standing by principal, so a revoked session whose user is still a member keeps its sockets until this record's closures run. #19 must ship them together.

### User lifecycle

`users.state` is `active`, `deleting` or `deleted`.

- **GitHub unlinking does not end Consort sessions.** Revoking Consort's access in GitHub's settings ends nothing here, because no GitHub token is kept. Sign out everywhere is how a user ends their sessions.
- **Account deletion** (implemented with #73) sets `deleting` and, in the same transaction, revokes every session and queues their socket closures. It then walks every row of `projects`, not the index, because `projects` lists every project that exists. For each project that is not `deleted`, the alarm asks the coordinator to remove that user's membership and revoke their adapter credentials and pairings, under #73's retention rules. `account_deletions.next_project_id` records progress, so the walk resumes after a failure.
  - If the user is a project's last admin, that project's step stops and is reported. Rule H03 protects the last admin, so the project needs a new admin or to be disabled first.
  - When the walk finishes, the user's `project_index` rows are deleted, `created_by` is cleared wherever it names them, and the `users` row is deleted. The deletion is written to the deletion log kept outside both stores (#72).
  - If the person signs in again later, they get the same derived `user_id`, with no memberships.

### Migrations

A numbered, append-only list of its own, run at startup by the coordinator's existing `applyMigrations`. The class is added to `wrangler.jsonc` in #19, and its storage port, schema and methods live apart from the project coordinator's.

**Directory migrations must be additive:** new tables, new nullable columns, or columns with defaults. A project refuses a schema newer than its code. For the Directory that would make rolling the Worker back after any migration take sign-in down for every project. Instead, each migration records the lowest code version that can still read and write the result, in `meta.min_reader_version`. An additive migration leaves it unchanged. The Directory refuses to serve only when its code is older than `min_reader_version`. A migration that can't be additive must raise `min_reader_version`, and its pull request must say that rolling back past it disables sign-in until rolled forward.

### Restore (input to #71 and #72)

Both stores restore in place, which would revive logged-out sessions and forget recent tombstones. So:

- **Sessions:** the operator raises the session epoch before a restored Directory serves traffic (see "Session epoch").
- **Sockets after a Directory restore:** the restored `session_projects` may be missing recent rows. The runbook closes every web socket in every project the restored `projects` table lists. Sockets in a project created after the backup point last at most until their session's expiry.
- **Users:** derived user IDs survive a restore unchanged (see "User IDs"). Users deleted after the backup point come back. The runbook replays the deletion log against them.
- **Projects:** a restored Directory may list a deleted project as active. That gives no access, because the project's own tombstone still refuses. The operator re-marks it. Projects created after the backup point are missing from `projects`. Lock 1 forgets them, but lock 2 still holds.
- **A restored project** may predate its own tombstone. It must stay `quarantined` until its Directory state is checked, and must not reopen if that says `disabled`, `deleted` or `superseded`.
- **If both are restored to before a deletion,** neither lock remembers it. #72's runbook must keep a log of project and account deletions outside both.

### Tests this requires

**#19**

- "a forged, expired, missing or mismatched OAuth state cookie is rejected and creates no session"
- "two callbacks racing with one state create one session"
- "looping the start route stores nothing and does not block another person's sign-in"
- "a revoked or expired session returns unauthenticated" on the next request
- "a session from an older epoch returns unauthenticated"
- "a Worker whose epoch is lower than the Directory's highest seen is refused"
- "logging out closes that session's sockets in every project it opened one on, including a project missing from the index"
- "a socket closure that fails is retried, and is reported when attempts run out"
- "sign out everywhere closes every session's sockets"
- "a socket past its session's expiry is closed without any message from it"
- "a user signing in after the Directory is restored gets the same user_id"
- "a renamed login, and a second account that takes the old login, can both sign in"
- "a valid session without membership gets not_a_member from the coordinator, not from the Worker", with an index entry present for that project
- "a project missing from the index is still reachable by a member"
- "the Directory's index read contains no project name or role"
- "a cross-origin command or socket upgrade with a valid session cookie is refused"
- "a command or socket upgrade with no Origin header and a valid session cookie is refused"
- "a Directory whose schema is newer but still readable keeps serving"

**#20**

- "a stale index entry for a removed member grants no access", checked on commands, receipts, command windows, replay, snapshots, sockets and the project list's summary read
- "the project list leaves out a project whose index entry is stale, and shows no name for it"
- "a failed index update does not undo or block the membership change, and is delivered later from the outbox"
- "an index update older than the one applied is ignored"
- "a new project appears in its creator's index even if creation stops after the reservation"
- "retrying a project creation that failed part-way returns the same project ID and creates one project"
- "retrying a creation with the same request ID and a different body is rejected with request_id_conflict and does not call init"
- "init answering exists for this request's reserved ID counts as success"
- "retrying the creation of a disabled, deleted, quarantined or superseded project is refused and does not call init"
- "a command or connection for an unknown project ID creates nothing"

**#73** must add:

- "a delayed init for a deleted project is refused by the object itself"
- "a disabled project can be re-enabled, and a deleted one cannot"
- "account deletion removes the user's membership and credentials in a project missing from their index"
- "account deletion resumes after a failure part-way"

## Alternatives

### How the options compare

| | Directory Durable Object | D1 |
| --- | --- | --- |
| **Transactions** | Synchronous transactions with code between reads and writes | Single statements and `batch()`, each atomic. No transaction across separate calls. [Enough for sessions and OAuth state][d1-api], using `DELETE … RETURNING`. |
| **Consistency** | One instance, so every read is current | Current by default. Read replicas [can be arbitrarily out of date][d1-replicas], so session checks could not use them freely. |
| **Contention** | One instance, with a [soft limit of 1,000 requests a second][do-limits] | [One single-threaded database, backed by one Durable Object][d1-limits]: about 1,000 queries a second at 1 ms each |
| **Latency from the Worker** | One round trip to one location, [fixed when the object is first used][do-location]. A location hint can guide it. | One round trip to the primary's location. Replicas don't help session checks. |
| **Local tests** | Today's setup: `node:sqlite` behind the storage port | Needs a new asynchronous port and a fake, or Cloudflare's local runtime, which this repo doesn't use yet |
| **Migrations** | At startup, with the code that needs them | [A separate command][d1-migrations] in the deploy workflow (#18) |
| **Backup and restore (#71)** | Any point in [the last 30 days][do-pitr], but only from code in the object, which #72 must write. [Not available in local development][do-pitr]. | [7 days on Free, 30 on Paid][d1-tt], with an operator command. Overwrites in place. |
| **Deletion and tombstones (#73)** | Same tables and rules | Same tables and rules |
| **If it is down** | No sign-in or browser access. Adapters keep working. | The same |

### Plan terms

Read from Cloudflare's documentation on 2026-12-08, and the duration and storage rows on 2026-12-09. Which plan the team will use is recorded in #18.

| | Durable Objects ([pricing][do-pricing], [limits][do-limits]) | D1 ([pricing][d1-pricing], [limits][d1-limits]) |
| --- | --- | --- |
| **Free** | 100,000 requests, 13,000 GB-s, 5 million rows read and 100,000 rows written a day. 5 GB in total. | 5 million rows read and 100,000 rows written a day. 5 GB in total. |
| **Paid, included** | 1 million requests and 400,000 GB-s a month. 25 billion rows read and 50 million written. 5 GB-month. | 25 billion rows read and 50 million written a month. 5 GB. |
| **Duration** | [Billed][do-pricing] in wall-clock time at 128 MB while the object runs, or while it is idle but can't [hibernate][do-lifecycle]. Shared with every project's coordinator. | Not billed |
| **Storage per object or database** | [1 GB on Free, 10 GB on Paid][do-limits] | [500 MB on Free, 10 GB on Paid][d1-limits] |
| **Over the Free limit** | Operations of that type fail until 00:00 UTC | Queries fail until 00:00 UTC |

The Directory shares its allowance with every project's coordinator. On Free, a browser request to one project uses two of the 100,000 daily Durable Object requests, where D1 would use one. The Worker's own [100,000 requests a day][workers-limits] is a ceiling for both.

**The project list costs more than one request.** The index holds no names, so listing someone's projects needs each project's name and attention items from its coordinator.

- If the web client fetches each project separately, every fetch checks the session again. With 10 projects that is 1 index read plus 10 × 2, or 21 Durable Object requests per load.
- #20 should provide one route, `GET /v1/me/projects`. It checks the session once, reads the index, and calls a summary read on each listed project. The summary read returns the name and the count of attention items, checks membership first, and answers `not_a_member` for a stale entry, which the route leaves out of the list. With 10 projects that is 11 requests per load.
- At 11 requests a load, the Free plan's 100,000 daily requests allow about 9,000 loads a day of a 10-project list, shared with all other traffic. #69's load tests should measure the real mix.

**Duration** depends on whether the Directory can hibernate. An idle object that meets the conditions for hibernation is [not billed][do-pricing], even before it is evicted. The Directory holds no WebSockets and sets no timers, so between requests it qualifies.

- **Expected:** at 10,000 requests a day of 20 ms each, about 200 seconds of activity, or 25 GB-s. That is about 0.2% of the Free plan's 13,000 GB-s a day.
- **Worst case:** if something keeps it from hibernating, such as a timer or a long outgoing request, and it gets a request every few seconds through an 8-hour day, it is billed for the whole day: 28,800 s × 0.125 GB = 3,600 GB-s, about 28% of the Free allowance. This rules out timers in the Directory, and bounds how long the alarm's outgoing calls may run.

### Why not the others

- **D1.** A sound choice that loses narrowly, for the reasons under "Decision". It is billed by rows, not duration, which is its edge if the Directory can't stay hibernatable.
- **Sessions in a signed cookie, with no store.** A revoked session would keep working until it expired.
- **Workers KV.** Not considered further: it is eventually consistent, and revocation must take effect at once.

## Consequences

**Easier**

- #19 and #20 reuse the coordinator's storage port, migration runner and test setup.
- No new Cloudflare product, binding type or deploy step.

**Harder**

- The Directory is a single point of failure for sign-in and browser use.
- Restoring it and inspecting its data need code we write.
- `applyMigrations` needs the `min_reader_version` rule for the Directory.
- Every web socket upgrade costs one Directory write, to `session_projects`.
- Account deletion walks every project, so it slows as projects grow.
- Epoch changes can't use gradual deployments.

**Invariants.** None is relaxed. The Worker authenticates, and the coordinator alone decides access (AC01, rule H06). Creation retries now follow invariant 5: the same request ID with different content is rejected.

**Revisit if** load tests (#69) show the Directory near its limits, its duration approaches the Free allowance, the team needs routine SQL access to this data, account deletion becomes too slow to walk every project, or the repo adopts Cloudflare's local test runtime. #19 should keep the store behind one interface, so that switching means copying its tables.

## Traces to

AC01; rules H01, H03, H06, H09, H11; stress E03, G08. Coverage in `../planning/TRACEABILITY.md` does not move.

[d1-api]: https://developers.cloudflare.com/d1/worker-api/d1-database/
[d1-limits]: https://developers.cloudflare.com/d1/platform/limits/
[d1-migrations]: https://developers.cloudflare.com/d1/reference/migrations/
[d1-pricing]: https://developers.cloudflare.com/d1/platform/pricing/
[d1-replicas]: https://developers.cloudflare.com/d1/best-practices/read-replication/
[d1-tt]: https://developers.cloudflare.com/d1/reference/time-travel/
[do-lifecycle]: https://developers.cloudflare.com/durable-objects/concepts/durable-object-lifecycle/
[do-limits]: https://developers.cloudflare.com/durable-objects/platform/limits/
[do-location]: https://developers.cloudflare.com/durable-objects/reference/data-location/
[do-pitr]: https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/
[do-pricing]: https://developers.cloudflare.com/durable-objects/platform/pricing/
[workers-limits]: https://developers.cloudflare.com/workers/platform/limits/
