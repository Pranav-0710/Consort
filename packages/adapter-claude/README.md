# @consort/adapter-claude

**Area:** Agent adapter and capability (`adapter`). Reviewers are listed in [CODEOWNERS](../../.github/CODEOWNERS).

Local adapter for Claude Code: a daemon with a durable inbox and outbox, the stdio MCP server, and hook commands. It never handles provider credentials.

**May import:** `@consort/protocol` and `@consort/client`. ESLint enforces this (`eslint.config.mjs`).

## Commands

| Command | What it does |
| --- | --- |
| `consort daemon` | Runs the local daemon in the foreground until stopped. Only one runs per user and data folder. |
| `consort status` | Prints the daemon's health, connection state, cursor positions, queue depths and last error. It never prints credentials, tokens, cursor strings or the text of items and commands. |

## Layout

| Path | What it holds |
| --- | --- |
| `src/store/` | `paths.ts` finds the per-user data folder and makes it private. `store.ts` is the local SQLite store. |
| `src/daemon/` | `daemon.ts` receives inbox frames, stores them before acknowledging, and queues commands and reports. |
| `src/ipc/` | The local IPC server and client, and the endpoint and token they share. |
| `src/cli/` | The `consort` command. |

## How the daemon keeps what it is sent

- An inbox item and its cursor are written in one transaction, and the cursor is acknowledged to the coordinator only after that commits. A crash before the commit leaves the cursor where it was, so the coordinator sends the item again.
- An item ID that is already stored is not stored again.
- Every outbox entry keeps its request ID for life, so a restart resends the same request and the coordinator answers with its retained outcome.
- Queues are bounded. Optional reports may not use the room reserved for commands. A full outbox refuses the new entry and drops nothing already queued.
- If the store cannot be written, the daemon stops acknowledging and reporting receipt, and `consort status` shows `recovery_needed` until it is restarted.

The coordinator connection arrives in #28. Until then the daemon has no link, so nothing is sent or acknowledged. MCP tools and hooks arrive in #29 and #39.

## Local security

- **Data folder.** It is per user: `%LOCALAPPDATA%\Consort` on Windows, `~/Library/Application Support/Consort` on macOS, and `$XDG_DATA_HOME/consort` (or `~/.local/share/consort`) on Linux. `CONSORT_DATA_DIR` overrides it.
  - On macOS and Linux the folder is mode 0700 and its files 0600.
  - On Windows its inherited access list is replaced with one entry for the current user.
- **Credentials.** The store holds only the path to each project's credential file, never the credential.
- **IPC endpoint.** A unix socket in the data folder, or a named pipe on Windows.
- **IPC token.** Node cannot restrict who opens a Windows named pipe, so every IPC call must carry a token from `ipc-token` in the data folder, which only the current user can read. A call without the right token is refused before anything runs. The daemon writes a new token each time it starts.
- **Deadlines.** IPC calls end by the caller's deadline with a result or a timeout error, so hooks never wait on the network.

## SQLite binding

The store uses Node's built-in `node:sqlite`:
- It ships with Node 22, which this repo already requires, so there is nothing to install or compile.
- It behaves the same on Windows.
- The coordinator's tests already use it.

Node 22 marks it experimental and prints a warning when it loads. `consort` filters that one warning and lets every other warning through. If the API changes in a later Node release, only `src/store/store.ts` uses it.

## Tests

`npm test -w @consort/adapter-claude` typechecks `test/` and runs the tests against a fake coordinator link, in temporary data folders. The tests that check folder privacy use `icacls` on Windows and file modes elsewhere.
