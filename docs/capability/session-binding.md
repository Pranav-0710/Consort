# T4: Binding the MCP server to the Claude session

What was observed in each context, and nothing else. A result nobody saw is **Not observed**. The recovery side of the same run is in [T4-recovery.md](T4-recovery.md).

- **Issue:** #5
- **Tested by:** Pranav-0710 (one tester, own Claude account)
- **Date:** 2026-12-15 and 2026-12-16
- **Question:** can the adapter's MCP server process and its hooks be tied to the same Claude session, and in which contexts does that hold?

## Environment

| | Tester A |
|---|---|
| OS and version | Windows 11 Home |
| Claude Code version (`claude --version`) | 2.1.347. An update installed just before the run, and the session was restarted onto it, so the whole run used one version. |
| Launch context | Interactive terminal (steps 1–5); headless `claude -p` started from a script (steps 6 and 7) |
| Model | Sonnet 5.5 in the main session. The compaction summary in step 3 ran on Haiku 5.5. |
| Harness commit | `d4ddd42` (last change to `spike/harness/src`), built and run from `main` at `c07919c` |
| Delivery settings | `SPIKE_DELIVER_ON=SessionStart,UserPromptSubmit,PostToolUse`, no Stop delivery, listen tool off |
| Other relevant settings | Hook deadline 1,500 ms (default). Relay on the same machine, `127.0.0.1:47300`. |

Session IDs are shortened to their first 8 characters. Paths and account details are left out.

## Procedure

The runbook's steps, in a scratch repo holding toy code, with participant A's hooks and the `consort-spike` MCP server registered for that folder only. Participant B was played by `send.mjs`.

1. New session, then `spike_whoami`, a neutral prompt and `spike_ack`.
2. `/clear`, then `spike_whoami` and a neutral prompt. Done twice: the first time no item was pending, by mistake. The second time Q2 was sent first.
3. `/compact`, then `spike_whoami` and a neutral prompt.
4. `/exit`, then `claude --continue`; `/exit`, then `claude --resume`, picking the same session from the list.
5. A second interactive session in the same folder, then `spike_whoami` in both, then Q3, then a neutral prompt in both.
6. Relay stopped, then a headless prompt that edits a file; relay restarted, Q4 sent, then `claude -p --continue`.
7. Headless `claude -p` calling `spike_whoami`.

There were no human nudges. Beyond the script, the tester's only actions were restarting into the updated client before step 1, and a first session started in the wrong folder, which logged nothing and is left out.

## Observations

"Hook ID" is `session_id` from the hook payload. "MCP ID" is `CLAUDE_CODE_SESSION_ID` as the MCP server process read it at startup. The variable was **present in every context**. The question was whether it was right.

| Time (UTC) | Context | Hook ID | MCP process | MCP ID | Match | SessionStart `source` |
|---|---|---|---|---|---|---|
| 2026-12-15T15:23:09 | New session | `5598038e` | new, pid 29528 | `5598038e` | Yes | `startup` |
| 15:27:51 | `/clear` (first) | `54bc5c1c` | same, pid 29528 | `5598038e` | **No** | `clear` |
| 15:31:04 | `/clear` (second) | `18e126c6` | same, pid 29528 | `5598038e` | **No** | `clear` |
| 15:33:14 | Compaction's summary session | `3392f5c0` | new, pid 14432 | `3392f5c0` | Yes | `startup` |
| 15:33:37 | `/compact`, main session | `18e126c6` | same, pid 29528 | `5598038e` | **No** (stale since the first `/clear`) | `compact` |
| 15:36:39 | `claude --continue` | `18e126c6` | new, pid 29456 | `18e126c6` | Yes | `resume` |
| 15:47:10 MCP, 15:48:54 hook | `claude --resume`, session picked from the list | `18e126c6` | new, pid 1260, started before the pick | `4417a1ad` | **No** | `resume` |
| 15:51:13 | Second concurrent session | `15d11925` | new, pid 17960 | `15d11925` | Yes | `startup` |
| 15:56:58 | Both sessions running | `18e126c6`, `15d11925` | pid 1260, pid 17960 | `4417a1ad`, `15d11925` | No, Yes | — |
| 2026-12-16T12:20:10 | Headless `-p` | `9b0fb13d` | new, pid 25148 | `9b0fb13d` | Yes | `startup` |
| 12:20:55 | Headless `-p --continue` | `9b0fb13d` | new, pid 10524 | `3315da89` | **No** | `resume` |
| 12:21:21 | Headless `-p` with `spike_whoami` | `2bde35d5` | new, pid 22932 | `2bde35d5` | Yes | `startup` |

