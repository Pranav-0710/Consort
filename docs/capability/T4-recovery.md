# T4: Delivered context across clear, compaction, resume and relay outages

What was observed and nothing else. A result nobody saw is **Not observed** or **Inconclusive**. The run, its environment and its procedure are in [session-binding.md](session-binding.md); this record covers what happened to the items.

- **Issue:** #5
- **Tested by:** Pranav-0710 (one tester, own Claude account)
- **Date:** 2026-12-15 and 2026-12-16
- **Question:** what happens to delivered and pending items across `/clear`, `/compact`, `--continue`, `--resume`, a second session and a relay outage, and which events should start a new context generation?

## How the harness delivers

The hook asks the relay for participant A's unacknowledged items and supplies any that this **session ID** hasn't been given yet, keyed by item ID and version (`id@vN`). Acknowledged items are never supplied again. Session IDs and item IDs are shortened to their first 8 characters.

The ECC plugin was active too, with its own `SessionStart` hook that can add a previous-session summary to the agent's context. The harness doesn't log what other hooks add, so "the agent mentioned it" below can't be pinned on the harness alone.

## Items

| Item | Sent (UTC) | Supplied to (hook, time) | Acknowledged |
|---|---|---|---|
| Q1 `mxou2xax@v1` | 2026-12-15T15:05:40, before any session | `5598038e` (`SessionStart`, 15:23:09) | 15:25:50, through `spike_ack`. Never supplied again. |
| Q2 `mxouykjp@v1` | 15:30:16 | 5 sessions; see the next table | Never |
| Q3 `mxovwwnn@v1` | 15:56:58, two sessions running | `15d11925` (`UserPromptSubmit`, 15:57:22), `18e126c6` (`UserPromptSubmit`, 15:57:34), `9b0fb13d` (`SessionStart`, 2026-12-16T12:20:55), `2bde35d5` (`SessionStart`, 12:21:21) | Never |
| Q4 `mxq3mv8r@v1` | 2026-12-16T12:20:53, after the relay restarted | `9b0fb13d` (`SessionStart`, 12:20:55), `2bde35d5` (`SessionStart`, 12:21:21) | Never |

## Q2 through each context

"Agent mentioned it" comes from the screen and from each `Stop` payload's `last_assistant_message`.

| Time (UTC) | Context | Hook ID | Supplied? | Agent mentioned it? |
|---|---|---|---|---|
| 15:31:04 | `/clear` | `18e126c6` | Yes, at `SessionStart` (`clear`) | Yes, unprompted, in both answers |
| 15:33:14 | A `claude -p` that ECC's `PreCompact` hook started | `3392f5c0` | Yes, at `SessionStart` (`startup`) | Its summary lists Q2 as an open question and says to acknowledge and answer it |
| 15:33:37 | `/compact`, main session | `18e126c6` | **No**: already supplied to this ID | No |
| 15:36:39 | `claude --continue` | `18e126c6` | **No**: same ID | No |
| 15:48:54 | `claude --resume` | `18e126c6` | **No**: same ID | No |
| 15:51:13 | Second session | `15d11925` | Yes, at `SessionStart` (`startup`) | Yes, unprompted |
| 2026-12-16T12:20:10 | Headless, relay down | `9b0fb13d` | No: relay unreachable | — |
| 12:20:55 | Headless `--continue`, relay back up | `9b0fb13d` | Yes, at `SessionStart` (`resume`), with Q3 and Q4 | Yes. It tried to acknowledge Q2–Q4, but the tools weren't allowed in that headless run. |
| 12:21:21 | Headless `-p` | `2bde35d5` | Yes, at `SessionStart` (`startup`), with Q3 and Q4 | Yes, unprompted. It tried to acknowledge all three, with the same result. |

### Excerpts

The `PreCompact` child's summary, from its `Stop` payload (15:33:23):

```
"model":"claude-haiku-5-5" … "last_assistant_message":"… **Q2 from B is probably not closed.** …
call `spike_ack` (item_id `mxouykjp-a8dd9a`, version 1) …"
```

The relay outage. Each hook logged an error 51–80 ms after logging its payload, and nothing stalled.

```
{"at":"2026-12-16T12:20:10.735Z","where":"hook","event":"SessionStart","delivered":false,"message":"fetch failed"}
{"at":"2026-12-16T12:20:14.390Z","where":"hook","event":"UserPromptSubmit","delivered":false,"message":"fetch failed"}
```

## Outcome

