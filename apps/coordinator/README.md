# @consort/coordinator

**Area:** Coordinator and protocol (`coordinator`). Reviewers are listed in [CODEOWNERS](../../.github/CODEOWNERS).

Cloudflare Worker ingress plus one SQLite-backed Durable Object per project: authorization, transactional mutations, command receipts, the event log and the run outbox. One more Durable Object, the Directory, holds GitHub users, web sessions and each person's project list (ADR 0002).

**May import:** `@consort/protocol`. ESLint enforces this (`eslint.config.mjs`).

## Layout

| Path              | What it holds                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`    | Worker entry. Exports `ProjectCoordinator` and `Directory`. Browsers authenticate with the session cookie, devices with a credential from pairing (#21). If a sign-in secret is missing or malformed, nobody is authenticated.                                                                                                                                                                                                                                                                                                                                     |
| `src/auth/`       | Sign-in (#19): `routes.ts` serves the OAuth, logout and `/v1/me` routes; `authenticator.ts` turns the session cookie into a principal for project routes; `cookies.ts`, `crypto.ts` and `github.ts` are the cookie, hashing and GitHub pieces; `session.ts` reads the Worker's secrets. `credentials.ts` authenticates a paired device's bearer credential (#21) and reads which run an adapter acts as (#24).                                                                                                                                                                                                     |
| `src/directory/`  | The Directory: `directory.ts` is the thin Durable Object, `core.ts` its logic, `schema.ts` its own additive migrations, `closer.ts` its alarm, which ends revoked sessions in the projects they used, and `creation.ts`, which applies what a project's `init` answered and finishes abandoned creations from the same alarm.                                                                                                                                                                                                                                         |
| `src/membership/` | `store.ts`: members, invitation tokens, the policy version, the production authority and the index-update queue (#20).                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `src/commands/`   | Command handlers by area. `membership.ts` handles `invitation.create`, `invitation.revoke`, `member.set_role` and `member.remove`. `rooms.ts` handles `feature.create`, `package.create` and `agreement.revise` (#23). `pairing.ts` handles `pairing.confirm` and `pairing.deny` (#21). `connections.ts`, `runs.ts` and `checkouts.ts` handle `connection.open`, `run.register`, `run.detach` and `run.update_checkout` (#24). `credentials.ts` handles `credential.revoke` and `credential.revoke_self` (#22).                                                                                                                                                                                                                                                                               |
| `src/pairing/`    | Device-code pairing (#21): `config.ts` holds the provisional code lifetime, poll interval and pending bounds; `client.ts` turns an address into the client it counts as; `store.ts` draws codes and credentials, looks credentials up by hash and resolves an evidence collector's standing.                                                                                                                                                                                                                                                                                                                                      |
| `src/runs/` | `store.ts`: the identity chain from a credential to its connection, run and checkout, an adapter's and a run's standing, ending a run, and when a connection was last heard from (#24). |
| `src/read/`       | Read models built from stored records at read time (#23): `room.ts` is a feature room with its packages and their current agreements, `overview.ts` every room in the project, `connections.ts` every paired credential with its adapter and active runs (#24).                                                                                                                                                                                                                                                                                                                                                                                        |
| `src/worker/`     | `router.ts` routes and authenticates; `routes/commands.ts` handles `POST .../commands` (bounded body read, `validateAtIngress`, RPC), `POST .../command-windows` and `GET .../commands/:requestId`; `routes/events.ts`, `routes/snapshot.ts` and `routes/ws.ts` serve catching up (#13); `routes/projects.ts` and `routes/invitations.ts` serve creation, the project list and invitation links (#20); `routes/rooms.ts` serves `GET .../rooms/:featureId` and `GET .../overview` (#23); `routes/pairings.ts` serves starting, reviewing and polling a pairing (#21); `routes/connections.ts` serves `GET .../connections` (#24). |
| `src/do/`         | `project-coordinator.ts` is the thin Durable Object; `core.ts` is its logic (startup migrations, `init`, `applyCommand`, invitations, outbox delivery). The object's `alarm()` runs outbox retries, session expiry and index-update delivery, which share it through `alarms.ts`.                                                                                                                                                                                                                                                                                     |
| `src/db/`         | `sql.ts` is the storage port (the subset of the Durable Object SQL API used); `migrations.ts` holds the ordered migrations.                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `src/outbox/`     | `store.ts` queues inbox items for runs and keeps their delivery state; `outbox.ts` delivers them after commit, on the alarm and when a run connects; `ports.ts` is the transport and alarm boundary; `config.ts` holds the provisional retry timing.                                                                                                                                                                                                                                                                                                                  |
| `src/replay/`     | `cursor.ts` signs and checks cursors; `replay.ts` reads replay batches and takes snapshots.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `src/ws/`         | `subscriptions.ts` runs live subscriptions and is the outbox's transport; `sockets.ts` is the WebSocket boundary: attachments, tags and close filters; `sessions.ts` remembers which web sessions ended.                                                                                                                                                                                                                                                                                                                                                              |
| `src/mutations/`  | `apply.ts` is the single mutation path; `windows.ts` issues and checks command windows; `receipts.ts` keeps and reads retained outcomes; `registry.ts` defines what a handler declares; `production.ts` is the deployed registry: membership, paired credentials and runs as the authority, and every handler written so far.                                                                                                                                                                                                                                               |
| `wrangler.jsonc`  | Worker, both Durable Object bindings, the sign-in and pairing rate limiters, and the names of the secrets sign-in needs. No routes are configured.                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## The mutation path

Every command runs through `runMutation` inside one `transactionSync`, in this order:

1. This object holds the project the command names.
2. Current membership or credential status, loaded inside the transaction. For an agent, the identity block must name the credential's connection, its current generation, the run the authority port verified, and that run's context generation and checkout; then the recovery epoch.
3. The catalogue: principal kind, minimum role, a registered handler.
4. Credential scope for agents, adapters and collectors (a package outside it gets `scope_violation`, an empty list is refused, and project-wide commands say `'project'`); the command window; then the request ID. An identical retry returns its retained outcome here and writes nothing; the same ID with different content gets `request_id_conflict`; a new request needs room for its receipt or gets `limit_exceeded`.
5. Every reference resolves inside this project as the right kind of record, then the ownership rule.
6. Every expected version, including authority versions. A key the coordinator cannot check is refused, never skipped.
7. The handler. Each event, and any inbox item it queues for a run, is written as it is emitted, then the receipt.

References are found by field name: `*_id` and `reply_to` hold one ID, `*_ids` a list, and the keys of a `*_versions` map are IDs. A test checks every command payload schema follows this. Free text is never read as a reference.

A refusal or throw at any step rolls everything back. A refusal comes back as its error code; a bug comes back as `internal_error` ("nothing was changed"), because the rollback makes the outcome known. `outcome_unknown` is used only when the call to the object itself fails. The response and any broadcast happen only after commit.

Handlers are synchronous. The SQL handle a handler receives stops working when the transaction ends, and a test rejects network, timer and promise APIs in `src/mutations/` and `src/commands/`.

A fresh object has no tables and writes nothing until `init` creates the project; retrying `init` with the same request returns the original result. If a migration fails, the migration list is out of order or renamed, or storage was written by a newer build, every request gets `project_unavailable` until the object restarts.

## Retries (#11)

A command window is issued by `POST /v1/projects/:id/command-windows` and is bound to the principal, its current scope (and an agent's verified run) and the recovery epoch. A command naming a window that is unknown, expired, another principal's or issued under a different scope gets `command_window_invalid`; one from an earlier epoch gets `recovery_epoch_mismatch`. Neither writes anything.

Every command that passes membership, role, scope and window checks leaves a receipt: committed, or rejected with its error. A receipt is bound to the principal, the window it was made under and that window's scope (and agent run):

- The same request ID and content under the same window returns the retained outcome and writes nothing. Any rejection is final for that request ID.
- The same ID with different content, or under a different window, gets `request_id_conflict`. A client never resends a request under a new window; it reads the receipt instead, so a request can never run twice.
- `GET /v1/projects/:id/commands/:requestId` returns the caller's own receipt as committed, rejected or unknown. Another principal's receipt, or one made under a scope or run the caller no longer holds, reads as unknown.
- Reconcile through the receipt, never by finding a request ID in the event stream: request IDs are visible to every member.

Receipts are kept until their window expires plus a grace period, and expired receipts and windows are pruned in a transaction of their own before each command. At the per-principal or per-project receipt limit, new commands get `limit_exceeded` (HTTP 429 with `Retry-After`); a live receipt is never evicted, and an identical retry is still answered. The durations and limits in `windows.ts` are provisional until #69.

## Delivery to runs (#12)

Web clients follow the event log by cursor (#13). Agent runs get inbox items through the outbox, because their receipt must be durable:

- An item is queued with `enqueueInboxItem` inside the transaction of the change that caused it. It gets a fixed position in its run's inbox and a `delivery` record. Its scope names the package it concerns: a package-scoped run receives only items for its packages, and `'project'` reaches only project-scoped runs.
- When a run's outbox is full, the item is not queued and the run is marked for a resync. The causing command still commits, so one abandoned run never blocks anyone else. Nothing more is queued for that run until it has taken a snapshot of current state. The subscription then calls `resyncCompleted(run, boundarySeq, carried)` with the snapshot's event boundary. A snapshot older than an item that was not queued is refused. Otherwise the run's unsettled items from events up to the boundary are settled, which frees its outbox, and queuing resumes. Items the snapshot carried are settled as acknowledged, because the run holds them. The rest, such as items outside its scope, are cancelled as superseded.
- After each commit, on each alarm and when a run connects, every due item for a connected run is recorded as sent with its next retry time, then handed to the transport. A send is never an acknowledgement: a row stays `sent` until the run's cursor acknowledgement (`acknowledgeDelivery`) reaches its position. An acknowledgement beyond the last position actually sent is refused.
- Each frame's `prev_seq` names the previous position in the run's stream, skipping positions cancelled before they were ever sent, so a client following the protocol's gap rules never waits for a position that will not be served.
- Retries back off exponentially with jitter, up to a cap. After the attempt limit a row becomes `stalled` with a `delivery.stalled` event, and it is never deleted. A stalled row is not retried on the same connection; a new connection sends it again with fresh attempts, and if it stalls again no second event is written. A cursor acknowledgement is cumulative, so one that passes a stalled row settles it too.
- Rows for a run with no live connection are not touched, so an offline adapter consumes no attempts and never wakes the object. If a connection closes part-way through a batch, the rows that never left get their attempts back. If one item fails to send while the connection stays up, that item's attempt counts, so it stalls visibly rather than blocking the run silently. The items after it are still sent, but a client following the gap rules cannot apply them until a gap fetch resolves the failed one. The alarm is set only from connected runs' retry times, never sooner than a minimum delay, is written only when its time changes, and is re-armed from storage at startup. A run whose delivery pass fails is retried after the longest retry delay.
- Before sending, the run's current standing is resolved. A refused credential cancels the run's rows, a row outside the credential's scope is cancelled, a row from an earlier recovery epoch is cancelled rather than replayed, and a stored item that no longer reads as an inbox item is cancelled with a `delivery.cancelled` event.
- A resend carries the same item ID and position, so the adapter deduplicates it (#14).

`deliveryStatus` gives the unsettled count, the stalled count, the oldest unsettled age and any pending resync, for the run's status (#25). The timing and limits in `outbox/config.ts` are provisional until #69.

## Catching up (#13)

| Route                                  | Returns                                                                                               |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `GET /v1/projects/:id/snapshot`        | The caller's current view, the event it was taken at (`boundary_seq`), the cursor that follows it and the current `membership_policy_version`. |
| `GET /v1/projects/:id/events?cursor=…` | The next `batch` after a cursor, or `snapshot_required` with the reason. Use it to fill a gap.        |
| `GET /v1/projects/:id/ws/web`          | A person's WebSocket: the project's events.                                                           |
| `GET /v1/projects/:id/ws/adapter`      | An agent run's WebSocket: that run's inbox, never events.                                             |

The bodies are defined in `packages/protocol` (`SnapshotSchema`, `ReplayResponseSchema`, `CommandResponseSchema`, `ErrorResponseSchema`), and the coordinator's types come from them.

How a client follows a project:

1. Open the socket and send `hello` with the last cursor it stored, or null.
2. On `snapshot_required`, fetch the snapshot, then send `hello` again with its cursor, on the same socket or a new one. Nothing is sent in between. A socket that has not said `hello` within `helloTimeoutMs` is closed.
3. Store each frame, then send `cursor_ack` with its cursor. **Web clients must do this too:** a web socket is sent at most `maxUnacked` events beyond the last one acknowledged, so one that never acknowledges stops receiving. The rule is written next to `CursorAckFrameSchema`.

What the coordinator guarantees:

- **A cursor is never access.** Every read resolves the caller's current standing first, then checks the cursor against it. Cursors are signed with a random key that stays in the project's object, and name the project, principal, view, membership-policy version, recovery epoch and retention floor.
- **One path for live and replayed events.** A web socket is a position in the event log. After each commit, `hello` and `cursor_ack`, the log is read from that position in batches, and each batch resolves the principal's standing in the same transaction. A broadcast lost in a crash is read from the log later.
- **Losing access closes the socket** with a `closing` frame and a close code (`CLOSE_CODES`). `closeSubscriptions(filter, reason)` does it at once, for a removed member (#20); otherwise it happens after the next commit, which for a revoked credential is the revocation itself (#22). A changed membership policy or credential scope sends `snapshot_required` instead.
- **A run has one socket.** A new one closes the run's others as `fenced`. Opening the adapter's connection again raises its generation (#24), which closes every socket holding an older one.
- **Sockets hibernate.** Everything about a socket lives in its attachment and tags, so the object can leave memory while it stays open.
- **Open sockets are bounded (rule H10).** Each commit costs work per open socket, so a person may hold at most `maxSocketsPerUser` web sockets in a project, and one session at most `maxSocketsPerCredential`. A further upgrade gets 429 `limit_exceeded`, naming the limit. After a commit, standing is resolved once per principal, and only a live socket with something new to send reads the log.
- **An event that no longer parses is never skipped silently.** A reader that reaches it, over HTTP or a socket, gets the events before it, and then `snapshot_required` (`gap_unavailable`). The snapshot's cursor lies past it. The event is reported each time, as an error for the operator.

A run's snapshot holds its own run, the packages its credential names and, if its outbox filled, the unsettled items its cursor moves past. Presenting that snapshot's cursor settles those items as acknowledged, because the run now holds them. Issues that own a record type add its contents to `takeSnapshot`. `compactEvents` raises the retention floor; nothing calls it until the retention policy (#73).

No socket opens without an `authenticate` and a `credentialOf` that names the session or credential behind a request. Browsers send cookies on cross-site requests, WebSocket upgrades included, so the router refuses any request whose `Origin` is not in `allowedOrigins`, and any web socket upgrade without one, before authenticating. Adapters send no `Origin`, so the router can't refuse a cookie request that lacks one: the session authenticator does (see "Sign-in").

Standing is resolved per principal, not per session. So ending a session must also close its sockets, which the Directory does (see "Sign-in"). A run's standing includes its credential, so revoking one closes its sockets after the commit (see "Revoking a credential").

## Sign-in (#19)

The decision behind this is [ADR 0002](../../docs/decisions/0002-pre-project-identity-store.md).

| Route                            | What it does                                                                                                                                                                 |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /auth/github/start`         | Sets a signed state cookie (state, PKCE verifier, time; 10 minutes, path `/auth/github`) and redirects to GitHub. Stores nothing.                                            |
| `GET /auth/github/callback`      | Checks the cookie's signature, age and state, has the Directory mark the state used, exchanges the code, derives the user ID, starts a session and redirects to the web app. |
| `POST /auth/logout`              | Revokes this session and clears the cookie. Succeeds without a session too.                                                                                                  |
| `POST /auth/sign-out-everywhere` | Revokes every session of this user.                                                                                                                                          |
| `GET /v1/me`                     | The user and their project index: project IDs only, a hint for listing, never consulted for access.                                                                          |

