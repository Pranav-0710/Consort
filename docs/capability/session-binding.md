# T4: Binding the MCP server to the Claude session

What was observed in each context, and nothing else. A result nobody saw is **Not observed** or **Inconclusive**. What happened to the items in the same run is in [T4-recovery.md](T4-recovery.md).

- **Issue:** #5
- **Tested by:** Pranav-0710 (one tester, own Claude account)
- **Date:** 2026-12-15 (interactive steps) and 2026-12-16 (headless steps)
- **Question:** can the adapter's MCP server process and its hooks be tied to the same Claude session, and in which contexts does that hold?

## Environment

| | Tester A |
|---|---|
| OS and version | Windows 11 Home |
| Claude Code version (`claude --version`) | 2.1.347 on both days. An update installed just before step 1, and the session was restarted onto it. |
| Launch context | Interactive terminal on 2026-12-15 (steps 1–5). Headless `claude -p`, started from a script, on 2026-12-16 (steps 6 and 7). |
| Model | Sonnet 5.5 in every session the tester started |
| Harness commit | `d4ddd42` (last change to `spike/harness/src`), built and run from `main` at `c07919c` |
| Delivery settings | `SPIKE_DELIVER_ON=SessionStart,UserPromptSubmit,PostToolUse`, no Stop delivery, listen tool off |
| Other relevant settings | Hook deadline 1,500 ms (default). Relay on the same machine, `127.0.0.1:47300`. **A user-level plugin was active:** ECC 2.2.3, which registers its own `SessionStart`, `PreCompact`, `Stop`, `SessionEnd` and other hooks. Its `PreCompact` hook starts a `claude -p` child, and its `SessionStart` hook can add a previous-session summary to the agent's context. See "Limitations". |

Session IDs are shortened to their first 8 characters. Paths and account details are left out.

## Procedure

A scratch repo holding toy code, with participant A's hooks and the `consort-spike` MCP server registered for that folder only. Participant B was played by `send.mjs`. The runbook used isn't committed, so the steps as actually run are below, with where they departed from it.

1. **New session.** Q1 was sent before the session started, not after the first prompt as planned. Then `spike_whoami`, a neutral prompt, and a prompt asking the agent to acknowledge any item with `spike_ack`.
2. **`/clear`,** then `spike_whoami` and a neutral prompt. Done twice: the first time no item was pending, by mistake. The second time Q2 was sent first.
3. **`/compact`,** then `spike_whoami` and a neutral prompt.
4. **`/exit`, then `claude --continue`.** Then `/exit`, `claude --resume`, and the most recent session picked from the list. `spike_whoami` and a neutral prompt after each.
5. **A second interactive session** in the same folder. `spike_whoami` in both, then Q3, then a neutral prompt in both.
6. **The relay, headless, on the next day.** This departs from the runbook, which stops the relay during the live interactive session. Instead it ran as two separate headless processes:
   1. With the relay stopped: `claude -p "Add a JSDoc comment to retry()." --permission-mode acceptEdits`.
   2. The relay restarted, then Q4 sent, then `claude -p --continue "Show the current retry() signature."`.
7. **Headless:** `claude -p "Call the spike_whoami tool and print its output verbatim." --allowedTools mcp__consort-spike__spike_whoami`.

The headless commands were started from a script running inside another Claude Code session, with every `CLAUDE*` environment variable removed first so the parent's session ID couldn't leak in. There were no human nudges. Beyond the steps above, the tester restarted into the updated client before step 1. A first session started in the wrong folder logged nothing and is left out.

## Observations

"Hook ID" is `session_id` from the hook payload. "MCP ID" is `CLAUDE_CODE_SESSION_ID` as the MCP server process read it at startup, from its `server_start` and `spike_whoami` log lines. The variable was **present in every one of the 8 server starts in the run**. The question was whether it was right.

