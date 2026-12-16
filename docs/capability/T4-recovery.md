# T4: Delivered context across clear, compaction, resume and relay outages

What was observed and nothing else. A result nobody saw is **Not observed**. The run, its environment and its procedure are in [session-binding.md](session-binding.md); this record covers what happened to the items.

- **Issue:** #5
- **Tested by:** Pranav-0710 (one tester, own Claude account)
- **Date:** 2026-12-15 and 2026-12-16
- **Question:** what happens to delivered and pending items across `/clear`, `/compact`, `--continue`, `--resume`, a second session and a relay outage, and which events should start a new context generation?

## How the harness delivers

The hook asks the relay for participant A's unacknowledged items and supplies any that this **session ID** hasn't been given yet, keyed by item ID and version (`id@vN`). Acknowledged items are never supplied again. Session IDs are shortened to 8 characters.

## Items

| Item | Sent (UTC) | What happened to it |
|---|---|---|
| Q1 `mxou2xax@v1` | 2026-12-15T15:05:40, before any session | Supplied at `SessionStart` of `5598038e` (15:23:09). Acknowledged through `spike_ack` at 15:25:50. Never supplied again. |
| Q2 `mxouykjp@v1` | 15:30:16 | Supplied 5 times, never acknowledged. See the next table. |
| Q3 `mxovwwnn@v1` | 15:56:58, two sessions running | Supplied at `UserPromptSubmit` to both: `15d11925` at 15:57:22 and `18e126c6` at 15:57:34. Both agents mentioned it unprompted. |
| Q4 `mxq3mv8r@v1` | 2026-12-16T12:20:53, just after the relay restarted | Supplied at `SessionStart` (`resume`) of `9b0fb13d` at 12:20:55, with Q2 and Q3. |

## Q2 through each context

| Time (UTC) | Context | Hook ID | Supplied? | Agent mentioned it? | Source |
|---|---|---|---|---|---|
| 15:31:04 | `/clear` | `18e126c6` | Yes, at `SessionStart` (`clear`) | Yes, unprompted, in both answers | hooks.jsonl, screen |
| 15:33:14 | Compaction's summary session | `3392f5c0` | Yes, at `SessionStart` (`startup`) | The summary it wrote doesn't mention Q2 or any pending item | hooks.jsonl (`Stop`, `last_assistant_message`) |
| 15:33:37 | `/compact`, main session | `18e126c6` | **No**: already supplied to this ID | No | hooks.jsonl, screen |
| 15:36:39 | `claude --continue` | `18e126c6` | **No**: same ID | No | hooks.jsonl, screen |
| 15:48:54 | `claude --resume` | `18e126c6` | **No**: same ID | No | hooks.jsonl, screen |
| 15:51:13 | Second session | `15d11925` | Yes, at `SessionStart` (`startup`) | Yes, unprompted | hooks.jsonl, screen |
| 12:20:10 | Headless, relay down | `9b0fb13d` | No: relay unreachable | — | errors.jsonl |
| 12:20:55 | Headless `--continue`, relay back | `9b0fb13d` | Yes, at `SessionStart` (`resume`) | Yes. The agent tried to acknowledge Q2–Q4, but the tools weren't allowed in headless mode. | hooks.jsonl, `-p` result |
| 12:21:21 | Headless `-p` | `2bde35d5` | Yes, at `SessionStart` (`startup`) | Not asked | hooks.jsonl |

### Excerpts

The summary session's prompt and model, from its hook payloads:

```
"source":"startup"  …  "prompt":"Below is a conversation log from a Claude Code coding session.\nCreate a summary …"
"model":"claude-haiku-5-5"
```

The relay outage. Each hook failed about 65 ms after it started, and nothing stalled; the headless run finished its edit in 21 s.

```
{"at":"2026-12-16T12:20:10.735Z","where":"hook","event":"SessionStart","delivered":false,"message":"fetch failed"}
{"at":"2026-12-16T12:20:14.390Z","where":"hook","event":"UserPromptSubmit","delivered":false,"message":"fetch failed"}
```