- **Users** are keyed by GitHub's numeric ID. `user_id` is `usr_` and 32 hex characters of HMAC-SHA-256 over it, keyed by `USER_ID_KEY`, so it survives a Directory restore. The login is display data.
- **Sessions** last 7 days from sign-in and are never extended. The cookie is `__Host-consort_session`, `HttpOnly`, `Secure`, `SameSite=Lax`, and its value is `consort_web_` and 32 random bytes, which the secret scanner recognises. The Directory stores only its SHA-256 hash, plus a random `session_id` that tags the session's sockets.
- **The GitHub token** stays inside `github.ts`: it reads the profile once and is dropped.
- **Cookie requests that change state** need `Origin` set to `WEB_ORIGIN` and the header `X-Consort-Client: web`; a socket upgrade needs the `Origin`. Reads may omit `Origin`. A refusal is 403 `origin_refused`.
- **`WEB_ORIGIN`** is an `https` origin with no path or trailing slash. `http://localhost`, with or without a port, is accepted for local development only, such as the web app's dev server; the deploy script refuses it. With any other value, sign-in answers 503 `sign_in_unavailable`.
- **The session epoch.** Every Worker call to the Directory carries `SESSION_EPOCH`. A higher one ends every older session; a lower one is refused with 503 `sign_in_unavailable` and logged at error level, so a rollback past an epoch raise is visible.
- **A socket upgrade** has the Directory record `(session_id, project_id)` before it opens, at most 200 projects per session.
- **Logging out closes the session's sockets.** The revocation and a `socket_closes` row per recorded project are one transaction. The Directory's alarm then calls each project's `closeSubscriptions`, 6 at a time and 60 a run, and retries failures with a growing delay until the session would have expired. One still failing after an hour is logged at error level as `directory.socket_close_failing`.
- **Raising the epoch closes every web socket.** The alarm walks every project in the Directory's `session_projects` and `projects` tables, so it doesn't depend on #20 filling `projects`. A project that fails is set aside in `project_epoch_closes` and retried, so it doesn't hold up the rest.
- **A project remembers what ended.** `closeSubscriptions` records the session (`revoked_credentials`) or the epoch (`min_web_epoch`) before closing sockets, so an upgrade the Worker authenticated just before is refused as `unauthenticated`.
- **No socket outlives its session.** Each web socket carries its session's expiry, and the project closes it then, from its alarm if nothing else happens first.

