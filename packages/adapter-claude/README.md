# @consort/adapter-claude

**Area:** Agent adapter and capability (`adapter`). Reviewers are listed in [CODEOWNERS](../../.github/CODEOWNERS).

Local adapter for Claude Code: a daemon with a durable inbox and outbox, the stdio MCP server, and hook commands. It never handles provider credentials.

**May import:** `@consort/protocol` and `@consort/client`. ESLint enforces this (`eslint.config.mjs`).

## Commands

| Command | What it does |
| --- | --- |
| `consort daemon` | Runs the local daemon in the foreground until stopped. Only one runs per user and data folder. |
| `consort status` | Prints the daemon's health, connection state, cursor positions, queue depths and last error. It never prints credentials, tokens, cursor strings or the text of items and commands. |

Run `npm run build` before using `consort`. The command is a small committed launcher, `bin/consort.js`, that loads the built code from `dist/`. npm links it at install time, before anything is built, and it says so if the build is missing.

## Layout

| Path | What it holds |
| --- | --- |
| `src/store/` | `paths.ts` finds the per-user data folder and makes it private. `store.ts` is the local SQLite store. |
| `src/daemon/` | `daemon.ts` receives inbox frames, stores them before acknowledging, and queues commands and reports. |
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

The coordinator connection arrives in #28. Until then the daemon has no link, so nothing is sent or acknowledged. MCP tools and hooks arrive in #29 and #39.

## Local security

- **One daemon per folder.** The store is opened in SQLite's exclusive locking mode and locked at once, so a second daemon for the same folder stops before it changes anything. The operating system releases the lock if the daemon dies.
- **Data folder.** It is per user: `%LOCALAPPDATA%\Consort` on Windows, `~/Library/Application Support/Consort` on macOS, and `$XDG_DATA_HOME/consort` (or `~/.local/share/consort`) on Linux. `CONSORT_DATA_DIR` overrides it. An empty or relative `LOCALAPPDATA` or `XDG_DATA_HOME` is ignored, so the store never lands in the folder the daemon was started from.
  - On macOS and Linux the folder is mode 0700. The store, token and endpoint files are 0600.
  - On Windows the folder's access list is cut down to one allow entry for the current user's SID. Inherited entries and any explicit entry for another account are removed, and files in the folder inherit only from it. Checks compare SIDs, not localized account names.
  - The daemon checks the folder and its token file before it starts, and refuses to run if anyone else can read them.
- **Credentials.** The store holds only the path to each project's credential file, never the credential.
- **IPC endpoint.** A unix socket in the data folder (or under a random name in the temp folder when the data folder's path is too long for a socket), or a named pipe on Windows. Its name is random for each start and recorded in `daemon.endpoint` in the data folder, so another account can't predict it and claim it first.
- **Proof, not passwords.** Node can't restrict who opens a Windows named pipe, so every call proves it holds the token from `ipc-token` in the data folder. It sends an HMAC of a fresh nonce under the token, never the token itself. A call without a valid proof, or reusing a nonce, is refused before anything runs. Every reply carries the daemon's own proof for the same nonce, and callers accept no other answer. The daemon writes a new token each time it starts, and publishes the token and endpoint only once it is listening.
- **Limits.** A connection must send an authorized request within one second or it is closed. Connections and request lines are capped.
- **Deadlines.** IPC calls end by the caller's deadline with a result or an error and never throw, so hooks never wait on the network.

### Known limits

- **Request parameters are not secret on Windows.** Pipe names can be listed while the daemon runs, and `daemon.endpoint` outlives a crash. Another account that claims a dead daemon's pipe gets no answer accepted, but it does see the request's parameters. Today's methods (`ping`, `status`) send none. Before MCP tools and hooks (#29, #39) send arguments, the client must check the daemon's proof before it sends parameters, and the proofs must cover parameters and results.
- **Local denial of service.** Another account that has listed the pipe name can hold connection slots until each one's authorization deadline. It can make hooks see `daemon_unavailable`, but it can't read or change anything.
- **No direct reads of the store.** The store is held in exclusive locking mode, so no other process can read it, not even read-only. Hooks and MCP tools read local state through IPC.

## SQLite binding

The store uses Node's built-in `node:sqlite`:
- It ships with Node 22, which this repo already requires, so there is nothing to install or compile.
- It behaves the same on Windows.
- The coordinator's tests already use it.

Node 22 marks it experimental and prints a warning when it loads. `consort` filters that one warning and lets every other warning through. If the API changes in a later Node release, only `src/store/store.ts` uses it.

## Tests

`npm test -w @consort/adapter-claude` typechecks `test/` and runs the tests against a fake coordinator link, in temporary data folders. The tests that check folder privacy use `icacls` on Windows and file modes elsewhere.