## Outcome

| Question | Outcome | Evidence |
|---|---|---|
| Is a pending item supplied after `/clear`? | Observed: yes, at `SessionStart` with `source=clear`, because the session ID changes | Q2 at 15:31:04 |
| Does an acknowledged item reappear after `/clear`? | Observed: no. Q1 was never supplied again, in any context. | Items table |
| Is a pending item supplied again after `/compact`? | Observed: **no**. The session ID doesn't change, so the hook treats it as already delivered. The summary had dropped it, so the agent lost it. | Q2 at 15:33:37 |
| After `--continue` and `--resume`? | Observed: no, for the same reason. The interactive session ID was `18e126c6` both times. | Q2 at 15:36:39 and 15:48:54 |
| Does a pending item reach a new session? | Observed: yes, every new session ID gets every unacknowledged item | Q2 at 15:51:13, 12:21:21 |
| Two concurrent sessions | Observed: a new item reaches both, at their next prompt | Q3 |
| Does compaction's summary session receive items? | Observed: yes, and the relay records that as `context_supplied` | Q2 at 15:33:14 |
| Relay down during work | Observed: hooks fail open in about 65 ms, with an error logged and nothing supplied. No stall and no visible error in headless mode. | Excerpt |
| Relay back up | Observed: the next `SessionStart` supplies everything that's pending, including the item sent while the client was idle | Q4 at 12:20:55 |
| Deduplication by item ID and version | Observed: no item was supplied twice to one session ID across 82 hook calls | hooks.jsonl |
| Automatic compaction | Not observed | — |
| Relay outage in an interactive session | Not observed. It was run headless only, so whether the terminal shows a hook error is unknown. | — |

## Limitations

- One OS, one client version, one tester.
- The relay outage and step 7 were headless. Headless mode doesn't show hook errors on screen, so the interactive experience of an outage wasn't seen.
- Only one manual `/compact`. Whether a summary ever keeps a pending item wasn't tested; one sample dropped it.
- The agents' "mentioned it unprompted" column is from the screen, with no count of how often an agent ignores a supplied item.

## Consequence for the product

**The session ID can't be the deduplication key.** Compaction, `--continue` and `--resume` keep the session ID while the agent's context changes, and in this run compaction dropped a pending item that was never supplied again. That is stress D04 happening, not a tabletop case.

**Proposal: these events start a new context generation (rule H07).**

1. Every `SessionStart`, whatever its `source`: `startup`, `clear`, `compact` and `resume`. Each is a point where the agent's context may differ from what it was given, and the hook sees all four.
2. A relay or adapter reconnect, for every run on that adapter. An item sent during the outage reached the run only at the next `SessionStart`.

**In each new generation:**

- **The current snapshot is supplied again,** including items already acknowledged, because `/clear` and compaction remove them from the agent's context. In this run Q1 was gone from the agent's view after `/clear` and was never supplied again.
- **Acknowledgements are recorded per generation.** An acknowledgement from an earlier generation shows as "Context supplied; response pending" (FIRST_RELEASE_SPEC §4) until the agent acknowledges again, never as "Current task acknowledged".
- **Delivery is deduplicated by run, context generation, item and version,** not by session ID.

**Two more things for #16 to decide:**

- **Compaction's summary session must not count as a delivery.** It fires the same hooks as a real start, `source=startup` included, and nothing in its `SessionStart` payload tells it apart. Its `UserPromptSubmit` carries the summary prompt and a different model. Until there's a reliable signal, the adapter should not mark an item supplied to a run on the strength of a session that never shows a human prompt.
- **Where restoration can't be confirmed, say so.** After a compaction, the product can see that a new generation started but not whether the summary kept the context. Rule H07's "context continuity unconfirmed" applies until the agent acknowledges in the new generation.