## Projects and membership (#20)

The project coordinator is the only authority on membership. The Directory's index is a hint for listing (ADR 0002, "The project index is a hint").

| Route                                       | What it does                                                                                                                                                                                                                                                                        |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/projects`                         | `{request_id, name, repository_remote}`. Reserves an ID in the Directory, calls the project's `init`, marks the project active and answers 201 with its summary. A retry with the same request ID and body returns the same project; a different body is 409 `request_id_conflict`. |
| `GET /v1/me/projects`                       | Reads the caller's index and asks each listed project for its summary, 6 at a time. A project that answers `not_a_member` or `project_not_found` is left out, with no name. One that can't be reached is left out too, and the answer carries `incomplete: true`.                   |
| `POST /v1/projects/:id/invitations/preview` | `{token}`. The project's name, the role offered and the inviter (ID and GitHub login). Changes nothing.                                                                                                                                                                             |
| `POST /v1/projects/:id/invitations/accept`  | `{request_id, token}`. Makes the caller a member with the invitation's role. A retry with the same request ID answers the same, with `replayed: true`.                                                                                                                              |

- **The creator is the first admin.** `init` writes the member row and record in its own transaction. The Directory wrote the creator's index row with the reservation.
- **Membership commands** go through the single mutation path and need `admin`. `invitation.create`, `member.set_role` and `member.remove` name `membership_policy_version`, which the snapshot returns. A room view returns it too, beside the `agreement.revision` and `owner_version` that `agreement.revise` needs. Every change raises it once, so every member's cursor needs a fresh snapshot (#13).
- **Invitation tokens** are `consort_invite_` and 32 random bytes. The token is in the response to `invitation.create` and nowhere else: not in the receipt, an event or storage, which keep only its SHA-256. Tokens travel in request bodies, and the Worker hashes them, so the object never sees one. They expire after 7 days (provisional, #69) and work once. The secret scanner recognises them, so a command that carries one is refused.
- **The project always has an active admin (rule H03).** Removing or demoting the last one is refused with 409 `last_admin` unless the command names `successor_user_id`, another active member, who becomes an admin in the same change.
- **Removal** closes the person's sockets at once (`closing`, reason `revoked`, code `not_a_member`), and calls `revokeMemberCredentials`, which revokes every credential they confirmed through pairing (#21). Pairings they confirmed that no device has collected yet are denied in the same change.
- **Their runs end too (#24).** Removing a member, or demoting one to reader, detaches every run acting for them in the same change, each with a `run.detached` event, because nobody else may detach them. A member promoted again registers new runs with the same credential.
- **Invitations end with their admin.** Removing an admin, or demoting one, revokes every pending invitation they created in the same change, each with an `invitation.revoked` event, so a kept token can't undo it. Command responses are sent with `cache-control: no-store`, because `invitation.create` returns its token once.
- **Index updates.** Each change writes the person's newest member version and whether the project is listed for them to `index_updates`, in the same transaction. The project's alarm sends up to 50 at a time to the Directory, which applies only versions newer than its own. A failure is retried, starting at 5 seconds and doubling up to 15 minutes, and logged as an error once the oldest update is an hour old. A removed member's index row stays, unlisted, so a late older update can't list the project again.
- **Abandoned creations.** The Directory's alarm finishes a project still `creating` an hour after its reservation, calling `init` with the row's own request ID and payload, and tries again every 15 minutes if that fails.
- **Only people are members.** An evidence collector acts through the person who confirmed its pairing (#21); an adapter and its runs act through the person who confirmed theirs (#24).

## Pairing devices (#21)

A device without a credential pairs by device code: it starts a request, a member types its user code into the web app, reviews what the device reported and confirms it for packages they own, and the device's next poll receives a credential once.

| Route                                   | What it does                                                                                                                                                                              |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/projects/:id/pairings`        | No credential. `{kind, machine_label, os, client, adapter_version, protocol_version, checkout?}`. An unsupported protocol version is refused. Answers 201 with `pairing_id`, `device_code`, `user_code` (`XXXX-XXXX`), `expires_at` and `interval_seconds`. |
| `POST /v1/projects/:id/pairings/poll`   | No credential. `{device_code}`. `pending`, `denied`, `expired`, `consumed`, or once `issued` with the credential, its ID and its packages.                                                |
| `POST /v1/projects/:id/pairings/review` | Signed in, a member. `{user_code}`, any case, with or without the dash. What the device reported, labelled `reported_by: "adapter"`, and the record version to confirm against.           |

