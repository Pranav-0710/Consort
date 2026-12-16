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
| A fallback where the variable is absent | Not observed. The variable was never absent, so the runbook's trigger for trying one never fired. It was wrong instead, which is the case that needs one. | — |

## Limitations

- One OS, one client version, one tester.
- **ECC was active throughout.** Its hooks run beside the harness's, and the harness doesn't log what they add to the agent's context. So which session-start context the agent saw is only partly known.
- Steps 6 and 7 were headless, which isn't representative of interactive use. The interactive and headless `--continue` disagreed, so the difference matters.
- The `--resume` step was run once, picking the most recent session. Picking an older one wasn't tried.
- No fallback binding was tried. Both fallbacks from #5, the handshake file and the echoed nonce, are untested.

## Consequence for the product

**The adapter can't rely on `CLAUDE_CODE_SESSION_ID` in the MCP process.** It's right at a fresh start and in an interactive `--continue`. It's silently wrong after `/clear`, after `--resume` with the picker, and after a headless `--continue`, and stays wrong until the process restarts. A wrong value looks exactly like a right one.

- **The hook payload's `session_id` is the binding to trust.** It was right in every context observed.
- **The MCP side must learn its session from the hooks, not the environment.** #16 should record the variable as "present, not reliable". A follow-up should test a handshake that `SessionStart` writes and the MCP server reads at each tool call, in exactly the contexts that failed here: `/clear`, `--resume` and headless `--continue`. A handshake per folder can't tell two concurrent sessions apart. In this run each MCP server's `ppid` stayed fixed for its client process, so keying the handshake to the parent `claude` process is worth testing.
- **A model-supplied identifier must still never be the only binding,** as #5's notes require. Nothing here changes that.
- **An acknowledgement needs the run the hooks report.** One that arrives through an MCP server whose ID disagrees with the hooks must not move the run to "Current task acknowledged" (FIRST_RELEASE_SPEC §4); it stays at "Connected; task acknowledgement pending". The spike relay's `acked` observation carries no session ID at all, so the harness can't make this check yet.
- **Any `claude -p` in the checkout is a session of its own,** whether a person, a script or another plugin starts it. The adapter must not treat it as the person's run. See [T4-recovery.md](T4-recovery.md) for what it did with a pending item.