### Excerpts

`spike_whoami` after the first `/clear`: the process and its ID are unchanged, while the hook reported `54bc5c1c`.

```
"pid": 29528, "ppid": 28576,
"claudeCodeSessionId": { "present": true, "value": "5598038e-…" }
```

`spike_whoami` after `claude --resume`. The hook reported `18e126c6`, and the ID below belongs to no saved transcript.

```
"pid": 1260, "ppid": 31136,
"claudeCodeSessionId": { "present": true, "value": "4417a1ad-…" }
```

## Outcome

| Question | Outcome | Evidence |
|---|---|---|
| Does `CLAUDE_CODE_SESSION_ID` reach the MCP process? | Observed: present in all 11 server starts | Observations, MCP process column |
| Does it equal the hook's `session_id` at a new session? | Observed: yes, interactive and headless | Rows at 15:23, 15:51, 12:20:10, 12:21 |
| Does it stay equal after `/clear`? | Observed: **no**. The hook gets a new ID; the MCP process is not restarted and keeps the old one. | Rows at 15:27, 15:31; first excerpt |
| After `/compact`? | Observed: the hook keeps its ID and the MCP process is not restarted, so the pair is only as right as it was before | Row at 15:33:37 |
| After `--continue`? | Observed: interactive **yes**, headless **no** | Rows at 15:36, 12:20:55 |
| After `--resume` with the picker? | Observed: **no**. The MCP process starts before the pick, with an ID no transcript has. | Row at 15:47; second excerpt |
| Two concurrent sessions in one checkout | Observed: each has its own MCP process and its own correct ID | Row at 15:51 |
| Does compaction start another session? | Observed: yes. A separate summary session fires `SessionStart` (`startup`) and the other hooks, and starts its own MCP process. | Row at 15:33:14 |
| IDE extension | Not observed. The tester doesn't use it. | — |
| Automatic compaction | Not observed. It didn't happen during the run. | — |
| A fallback where the variable is absent | Not observed. The variable was never absent, so the runbook's trigger for trying one never fired. It was wrong instead, which is the case that needs one. | — |

## Limitations

- One OS, one client version, one tester.
- Steps 6 and 7 were headless, which isn't representative of interactive use. The interactive and headless `--continue` disagreed, so the difference matters.
- The `--resume` step was run once, picking the most recent session. Picking an older one wasn't tried.
- No fallback binding was tried. The handshake file and the echoed nonce from #5 are both still untested.

## Consequence for the product

**The adapter can't rely on `CLAUDE_CODE_SESSION_ID` in the MCP process.** It is right at a fresh start and in an interactive `--continue`. It is silently wrong after `/clear`, after `--resume` with the picker, and after a headless `--continue`, and wrong from then on until the process restarts. A wrong value looks exactly like a right one.

- **The hook payload's `session_id` is the binding to trust.** It was right in every context observed, including the compaction summary's own session.
- **The MCP side must learn its session from the hooks, not the environment.** For example, `SessionStart` writes a handshake that the MCP server reads at each tool call, keyed by something the model can't supply. #16 should record the variable as "present, not reliable", and a follow-up should test a handshake in exactly the contexts that failed here: `/clear`, `--resume` and headless `--continue`.
- **A model-supplied identifier must still never be the only binding** (issue #5's notes, rule H12). Nothing here changes that.
- **Status:** "Connected; task acknowledgement pending" and "Current task acknowledged" (FIRST_RELEASE_SPEC §4) need the acknowledgement tied to the run the hooks report. An acknowledgement arriving through the MCP server with a stale session ID must not count for the current context. Until binding is fixed, a run whose MCP ID and hook ID disagree should show context continuity as unconfirmed (rule H07).
- **A session the user never sees can still fire hooks.** Compaction's summary session ran the same hooks and was handed a pending item. Delivery to it must not count as delivery to the user's run. See [T4-recovery.md](T4-recovery.md).