- **Start and poll are rate-limited instead of authenticated**, per client, by `PAIRING_RATE_LIMITER` (60 a minute, provisional). Without a limiter they answer 503 rather than run unlimited. A project holds at most 20 undecided requests, 5 of them from one client (both provisional, #69); more are 429 `limit_exceeded`. A client is an IPv4 address or an IPv6 /64, so people behind one shared address share both limits. The project stores only a SHA-256 of it, which can be guessed back for IPv4, and clears it when the request is decided. Starting writes no event.
- **Undecided requests leave nothing behind.** Each start first deletes the requests that expired undecided, with their records, and a device polling for one afterwards gets `pairing_invalid` instead of `expired`. Undecided requests are left out of the snapshot.
- **Codes and credentials are stored only as SHA-256 hashes**, travel only in request bodies, and are hashed by the Worker, so the project object never sees one. None is logged or written to an event. Every answer is `no-store`. Device codes are `consort_device_` and 32 random bytes; user codes are 8 letters from a 20-consonant alphabet and expire with the device code after 10 minutes (provisional, #69).
- **`pairing.confirm` and `pairing.deny`** go through the single mutation path, from people only, at contributor or above, naming the request's `record_version`. Confirming is limited to packages the sender owns now; an admin owns nothing by being an admin. The command is called confirm, not approve, because a pairing grants a device access, which is not acceptance of work (AC13).
- **The credential is created at the first poll after confirmation**, not at confirmation, and the confirming person's standing is checked again then: if they were removed, demoted to reader or lost a package in between, the request is denied instead. It is `consort_adapter_` or `consort_collector_` and 32 random bytes, and a `credential.issued` event records it with the system as actor and the confirmation as cause.
- **Bearer credentials** (`Authorization: Bearer …`) are for devices: a request carrying one and an `Origin` header is refused, and it never falls back to the session cookie. A credential is good only in its own project. An evidence collector acts with its confirmer's role inside its packages and is never a run; it may send no command but `credential.revoke_self` until evidence submission (#54) adds one, and it can't read a room, the overview, the project summary, the snapshot or events, because those cover other packages too. An adapter's is described under "Connections and runs".
- **Removing the confirming member revokes their credentials** in the same change, and denies the pairings they confirmed that no device has collected yet, each with a `pairing.denied` event. Adding them back restores neither. See "Revoking a credential".

## Connections and runs (#24)

Everything an agent does is checked against one chain, read from storage on every request (rule H07): credential → project and packages → connection generation → run → context generation → checkout.

| Request | What it does |
| --- | --- |
| `connection.open` | From the adapter itself. Its client and adapter versions, session origin and capabilities. A credential has one connection; each open raises its generation. Answers `connection_id`, `connection_generation` and `observation_period_seconds`. |
| `run.register` | From the adapter itself. The connection and generation, one package the credential covers, and the checkout. Always creates a run, and marks the package's previous active run `replaced`. |
| `run.update_checkout` | From the run. A different branch or worktree gets a new checkout record and sets `changed_since_ack`; a new commit or dirty flag updates the current record; an unchanged report writes no event. |
| `run.detach` | From the run or the person it acts for. Names the run's `record_version`. |
| `GET /v1/projects/:id/connections` | Any member. Each credential with its scope, the adapter's last report, whether it is connected, and its active runs. |

- **An adapter is two principals.** With its bearer credential alone it is an `adapter`, which may only open its connection and register runs. To act as a run, it adds the headers `x-consort-run` and `x-consort-connection-generation` to every request, the socket upgrade included. The headers grant nothing: a run of another credential is `identity_mismatch`, whether or not it exists.
- **An older generation is fenced.** Its commands and reads get `connection_fenced`, and its sockets close with reason `fenced`. The adapter's runs carry on under the new generation, and a retry after reconnecting still finds its receipt.
- **A run covers its own package only**, whatever else its credential covers. A package outside the credential is `scope_violation`.
- **Capabilities are display data.** They are stored as reported, and nothing reads them to decide what a connection may do.
- **A run is never reused by registering.** To resume one, the adapter keeps using its ID. When it may is the session-binding rule (#16, still open), so the coordinator does not check it yet.
- **Ending a run**, by `run.detach` or replacement, cancels its undelivered inbox items and keeps its record, checkouts and events. Nothing is moved to the run that replaced it (COLLABORATION_PROTOCOL §6). Further commands get `run_not_active`, and its sockets close as `fenced`, because the credential still works. A run that retries its own `run.detach` gets `run_not_active` too, rather than the first answer: an adapter should take that as already ended. It says nothing about the agent's process, which the coordinator can't stop.
- **The checkout must be of the project's repository**, compared in any case and ignoring `.git`, or it is `checkout_mismatch`. It is stored under the project's own name for it. A project with no repository recorded accepts none. A matching remote is only what the adapter reported: it proves neither membership nor repository access.
- **Silence shows as disconnected** 90 seconds after the current generation last sent something (provisional, #69), and never as current. Only what the adapter sends counts, not what it is sent. An idle adapter stays connected by sending its last `cursor_ack` again.

## Context, acknowledgements and run status (#25)

A connected agent may hold an old agreement, or none. So what it was given, what it acknowledged and whether it is connected are separate records, and nothing is worked out from another (invariants 6 to 8).

| Request | What it does |
| --- | --- |
| `context.begin` | From the run. `{reason, client_session?}`. Raises its context generation. Answers the generation and the digest of the current bundle. |
| `GET /v1/projects/:id/runs/:runId/context` | The run itself only. Its package's current agreement with its contract pins, the accepted version of each pinned contract, and their digest. |
| `delivery.observe` | From the run's adapter. An inbox item was received, or an item or the bundle was put in the agent's context. Stored once per subject, run, generation and kind. |
| `acknowledgement.record` | From the run. `{context_generation, bundle_digest, concerns?}`. The agent recognizes that exact context. Members see it as a `run.acknowledged` event. |
| `GET /v1/projects/:id/runs/:runId/status` | Any member. `RunStatusSchema`: one field per fact. A room view carries the same for each package's active run. |

- **Only `acknowledgement.record` writes an acknowledgement.** It must name the current generation (`stale_context_generation`) and the digest of the current bundle (`stale_version`), or nothing is recorded. It proves neither understanding nor completion.
- **The bundle is worked out when it is read**, so a revised agreement changes the digest at once, and the status shows an acknowledgement of the one before as `outdated`.
- **A new generation starts unacknowledged.** The status is `pending`, with the last acknowledgement under `earlier`. Commands that name an older generation get `stale_context_generation`, except `context.begin`, whose lost answer would otherwise leave the adapter unable to go on.
- **Continuity is `confirmed`** after `startup` or `clear`, which continue nothing, and otherwise only when `client_session` is the session the run last started or cleared in. The session it registered with does not count. It is what the adapter reported, not proof.
- **Each acknowledgement keeps the checkout it was made in.** It clears `changed_since_ack`, which a later branch or worktree change sets again.
- **An ended, revoked or silent run keeps its acknowledgements**, and its connection shows `disconnected`.
- **Empty until their issues record them:** plans (#33), inbox items an agent acknowledged (#35), reconciliation (#44) and uncertain effects (#59).

## Revoking a credential (#22)

| Command | Who sends it |
| --- | --- |
| `credential.revoke` | The person the credential acts for, whatever their role now, or an admin. `{credential_id, reason}`. |
| `credential.revoke_self` | The adapter, sending without the run headers, or the evidence collector. `{reason}`. |

- **One transaction** marks the credential revoked, detaches its active runs and cancels their undelivered inbox items, with a `credential.revoked` event and a `run.detached` event for each run. Removing a member does the same for every credential they confirmed.
- **Access ends at the commit.** The runs' sockets get `closing` with reason `revoked` and code `credential_revoked`, and nothing after it. Every later request with the credential gets 401 `credential_revoked`, including a retry of an earlier command, whose kept outcome is not returned. An unknown credential is still `unauthenticated`.
- **A credential can always revoke itself**, even after its person is demoted to reader or loses a package it covers. Then it can get a command window and send `credential.revoke_self`; everything else gets 403 `not_a_member`.
- **A retried `credential.revoke_self` gets `credential_revoked`**, which means it worked. Revoking a revoked credential again answers `changed: false` and writes nothing.
- **History stays:** the credential's row, its runs, checkouts, receipts and events. The connections list shows it `disconnected` with reason `revoked`; an adapter that only went quiet has no reason.
- **It can't recall what was delivered, and it doesn't stop the agent** (rule H06, invariant 10). What an agent already received stays on that machine, and its process runs until someone stops it there. No event claims otherwise, and anything shown to a person about revoking must say both.

## Adding to it

- Add a numbered migration to the end of `MIGRATIONS`. Never edit a released one.
- Directory migrations go at the end of `DIRECTORY_MIGRATIONS` and must be additive. One that can't be must raise `meta.min_reader_version`, and its pull request must say that rolling back past it disables sign-in.
- Register handlers in `src/mutations/production.ts`. `createRegistry` refuses a handler for a command with an ownership rule but no `authorize`, one that non-human principals may send but that declares no `scope`, and one that cannot check a version its command requires.

## Tests

`npm test` runs on Node against `node:sqlite` through the same storage port. Nothing runs in workerd yet: `@cloudflare/vitest-pool-workers` 0.23.0 requires vitest 4, and this repo uses vitest 5. Behaviour specific to the Cloudflare runtime (RPC serialization, `blockConcurrencyWhile`, WebSocket hibernation, the real SQLite build) is therefore not covered by these tests.