| Time (UTC) | Context | Hook ID | MCP process | MCP ID | Match | SessionStart `source` |
|---|---|---|---|---|---|---|
| 2026-12-15T15:23:09 | New session | `5598038e` | new, pid 29528 | `5598038e` | Yes | `startup` |
| 15:27:51 | `/clear` (first) | `54bc5c1c` | same, pid 29528 | `5598038e` | **No** | `clear` |
| 15:31:04 | `/clear` (second) | `18e126c6` | same, pid 29528 | `5598038e` | **No** | `clear` |
| 15:33:14 | A `claude -p` that ECC's `PreCompact` hook started | `3392f5c0` | new, pid 14432 | `3392f5c0` | Yes | `startup` |
| 15:33:37 | `/compact`, main session | `18e126c6` | same, pid 29528 | `5598038e` | **No** (stale since the first `/clear`) | `compact` |
| 15:36:39 | `claude --continue` | `18e126c6` | new, pid 29456 | `18e126c6` | Yes | `resume` |
| 15:47:10 MCP, 15:48:54 hook | `claude --resume`, session picked from the list | `18e126c6` | new, pid 1260, started before the pick | `4417a1ad` | **No** | `resume` |
| 15:51:13 | Second concurrent session | `15d11925` | new, pid 17960 | `15d11925` | Yes | `startup` |
| 15:54:24 | `spike_whoami` in both sessions | `18e126c6`, `15d11925` | pid 1260, pid 17960 | `4417a1ad`, `15d11925` | No, Yes | — |
| 2026-12-16T12:20:10 | Headless `-p`, relay down | `9b0fb13d` | new, pid 25148 | `9b0fb13d` | Yes | `startup` |
| 12:20:55 | Headless `-p --continue` | `9b0fb13d` | new, pid 10524 | `3315da89` | **No** | `resume` |
| 12:21:21 | Headless `-p` with `spike_whoami` | `2bde35d5` | new, pid 22932 | `2bde35d5` | Yes | `startup` |

The `4417a1ad` and `3315da89` IDs have no transcript in the scratch project's Claude Code transcript folder, while every hook ID above does. So they belong to no saved session.

### The `PreCompact` child

The process at 15:33:14 wasn't Claude Code's compaction. ECC's `PreCompact` hook runs `claude --model haiku -p` with a "summarise this conversation" prompt (`scripts/lib/llm-summary.js` in the plugin). The logs tie it to ECC:

- Its MCP server's environment has `CLAUDE_PLUGIN_ROOT` and the other `CLAUDE_PLUGIN_*` names, which no other server start in the run has.
- Its `UserPromptSubmit` prompt is the plugin's summary prompt, and its `Stop` payload names `claude-haiku-5-5`.

It's in the table because it shows that **any `claude -p` started in the folder, by any tool, loads the project's hooks and MCP server** as a session of its own.

### Excerpts

`spike_whoami` after the first `/clear`: the process and its ID are unchanged, while the hook reported `54bc5c1c`.

```
"pid": 29528, "ppid": 28576,
"claudeCodeSessionId": { "present": true, "value": "5598038e-…" }
```

`spike_whoami` after `claude --resume`. The hook reported `18e126c6`.

```
"pid": 1260, "ppid": 31136,
"claudeCodeSessionId": { "present": true, "value": "4417a1ad-…" }
```

## Outcome