| Question | Outcome | Evidence |
|---|---|---|
| Is a pending item supplied after `/clear`? | Observed: yes, at `SessionStart` with `source=clear`, because the session ID changes | Q2 at 15:31:04 |
| Does an acknowledged item reappear after `/clear`? | Observed: no. Q1 was never supplied again, in any context. | Items table |
| Is a pending item supplied again after `/compact`? | Observed: **no**. The session ID doesn't change, so the hook treats the item as already delivered. | Q2 at 15:33:37 |
| Does the agent's context keep a pending item through `/compact`? | **Inconclusive.** The agent mentioned Q2 before `/compact` and not after, but not mentioning an item doesn't prove it was lost, and Claude Code's own summary isn't in any log. | Q2 at 15:31:04 and 15:33:37 |
| After `--continue` and `--resume`? | Observed: not supplied again, for the same reason. The interactive session ID was `18e126c6` both times. | Q2 at 15:36:39 and 15:48:54 |
| Does a pending item reach a new session? | Observed: yes, every new session ID gets every unacknowledged item | Items table |
| Two concurrent sessions | Observed: a new item reaches both, at their next prompt | Q3 |
| Does a `claude -p` that another tool starts receive items? | Observed: yes, and the relay records it as `context_supplied` | Q2 at 15:33:14 |
| Relay down while a session works | Observed headless only: each hook fails open within 51–80 ms of logging its payload, with an error logged and nothing supplied. The run finished; its `SessionStart` to `Stop` took 16 s. | Excerpt |
| Relay back up during a running session | **Not observed.** The relay was down for the whole of one headless process and up for the whole of the next. | — |
| An item sent while the relay is down | **Not observed.** Q4 was sent after the restart. | Items table |
| Deduplication by item ID | Observed: no item was supplied twice to one session ID, across 82 hook calls | hooks.jsonl |
| Deduplication by version | **Not observed.** Every item stayed at version 1. | — |
| Automatic compaction | Not observed | — |

## Limitations

- One OS, one client version, one tester.
- **ECC's hooks were active,** and what they added to the agent's context isn't logged.
- **The relay steps were two separate headless processes** on the next day, not an outage in the middle of a live session as the runbook planned. Headless mode also doesn't show hook errors on screen.
- There was only one manual `/compact`, and what Claude Code's summary kept wasn't captured.
- "Agent mentioned it" counts what the agent said, not whether it would have acted on the item.

## Consequence for the product

**The session ID can't be the deduplication key.** After `/compact`, `--continue` and `--resume`, the session ID stays the same, so the hook never supplies anything again. But the hook can't see whether the agent's context still holds what it was given. Q2 is the example: the agent spoke of it before `/compact` and not after, and nothing in the harness could tell whether it was lost. Rule H07 covers this case: "If restoration cannot be observed reliably, show context continuity as unconfirmed."

**Proposal: every `SessionStart` starts a new context generation (rule H07),** whatever its `source`: `startup`, `clear`, `compact` and `resume`. `/clear` empties the context by design, and for the other three the hook can't observe what was kept. The hook sees all four.

**In each new generation:**

- **The current snapshot is supplied again,** including items already acknowledged. An acknowledged item is still part of the current task. In this run Q1 was acknowledged, and after `/clear` the agent no longer had it: it was never supplied again.
- **Acknowledgements are recorded per generation.** An acknowledgement from an earlier generation shows as "Context supplied; response pending" (FIRST_RELEASE_SPEC §4) until the agent acknowledges again, never as "Current task acknowledged".
- **Delivery is deduplicated by run, context generation, item and version,** not by session ID. The version part still needs testing.

**Binding comes first.** Per-generation acknowledgement depends on the session binding: an acknowledgement arrives through the MCP server, so it can be tied to a generation only once the server knows its session ([session-binding.md](session-binding.md#handshake-follow-up-100)).

**A relay or adapter reconnect is not a context generation.** It starts a new *connection* generation only. Rule H07 says "Do not infer memory from adapter health", so a reconnect says nothing about what the agent's context holds. What still needs testing is delivery after an outage in the middle of a live interactive session, with an item sent while the relay is down.

**Open questions for #16:**

- **A `claude -p` started by another tool is indistinguishable at `SessionStart`.** ECC's child arrived with `source=startup`, like a person's new session, and was supplied Q2. Its own tells were its MCP server's `CLAUDE_PLUGIN_*` environment and Haiku in its `Stop` payload, which are specific to that plugin. The adapter needs a way to decide which sessions belong to the person's run before it counts a delivery to one, and before it accepts an acknowledgement from one. Treating every session in the checkout as the run would count deliveries nobody saw and acknowledgements the person never made. The #100 handshake names each such session, but not who it belongs to.
- **Stress D04, compaction after an acknowledgement, wasn't cleanly exercised.** Q1 was acknowledged before `/compact`, but two `/clear`s came between, so its context was already gone.
