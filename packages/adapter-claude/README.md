# @consort/adapter-claude

**Area:** Agent adapter and capability (`adapter`). Reviewers are listed in [CODEOWNERS](../../.github/CODEOWNERS).

Local adapter for Claude Code: a daemon with a durable inbox and outbox, the stdio MCP server, and hook commands. It never handles provider credentials.

**May import:** `@consort/protocol` and `@consort/client`. ESLint enforces this (`eslint.config.mjs`).

## Commands

| Command | What it does |
| --- | --- |
| `consort daemon` | Runs the local daemon in the foreground until stopped. Only one runs per user and data folder. |
| `consort pair <project-url>` | Pairs this computer with a project. It shows a code to enter in the project's connection panel, waits for approval and stores the credential in a private file. It never prints the credential. A running daemon connects at once. |
| `consort unpair <project>` | Deletes the project's credential from this computer and disconnects. The coordinator still accepts that credential until the person it acts for or an admin revokes it with `credential.revoke`, which the web app can't send yet (#31). |
| `consort status` | Prints the daemon's health, connection state, cursor positions, queue depths and last error. It never prints credentials, tokens, cursor strings or the text of items and commands. |

Run `npm run build` before using `consort`. The command is a small committed launcher, `bin/consort.js`, that loads the built code from `dist/`. npm links it at install time, before anything is built, and it says so if the build is missing.

## Layout

| Path | What it holds |
| --- | --- |
| `src/store/` | `paths.ts` finds the per-user data folder and makes it private. `store.ts` is the local SQLite store. |
| `src/daemon/` | `daemon.ts` receives inbox frames, stores them before acknowledging, and queues commands and reports. |
| `src/connection/` | `credentials.ts` keeps the credential files. `link.ts` connects one project and reconnects it. `sender.ts` sends the outbox. |
| `src/ipc/` | The local IPC server and client, and the endpoint and token they share. |
| `src/cli/` | The `consort` command. |
| `bin/` | The committed launcher npm links as `consort`. |

## How the daemon keeps what it is sent

- An inbox item and its cursor are written in one transaction, and the cursor is acknowledged to the coordinator only after that commits. A crash before the commit leaves the cursor where it was, so the coordinator sends the item again.
- An item ID that is already stored is not stored again. A position already stored is acknowledged at the subscription's current cursor, never an older one. If a stored position arrives carrying an item that was never stored, the daemon asks for a resync instead of storing it.
- Each stored item gets one `adapter_received` report, a `delivery.observe` command in the protocol's own payload shape. If the outbox has no room for reports, the report waits on the item, `consort status` counts it, and it is queued once there is room. The item keeps the run's context generation from when it arrived, so a report queued later still names that generation.
- Every outbox entry keeps its request ID and payload for life, so a restart resends the same request and the coordinator answers with its retained outcome. The same request ID with a different payload is refused.
- Queues are bounded. Each run's inbox has its own limit, so one abandoned run can't block the others. Optional reports may not use the room reserved for commands. A full outbox refuses the new entry and drops nothing already queued.
- If the store cannot be written, the daemon stops acknowledging and reporting receipt, and `consort status` shows `recovery_needed` until it is restarted.

## How the daemon connects

- **Connecting.** For each paired project the daemon opens the credential's connection, which raises its generation, then follows the inbox of each registered run from its stored cursor. `connected` means that the runs' inboxes are up to date on this computer. It never means that an agent has read anything. With no run to follow the state is `idle`: no socket is open, so a revoked credential, a takeover or a coordinator that is down would not show until the next connection. If a run's inbox on this computer is full, that run is not followed until the next connection, and `inbox_full` is shown as the error. Runs registered while the daemon is connected are followed from the next connection.
- **Reconnecting.** All runs of a project share one generation, so a lost connection is closed and opened as a whole. The wait starts at 1 second, doubles up to 5 minutes and is varied so that adapters don't return together. After 20 failed attempts in a row the daemon stops and `consort status` shows `needs_attention`. Those numbers are provisional (#69).
- **Context.** Every new connection marks each local run `context_refresh_needed`, until its next context generation starts.
- **Another daemon took over.** If the same credential connects elsewhere while this daemon follows a run, it shows `needs_attention` and does not take the connection back.
- **Pair again.** If access is revoked, or the project was restored from a backup, the daemon stops and `consort status` says to pair again. After a restore it also deletes the cursors and the credential. Items already delivered stay.
- **Sending.** The command window is stored before a request is sent. If the answer is lost, the daemon asks the coordinator for the outcome, and sends the request again only if the coordinator never saw it and its first window is still open. Otherwise the entry is held as `needs_reconciliation`. A report from an earlier context is held as `stale_context` (#59). Held entries are never sent again, and `consort status` counts them. A command that the coordinator refuses, or that was queued for a run that has since ended, is removed and leaves only a log line.

Nothing registers a run until #29, so until then a paired daemon is `idle` and receives nothing. The coordinator accepts `delivery.observe` from #35, and reports wait in the outbox until then. MCP tools and hooks arrive in #29 and #39.

## Local security

- **One daemon per folder.** The store is opened in SQLite's exclusive locking mode and locked at once, so a second daemon for the same folder stops before it changes anything. The operating system releases the lock if the daemon dies.
- **Data folder.** It is per user: `%LOCALAPPDATA%\Consort` on Windows, `~/Library/Application Support/Consort` on macOS, and `$XDG_DATA_HOME/consort` (or `~/.local/share/consort`) on Linux. `CONSORT_DATA_DIR` overrides it. An empty or relative `LOCALAPPDATA` or `XDG_DATA_HOME` is ignored, so the store never lands in the folder the daemon was started from.
  - On macOS and Linux the folder is mode 0700. The store, token and endpoint files are 0600.
  - On Windows the folder's access list is cut down to one allow entry for the current user's SID. Inherited entries and any explicit entry for another account are removed, and files in the folder inherit only from it. Checks compare SIDs, not localized account names.
  - The daemon checks the folder and its token file before it starts, and refuses to run if anyone else can read them.
- **Credentials.** Each project's credential is in its own private file in the data folder. The store holds only the path to it. The daemon sends it only to the address the project was paired with, over HTTPS (or HTTP on this computer), and never follows a redirect.
- **IPC endpoint.** A unix socket in the data folder (or under a random name in the temp folder when the data folder's path is too long for a socket), or a named pipe on Windows. Its name is random for each start and recorded in `daemon.endpoint` in the data folder, so another account can't predict it and claim it first.
- **Proof, not passwords.** Node can't restrict who opens a Windows named pipe, so every call proves it holds the token from `ipc-token` in the data folder. It sends an HMAC of a fresh nonce under the token, never the token itself. A call without a valid proof, or reusing a nonce, is refused before anything runs. Every reply carries the daemon's own proof for the same nonce, and callers accept no other answer. The daemon writes a new token each time it starts, and publishes the token and endpoint only once it is listening.
- **Limits.** A connection must send an authorized request within one second or it is closed. Connections and request lines are capped.
- **Deadlines.** IPC calls end by the caller's deadline with a result or an error and never throw, so hooks never wait on the network.

### Known limits

- **Request parameters are not secret on Windows.** Pipe names can be listed while the daemon runs, and `daemon.endpoint` outlives a crash. Another account that claims a dead daemon's pipe gets no answer accepted, but it does see the request's parameters. Today's methods (`ping`, `status`, `reload`) send none. Before MCP tools and hooks (#29, #39) send arguments, the client must check the daemon's proof before it sends parameters, and the proofs must cover parameters and results.
- **Local denial of service.** Another account that has listed the pipe name can hold connection slots until each one's authorization deadline. It can make hooks see `daemon_unavailable`, but it can't read or change anything.
- **No direct reads of the store.** The store is held in exclusive locking mode, so no other process can read it, not even read-only. Hooks and MCP tools read local state through IPC.

## SQLite binding

The store uses Node's built-in `node:sqlite`:
- It ships with Node 22, which this repo already requires, so there is nothing to install or compile.
- It behaves the same on Windows.
- The coordinator's tests already use it.

Node 22 marks it experimental and prints a warning when it loads. `consort` filters that one warning and lets every other warning through. If the API changes in a later Node release, only `src/store/store.ts` uses it.

## Tests

`npm test -w @consort/adapter-claude` typechecks `test/` and runs the tests against a fake coordinator, in temporary data folders. The tests that check folder privacy use `icacls` on Windows and file modes elsewhere.