| Question | Outcome | Evidence |
|---|---|---|
| Does `CLAUDE_CODE_SESSION_ID` reach the MCP process? | Observed: present in all 8 server starts | Observations, MCP process column |
| Does it equal the hook's `session_id` at a new session? | Observed: yes, interactive and headless | Rows at 15:23, 15:51, 12:20:10, 12:21 |
| Does it stay equal after `/clear`? | Observed: **no**. The hook gets a new ID; the MCP process isn't restarted and keeps the old one. | Rows at 15:27, 15:31; first excerpt |
| After `/compact`? | Observed: the hook keeps its ID and the MCP process isn't restarted, so the pair stays as right or wrong as it was before | Row at 15:33:37 |
| After `--continue`? | Observed: interactive **yes**, headless **no** | Rows at 15:36, 12:20:55 |
| After `--resume` with the picker? | Observed: **no**. The MCP process starts before the pick, with an ID no transcript has. | Row at 15:47; second excerpt |
| Two concurrent sessions in one checkout | Observed: each has its own MCP process. The new session's ID was right; the other kept the wrong ID it had since `--resume`. | Row at 15:54 |
| Does a `claude -p` started by another tool become a session of its own? | Observed: yes, with its own hooks and MCP server | Row at 15:33:14 |
| Does Claude Code's own compaction start a separate session? | Not observed. The only extra process during `/compact` was ECC's. | Row at 15:33:14 |
| IDE extension | Not observed. The tester doesn't use it. | — |
| Automatic compaction | Not observed. It didn't happen during the run. | — |
| A fallback where the variable is absent | Not observed in this run. The variable was never absent; it was wrong instead, which is the case that needs one. The `SessionStart` handshake was tested afterwards: see [Handshake follow-up (#100)](#handshake-follow-up-100). | — |

## Limitations

- One OS, one client version, one tester.
- **ECC was active throughout.** Its hooks run beside the harness's, and the harness doesn't log what they add to the agent's context. So which session-start context the agent saw is only partly known.
- Steps 6 and 7 were headless, which isn't representative of interactive use. The interactive and headless `--continue` disagreed, so the difference matters.
- The `--resume` step was run once, picking the most recent session. Picking an older one wasn't tried.
- No fallback binding was tried in this run. The handshake was tested later, in [Handshake follow-up (#100)](#handshake-follow-up-100); the echoed nonce is still untested.

## Consequence for the product

**The adapter can't rely on `CLAUDE_CODE_SESSION_ID` in the MCP process.** It's right at a fresh start and in an interactive `--continue`. It's silently wrong after `/clear`, after `--resume` with the picker, and after a headless `--continue`, and stays wrong until the process restarts. A wrong value looks exactly like a right one.

- **The hook payload's `session_id` is the binding to trust.** It was right in every context observed.
- **The MCP side must learn its session from the hooks, not the environment.** #16 should record the variable as "present, not reliable". A follow-up should test a handshake that `SessionStart` writes and the MCP server reads at each tool call, in exactly the contexts that failed here: `/clear`, `--resume` and headless `--continue`. A handshake per folder can't tell two concurrent sessions apart. In this run each MCP server's `ppid` stayed fixed for its client process, so keying the handshake to the parent `claude` process is worth testing.
- **A model-supplied identifier must still never be the only binding,** as #5's notes require. Nothing here changes that.
- **An acknowledgement needs the run the hooks report.** One that arrives through an MCP server whose ID disagrees with the hooks must not move the run to "Current task acknowledged" (FIRST_RELEASE_SPEC §4); it stays at "Connected; task acknowledgement pending". In this run the spike relay's `acked` observation carried no session ID; since #100 it carries the session the handshake found.
- **Any `claude -p` in the checkout is a session of its own,** whether a person, a script or another plugin starts it. The adapter must not treat it as the person's run. See [T4-recovery.md](T4-recovery.md) for what it did with a pending item.

## Handshake follow-up (#100)

**Question:** can the MCP server learn its session from a record that the `SessionStart` hook writes, instead of from `CLAUDE_CODE_SESSION_ID`?

**Method.** At every `SessionStart` the harness hook appends a record to `raw/handshakes.jsonl`: the payload's `session_id` and `source`, the time, and the hook's process chain (PIDs and executable names only, no command lines). The hook writes a placeholder record first, before reading the chain, so a hook killed at its 10 s timeout still leaves one. At each tool call the MCP server compares its own chain with the records. It accepts only a record whose nearest `claude.exe` is the server's **own** nearest `claude.exe`, and if one client wrote several, the newest. It binds to nothing, and logs why, when no record qualifies, when a newer record has no chain (unless the same hook later wrote one with a chain), or when the chosen record has no `session_id`. `spike_whoami` and every tool log show the binding next to the environment variable, and `spike_ack` tags its acknowledgement with the bound session.

**Environment.** 2026-12-20, Windows 11, Claude Code 2.1.347, one tester. ECC was turned off in the scratch checkout, so no plugin hooks ran beside the harness. IDs are shortened to 8 characters; times are UTC.

| Context | Hook `session_id` (`source`) | `CLAUDE_CODE_SESSION_ID` | Handshake |
|---|---|---|---|
| New interactive session (control), 03:13 | `aa3f1f27` (`startup`) | Right | Right |
| `/clear` in that session, 03:32 | `8c6a3c61` (`clear`) | **Wrong** (kept `aa3f1f27`) | Right, newest of 2 records from the same client |
| `/resume` with the picker in that session, 03:33 | `aa3f1f27` (`resume`) | Right, but only because the tester picked the session the variable was stuck on | Right, newest of 3 |
| Headless `--resume <id>`, 03:24 | `aa3f1f27` (`resume`) | Right | Right |
| Headless `--continue`, 03:28 | `7111c4a8` (`resume`) | **Wrong** (`3af40305`) | Right |
| Two concurrent headless sessions, 03:24 | `16456349`, `7111c4a8` (`startup`) | Right, both | Right, both, each to its own |
| A `claude -p` started from another Claude session's shell, 03:23 | `aa3f1f27` (`resume`) | Wrong (`f4ef06e1`) | **Wrong** before the own-client rule; refused after it (see below) |

**Process chains.** Every hook ran as `node.exe` ← `bash.exe` ← `bash.exe` ← `claude.exe`; every MCP server was a direct child of `claude.exe`. So the hook's parent PID never equals the server's, and matching has to use the whole chain. Within one client, `/clear` and `/resume` kept the same `claude.exe` and MCP server (PID 10368 throughout).

**The `claude -p` case.** The first headless `--continue` ran from inside another Claude session, and its hook timed out before reading its chain. With no record from its own client, the first version matched an older record through the *outer* `claude.exe`, seven levels up, and bound to the wrong session. The own-client rule fixes that: such a server is now unbound, with the reason logged. Every `claude -p` got its own `SessionStart` and `session_id`, so the handshake does tell it apart, and an acknowledgement made from it is tagged with its own session, not the person's. Whether that session belongs to the person's run is still the adapter's decision ([T4-recovery.md](T4-recovery.md)). Being nested under another `claude.exe` is not a usable tell: here the person's own interactive session ran in a terminal hosted by the Claude desktop app, so it had `claude.exe` ancestors too. The `PreCompact`-started child from #5 wasn't rerun, since ECC was off.

**A `claude -p` started from inside the session.** Found in review of #103, not in these runs: Goutam reproduced it with the built hook and MCP server under a stand-in `claude` process on macOS. The child's hook chain passes through the parent session's `claude` on its way up, so the first own-client rule, which only asked that the server's client appear somewhere in the record's chain, let the child's newer record win. The parent session's next `spike_ack` was tagged with the child's session, reported as bound. Now a record counts only if the *nearest* `claude` above its hook is the server's own client. So the parent session keeps its own binding, and the child's MCP server binds to the child's session. A unit test covers both; a real client hasn't been rerun.

**Timing.** Reading the process list on Windows starts PowerShell. It took 0.5–1.7 s when the machine was quiet and 6.5–8.2 s while Claude Code was starting, with one timeout. Delivery doesn't wait for it, but `SessionStart` takes that much longer. A timeout, or a hook killed before it finishes, leaves a record with no chain. The first version of the server ignored such a record: at a client's first `SessionStart` that left it unbound, but after `/clear` or `/resume` it kept the session it had before, which is wrong and looks right. Now a record with no chain that is newer than the best match leaves the server unbound.

**Can the handshake be relied on?** For the spike, yes, in every context above, once the own-client rule is in. It can't be relied on:

- when the hook can't read its process chain in time. A record with no chain names no client, so it could belong to any session, and every MCP server that sees it as newer than its own record goes unbound until its client's next `SessionStart`. That is safe but useless, and it spreads to sessions that had nothing to do with the timeout. A product adapter needs a native process query instead of PowerShell;
- for deciding whether a session belongs to the person's run. It names the session, not its owner;
- against PID reuse. A record from a `claude.exe` that exited could match a new process with the same PID. Not observed, but not ruled out.

A model-supplied identifier still never binds on its own. An echoed nonce could only back the handshake up.
