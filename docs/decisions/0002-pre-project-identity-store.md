# 0002: Keep pre-project identity in a Directory Durable Object

- **Status:** Accepted
- **Date:** 2026-12-08, revised 2026-12-09 and 2026-12-14 after review, accepted 2026-12-18, amended 2026-12-20 while building #19 (`project_epoch_closes`, and the projects an epoch raise walks) and 2026-12-21 while building #20 (`project_index.listed`, `projects.next_finish_at`, the project's `index_updates`, and what the summary read returns)
- **Deciders:** GoutamAdityan, Pranav-0710 (approved in review of #94)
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
| `users` | `user_id`, `github_id` (unique), `login`, `state`, `created_at`, `updated_at` | See "User IDs" and "User lifecycle". `login` has no unique index. `state` is `active` or `deleting`. |
| `sessions` | `session_hash`, `session_id`, `user_id`, `epoch`, `created_at`, `expires_at`, `revoked_at`, `revoked_reason` | The cookie's value is stored only as a hash. `session_id` is a separate random, non-secret ID, used to tag sockets (#13): 22 base64url characters, so it matches #13's credential pattern `^[A-Za-z0-9_-]{1,128}$`. `expires_at` is at most 7 days after `created_at` and is never extended. Logging out sets `revoked_at`; it does not delete the row. |
| `session_projects` | `session_id`, `project_id`, `created_at` | Primary key `(session_id, project_id)`, written with an upsert. Every project a session has opened a socket on. Authoritative, unlike the index. At most 200 rows per session: past that, the upgrade is refused with `limit_exceeded`. See "Closing sockets". |
| `socket_closes` | `session_id`, `project_id`, `expires_at`, `attempts`, `next_attempt_at` | Primary key `(session_id, project_id)`. An outbox of socket closures still to deliver, each until its session's `expires_at`. |
| `epoch_closes` | `epoch`, `next_project_id`, `raised_at` | Progress of closing every web socket after an epoch raise. See "Session epoch". |
| `project_epoch_closes` | `project_id`, `epoch`, `expires_at`, `attempts`, `next_attempt_at`, `created_at` | Projects the walk has reached whose closure is not confirmed. See "Session epoch". |
| `consumed_oauth_states` | `state_hash`, `expires_at` | States already used. Live states are not stored here. See "OAuth state". |
| `projects` | `project_id`, `state`, `request_key` (unique), `request_id`, `created_by`, `content_hash`, `creation_payload`, `superseded_by`, `created_at`, `updated_at`, `next_finish_at` | See "Project states" and "A deleted project ID can never come back". Rows are never removed, and `request_key` and `request_id` are never cleared. `creation_payload` is cleared when the row leaves `creating`. `next_finish_at` is when the alarm next tries to finish a `creating` row. |
| `project_index` | `user_id`, `project_id`, `membership_version`, `listed` | The listing hint. No role, and no project name. A removed member's row stays with `listed` 0, so an older update arriving late can't list the project again. |
| `account_deletions` | `user_id`, `next_project_id`, `started_at` | Progress of an account deletion. See "User lifecycle". |

It never holds membership, roles, invitations, pairings, adapter credentials or GitHub tokens. GitHub tokens are not stored anywhere, and the rest belongs to the project coordinator.

An alarm sweeps expired rows from `consumed_oauth_states`, `session_projects` for expired or revoked sessions, and `sessions` once revoked or expired longer than the audit retention set in #69 and #73. The same alarm delivers `socket_closes` and `epoch_closes`, advances `account_deletions`, and finishes `creating` projects (see "Project states"). It is set for the earliest pending time whenever such a row is written.

- **Outgoing calls are batched.** An invocation can have [at most 6 connections waiting for response headers][workers-limits]; a seventh waits for one of them. Each alarm run makes at most 6 calls at a time and at most 60 in all, then sets the alarm again for the rest, so one run never stalls behind a long queue.
- **No timers.** The Directory sets no `setTimeout` or `setInterval`, so that it can hibernate between requests (see "Plan terms").

### User IDs

`user_id` is derived from GitHub's numeric account ID, never generated at random: `usr_` followed by the first 32 hex characters of HMAC-SHA-256, keyed by the Worker secret `USER_ID_KEY`, over `github:` and the ID in decimal. The result meets the protocol's ID rule of 10 to 64 letters and digits after the prefix. The Directory accepts only user IDs matching `^usr_[0-9a-f]{32}$`.

- GitHub's numeric IDs are never reused. Logins can be renamed and then claimed by someone else, so `login` is display data only. It is refreshed at each sign-in, and the web client tells duplicate logins apart, for example by showing the user ID.
- A person who signs in again after a Directory restore gets the same `user_id`, so their memberships in project objects still match. Without this, a restore to before someone's first sign-in would give them a new ID, every project would answer `not_a_member`, and a project whose only admin they were could not be repaired.
- **The key makes the ID one-way.** Project history keeps user IDs as attribution after an account is deleted. A plain derivation from the numeric ID would let anyone map that history back to a GitHub account. With the key, only someone holding it can.
- **The key is permanent.** `USER_ID_KEY` is set once and never rotated, because a new key gives everyone new IDs, which is the lockout this derivation exists to prevent. Its value is kept outside both stores, beside the record of the highest session epoch. #72's `RESTORE.md` must say where both are stored and who can reach them. Losing the key is as serious as losing the Directory.

### The project index is a hint

**The project coordinator is the only authority on membership.** `project_index` says which projects to offer a person, and nothing else.

- No code may read it to decide access. Every project request goes to the coordinator, which checks current membership itself.
- It holds no names, so a removed member cannot learn a project's new name from it. The web client gets each name from the coordinator, after a membership check.

**It is kept close to the truth, but may lag:**

- The creator's row is written in the same transaction as the project's ID reservation, so a new project is never missing from its creator's list.
- A membership change writes an index-update row to the project's own outbox, in the same transaction as the change (rule H01). The project's alarm delivers it to the Directory with bounded retry, as #20 builds. The Directory applies it only if its `membership_version` is newer than the row it holds, so late or repeated deliveries do no harm. The project keeps only the newest update per person, in its `index_updates` table, with the member version and whether the project is listed for them.
- Until a delivery lands, the index can be wrong either way. An extra entry leads to `not_a_member`. A missing one hides a project from the list, but its link still works.

### Project states

```text
creating → active ⇄ disabled → deleted
creating → disabled
           active → quarantined → active
         disabled → quarantined → disabled
                    quarantined → superseded
```

- `disabled → active` is an admin's re-enable (#73), allowed until deletion starts, so an accidental disable can be undone. Rule H11 makes reopening an authorized, versioned transition, which this is. `deleted` is final.
- **A `creating` row always leaves.** Creation's Worker can die before it marks the project `active`, and the client may never retry. The alarm finishes any row still `creating` an hour after `created_at`. It calls `init` itself, as a retry of the same reservation would, with the row's `project_id`, `created_by` and `request_id`, and with `creation_payload` if #20's `init` takes the project's name or remote. It applies the answer as the next section describes. `created_by` is still there, because account deletion waits for a `creating` row to finish (see "User lifecycle"). A project that is disabled while still `creating`, because its creator used it before it was marked `active`, moves straight to `disabled`.
- `quarantined` marks a project being restored (#71, #72). It refuses ordinary traffic until reopened, to the state it was restored from. A disabled project can be restored too, and goes back to `disabled`.
- `superseded` is for the restore option that gives a project a new ID (rule H09). `superseded_by` names the new ID, so a late request to the old one can be answered with where the project went, after a membership check in the new project.
- #71 decides which restore path is used. These states leave room for either.

### A deleted project ID can never come back (rule H11, stress G08)

Two locks in separate storage cover different paths.

1. **The Directory never reissues an ID. This lock covers creation retries.**
   - Project IDs are random and generated by the server. Creating a project first reserves its ID here. The reservation is found by `request_key`, the SHA-256 of the canonical JSON of `[user_id, request_id]`, which has a unique index and is never cleared. It is not found by `created_by`, which deletion clears. Without that, a late retry after deletion would find no reservation and create a new project.
   - The reservation stores `content_hash`, which is `canonicalPayloadHash` from `packages/protocol` over the creation request's payload, as invariant 5 requires (`../planning/ROOM_AGENT_CONTRACT.md §2`). It also keeps `request_id`, which isn't personal data, and the payload itself as `creation_payload` until the row leaves `creating`, so the alarm can finish an abandoned creation. It writes the creator's index row. Then it calls `init`, then marks the project `active`.
   - A retry with the same request ID and the same content hash gets the same reserved ID back.
   - A retry with the same request ID and a different content hash is refused with `request_id_conflict`, and `init` is not called. A client that timed out and then changed the project's name or remote must use a new request ID.
   - If the reserved project is `disabled`, `deleted`, `quarantined` or `superseded`, the retry is refused and `init` is not called. That holds after its creator's account is deleted too, because `request_key` remains.
   - **What `init` answers.** Today `init` answers only `exists` or `unavailable`. #20 extends it:
     - `exists` echoes the `created_by` and creating `request_id` the object holds. The Directory hashes `[created_by, request_id]` from the echo and treats `exists` as success only if that equals the row's `request_key`. The check works even after the row's own `created_by` is cleared. This covers an `init` whose receipt has been pruned.
     - `deleted` is a separate answer for a tombstoned object (#73). The Directory then refuses the retry, and sets the row to `deleted` if it isn't already.
   - **Marking `active` is a compare-and-set** from `creating` only: `UPDATE … SET state = 'active' WHERE project_id = ? AND state = 'creating'`. If a deletion or disable has moved the row on in the meantime, nothing changes, and the retry gets the row's current state. A disable or deletion moves a `creating` row too, so it never waits for "mark active".
2. **The project's own object is never emptied. This lock covers everything else,** including an offline adapter retrying a command (stress G08), which goes straight to the project's commands route and never reaches the Directory.
   - Deletion (#73) purges content but keeps the project's `meta` row and a tombstone, and must not call `deleteAll()`.
   - `init` already refuses an object that holds a project, and #73 must make it refuse a tombstoned one even to the original request. This also covers a slow creation request that passed the first lock before the deletion.

Every other route already refuses an object with no project, and never creates one. Disabling writes the object's tombstone first and the Directory's second, and a failure between the two is safe to retry. Deleting a project also removes its `project_index`, `session_projects` and `socket_closes` rows, and clears `created_by`, which is personal data. `request_key` stays: it is a hash, and it is what refuses a late retry.

### Cookies and Origin

Browsers send cookies on cross-site requests, including cross-site WebSocket upgrades, so a valid session cookie alone does not prove the request came from Consort's web app. #19 must enforce these rules:

- **The session cookie** is named with the `__Host-` prefix and set `HttpOnly`, `Secure`, `SameSite=Lax` and path `/`. `SameSite` alone isn't enough, because it treats sibling subdomains as the same site.
- **Origin check.** The Worker refuses any cookie-authenticated request that can change state, including commands, logout and sign out everywhere. It also refuses every cookie-authenticated WebSocket upgrade. A request is refused when its `Origin` header is missing or isn't one of the configured web origins. This check runs before the Directory is called.
- **Exempt:** requests that authenticate with an adapter or collector credential (#21), because those send no cookies. Also the OAuth callback, which is a top-level navigation from GitHub and is protected by its state cookie instead.

#13 (PR #93) already added `allowedOrigins` to the router. It refuses any request whose `Origin` isn't listed, and any web socket upgrade with no `Origin`, before authenticating. #19 configures it with the web app's origin, and adds the one check the router can't make: a cookie-authenticated command, logout or sign out everywhere with no `Origin` is refused, because only the authenticator knows a cookie was used.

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
- Every call from the Worker to the Directory carries the Worker's epoch. Calls from project coordinators to the Directory, such as index updates, do not: they carry no session, and the Directory checks no epoch on them.
  - If it is higher than `max_session_epoch`, the Directory raises `max_session_epoch` to it in the same transaction, so every older session stops working. In that transaction it also writes an `epoch_closes` row. The alarm then walks every project in `session_projects` or `projects` and calls `closeSubscriptions({kind: 'web', below_epoch: epoch})` on each, batched as above, so sockets opened under the old epoch close too instead of lasting until expiry. `session_projects` lists every project a live session opened a socket on, and `projects` covers records lost in a Directory restore. `next_project_id` records progress. The walk adds each project to `project_epoch_closes` as it passes, and a confirmed closure removes it, so one project that fails is retried without holding up the others. Retries, reporting after an hour and dropping work as for `socket_closes`, with 7 days after the raise as the limit.
  - **The project remembers the raise,** as it remembers a revoked session (see "Closing sockets"). Otherwise an upgrade authenticated just before the raise could open after the closure reached that project. `closeSubscriptions` records `min_web_epoch` in the project's own storage, never lowering it. The Worker passes the epoch of the session the Directory accepted with each web upgrade, and `openSocket` refuses an upgrade below `min_web_epoch` as `unauthenticated`. Epochs are compared, not times, so no clocks need to agree.
  - If it is lower, the Directory refuses every request. This catches a rollback to a Worker version that captured an older epoch, which would otherwise revive the restored sessions. Sign-in is then visibly down instead of quietly unsafe.
- A gradual deployment must not span an epoch change. Deploy such a change at 100%. Otherwise the old version would be refused on every request during the rollout.
- After a Directory restore, the operator deploys the Worker with an epoch above any value ever used **before** the restored Directory serves traffic, so its first request raises the epoch and closes every web socket. #72's runbook records the highest value used outside both stores.

### Closing sockets

Sockets live in project objects, tagged with the session's `session_id` (#13). Logout happens in the Directory. The index is only a hint, so it cannot say which projects to reach. Two mechanisms close them, and both are required.

1. **An authoritative list, filled before a socket opens.**
   - Before the Worker forwards a WebSocket upgrade to a project, it asks the Directory to authenticate the session for that project. In one transaction, the Directory checks the session and records `(session_id, project_id)` in `session_projects`. If logout committed first, the check fails and no socket opens. If logout commits afterwards, it finds the row.
   - Logging out sets `revoked_at` and, in the same transaction, moves the session's `session_projects` rows into `socket_closes`, with the session's `expires_at`. The alarm calls `closeSubscriptions({credential: session_id, until: expires_at})` on each listed project, retrying with backoff until `expires_at`. Past that, the project has closed the socket itself (mechanism 2), so the row is dropped. A row still failing an hour after logout is reported to the operator: logged at error level with the project ID and attempt count, never the session ID, as one of the signals #69's `PILOT_OPERATIONS.md` says operators watch.
   - **Sign out everywhere** revokes every session of the user in one transaction, and queues closures for all of their `session_projects` rows.
2. **A bound on how long any socket lasts.** Each socket's attachment records its session's `expires_at`. The project closes a socket past that time at its next refresh, on any message from it, and from an alarm set for the earliest expiry among its sockets. A socket whose closure is never delivered therefore lasts no longer than its session would have. A session lasts at most 7 days from sign-in and is never extended, so that is the worst case.
3. **A project remembers a revoked session until it expires.** Without this, the closure can arrive between the Directory's check and the socket opening: the Worker has authenticated the upgrade, logout commits and its closure runs while no socket exists yet, and then the socket opens.
   - `closeSubscriptions({credential, until})` closes the matching sockets and also records `(credential, until)` in a `revoked_credentials` table in the project's own storage, in the same call.
   - `openSocket` refuses an upgrade whose credential is listed, as `unauthenticated`.
   - The project's alarm removes a row once `until` has passed, because the session can no longer authenticate by then.
   - The row is per credential, not per user, so the user's other sessions are unaffected.

This depends on `closeSubscriptions({credential})` and the `credential` tag that #13 added (PR #93). #19 adds `until` and `revoked_credentials` to the coordinator. #13's coordinator resolves standing by principal, so a revoked session whose user is still a member keeps its sockets until this record's closures run. #19 must ship them together.

### User lifecycle

`users.state` is `active` or `deleting`. A deleted user has no row.

- **GitHub unlinking does not end Consort sessions.** Revoking Consort's access in GitHub's settings ends nothing here, because no GitHub token is kept. Sign out everywhere is how a user ends their sessions.
- **Account deletion** (implemented with #73) sets `deleting` and, in the same transaction, revokes every session and queues their socket closures.
  - **While `deleting`, sign-in is refused.** The OAuth callback answers that the account is being deleted, and creates no session. Without this, a sign-in during the walk could open sockets the walk has already passed.
  - **It walks every row of `projects`,** not the index, because `projects` lists every project that exists. `account_deletions.next_project_id` records progress, so the walk resumes after a failure. For each project, by state:
    - `active` or `disabled`: the alarm asks the coordinator to remove that user's membership and revoke their adapter credentials and pairings, under #73's retention rules. A disabled project still holds memberships, so it is not skipped.
    - `creating`: the step waits until the alarm has finished creation (see "Project states"), then is handled as its new state.
    - `quarantined`: the step waits until the project reopens, then is handled as its new state.
    - `superseded`: the step is applied to the project named by `superseded_by`, which holds the memberships now.
    - `deleted`: skipped.
  - **The last admin.** If the user is a project's last admin, removing them is refused under rule H03, so that project's step waits and is reported to the project's other members and to the operator, the operator in the same way as a failing closure. Each such project needs another admin, or to be disabled and deleted. Signing back in to fix it isn't possible while `deleting`, so the operator's way out is #73's admin recovery.
  - **It finishes only when every project's step has succeeded or been skipped.** Until then the user stays `deleting`. When it finishes, the user's `project_index` rows are deleted, `created_by` is cleared wherever it names them, and the `users` row is deleted. The deletion is written to the deletion log kept outside both stores (#72).
  - If the person signs in again later, they get the same derived `user_id`, with no memberships.

### Migrations

A numbered, append-only list of its own, run at startup by the coordinator's existing `applyMigrations`. The class is added to `wrangler.jsonc` in #19, and its storage port, schema and methods live apart from the project coordinator's.

**Directory migrations must be additive:** new tables, new nullable columns, or columns with defaults. A project refuses a schema newer than its code. For the Directory that would make rolling the Worker back after any migration take sign-in down for every project. Instead, each migration records the lowest code version that can still read and write the result, in `meta.min_reader_version`. An additive migration leaves it unchanged. The Directory refuses to serve only when its code is older than `min_reader_version`. A migration that can't be additive must raise `min_reader_version`, and its pull request must say that rolling back past it disables sign-in until rolled forward.

### Restore (input to #71 and #72)

Both stores restore in place, which would revive logged-out sessions and forget recent tombstones. So:

- **Sessions:** the operator raises the session epoch before a restored Directory serves traffic (see "Session epoch").
- **Sockets after a Directory restore:** the restored `session_projects` may be missing recent rows. The runbook closes every web socket in every project the restored `projects` table lists. Sockets in a project created after the backup point last at most until their session's expiry, 7 days at most.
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
- "a socket upgrade authenticated before logout and opened after its closure ran is refused"
- "a socket closure that fails is retried until the session's expiry, then dropped, and is reported if still failing after an hour"
- "logging out of a session with more projects than one alarm run allows closes them all over several runs"
- "raising the session epoch closes every web socket in every project"
- "a web upgrade authenticated before an epoch raise and opened after its closure ran is refused"
- "a session older than 7 days returns unauthenticated, however recently it was used"
- "a user ID not matching the derived form is refused by the Directory"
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
- "init answering exists with this reservation's creator and request ID counts as success, and with any other is refused"
- "retrying a creation after the project and its creator's account were deleted is refused and creates no project"
- "a creation that stops before marking active and whose project is then deleted stays deleted when retried"
- "marking a project active after it was disabled or deleted changes nothing"
- "a project left creating is finished by the alarm without a retry, using the row's own request ID and payload"
- "init answering exists after the row's created_by was cleared is still checked against request_key"
- "retrying the creation of a disabled, deleted, quarantined or superseded project is refused and does not call init"
- "a command or connection for an unknown project ID creates nothing"

**#73** must add:

- "a delayed init for a deleted project is refused by the object itself"
- "a disabled project can be re-enabled, and a deleted one cannot"
- "account deletion removes the user's membership and credentials in a project missing from their index"
- "account deletion resumes after a failure part-way"
- "account deletion reaches disabled, creating, quarantined and superseded projects"
- "sign-in is refused while an account is being deleted"
- "account deletion waits on a project where the user is the last admin, and finishes once it has another admin"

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
- #20 should provide one route, `GET /v1/me/projects`. It checks the session once, reads the index, and calls a summary read on each listed project. The summary read returns the name, the repository remote and the caller's role, checks membership first, and answers `not_a_member` for a stale entry, which the route leaves out of the list. With 10 projects that is 11 requests per load.
- #20 built the summary read without the count of attention items, because nothing creates attention items yet. The issue that adds them adds the count.
- At 11 requests a load, the Free plan's 100,000 daily requests allow about 9,000 loads a day of a 10-project list, shared with all other traffic. #69's load tests should measure the real mix.

**Duration** depends on whether the Directory can hibernate. An idle object that meets the conditions for hibernation is [not billed][do-pricing] for duration, even before it is hibernated. The Directory holds no WebSockets and sets no timers, so between requests it qualifies.

- **Expected:** at 10,000 requests a day of 20 ms each, about 200 seconds of activity, or 25 GB-s. That is about 0.2% of the Free plan's 13,000 GB-s a day.
- **Alarms are requests too.** Each alarm run is [billed as a request][do-pricing], and each `setAlarm()` as one row written. Batching closures 60 to a run keeps that small next to sign-in traffic.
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
- Epoch changes can't use gradual deployments, and each one makes the alarm call every project.
- `USER_ID_KEY` can never be rotated, and losing it is as bad as losing the Directory.
- Every project keeps a small `revoked_credentials` table and a `min_web_epoch`, and every logout writes to each project the session used.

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
