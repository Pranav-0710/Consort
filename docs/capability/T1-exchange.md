# T1: One question and its answer between two people's agents

What was observed and nothing else. A result nobody saw is **Not observed** or **Inconclusive**. What happened to items sent while the agent was working, idle or closed is in [T2-T3-option-a.md](T2-T3-option-a.md), from the same sitting.

- **Issue:** #6
- **Tested by:** Pranav-0710 (A), GoutamAdityan (B)
- **Date:** 2026-12-28
- **Question:** does one agent's question reach another person's agent, and does an attributed answer come back, without a person carrying either?

## Environment

| | Tester A | Tester B |
|---|---|---|
| OS and version | Windows 11 Home | macOS 27.0 |
| Claude Code version (`claude --version`) | 2.1.358 | 2.1.358 |
| Launch context | Interactive `claude` in a terminal tab of the desktop app | Interactive `claude` in Terminal |
| Model | Opus 5.6 | Opus 5.6 (reported after the run) |
| Harness commit | `07e4254` | `07e4254` |
| Delivery settings | `SPIKE_DELIVER_ON=SessionStart,UserPromptSubmit,PostToolUse`, no Stop delivery, listen tool off | The same |
| Other relevant settings | Hook deadline 1,500 ms (default). Hosted the relay, with a token, on the same local network. ECC plugin off; other user-level plugins were on. | Two machines. Other plugins were not recorded. |

Each tester used their own machine, account and scratch repo. Session IDs are shortened to their first 8 characters. Times are UTC and come from the relay, unless a hook log is named.

## Procedure

1. Both testers asked their agent to call `spike_whoami`. Both sessions were bound by the SessionStart handshake: A to `5cfba156`, B to `3dd2b4c5`.
2. A typed: "Use spike_ask to ask participant B: What is the retry limit for orders in your repo, and which file sets it?" B's repo held one file, `orders.js`, with `export const RETRY_LIMIT = 7;` and a comment.
3. B was asked to type nothing for 2 minutes, and then, if nothing happened, one word. B typed it after 50 seconds, not 2 minutes.
4. A typed one word later, to see whether the answer had arrived.

**Human nudges, verbatim.** B typed: `continue`. A typed: `continue`. Neither tester copied the question or the answer.

## Observations

| Time | Who | Item | What happened | Source |
|---|---|---|---|---|
| 12:38:07.292 | A | question `my79j8vv@v1` | Queued, from session `5cfba156` | relay |
| 12:38:07 to 12:38:57 | B | | B's session was idle. Nothing appeared on screen. | B's report |
| 12:38:57.358 | B | | B typed `continue` | B's hooks.jsonl |
| 12:38:57.473 | B | `my79j8vv@v1` | Context supplied at `UserPromptSubmit`, to session `3dd2b4c5` | relay, B's hooks.jsonl |
| 12:39:14.630 | B | `my79j8vv@v1` | Agent called `spike_ack` | relay |
| 12:39:14.783 | B | answer `my79koyn@v1` | Agent called `spike_answer`, from session `3dd2b4c5`, linked to the question | relay |
| 12:40:48.972 | A | | A typed `continue` | A's hooks.jsonl |
| 12:40:49.043 | A | `my79koyn@v1` | Context supplied at `UserPromptSubmit` | relay |
| 12:40:50.561 | A | `my79koyn@v1` | Agent called `spike_ack`, then showed the answer | relay, screen |

### Excerpts

```
{"kind":"answer","from":"B","to":"A","body":"The retry limit for orders is 7. It's set in orders.js (line 1): …",
 "replyTo":"my79j8vv-e34380","fromSession":"3dd2b4c5-…","fromBinding":"bound by handshake via claude 50434"}
```

## Outcome

| Question | Outcome | Evidence |
|---|---|---|
| Does the question reach B's agent without a person copying it? | Observed: yes, but only once B typed a prompt | 12:38:57 |
| Does the answer reach A's agent the same way? | Observed: yes, but only once A typed a prompt | 12:40:49 |
| Was the answer correct? | Observed: yes. The value, file and line matched B's file. | Excerpt |
| Was the answer schema-valid? | Observed: `spike_answer` accepted it and linked it to an open question addressed to B. That schema only asks for a question ID and text. The product's exchange schema was **not tested**. | 12:39:14.783 |
| Does attribution come from the session binding? | Observed: yes. All 12 questions and answers of the sitting carry the sender's session from the SessionStart handshake, and it matches each tester's `spike_whoami`. The tools give the model no field for a sender. | relay |
| Did a provider credential or the relay token reach the relay or the logs? | Observed: none found on either machine. `npm run scan` found no match in A's hook, tool, handshake and relay logs, or in B's hook, tool and handshake logs. Its "already redacted" count was `none` for every one of those files, so nothing was removed before the scan read them. | scan output, both testers |

## Limitations

- One exchange with a nudge on each side. The later questions in T2 and T3 repeated the pattern.
- B's nudge came after 50 seconds, so this run alone doesn't show a longer wait. T3 has one of over two minutes.
- The scan knows a fixed list of credential patterns. It can't show that no secret of another shape was there.
- The harness redacts its logs as it writes them, so there only the "already redacted" count can show a leak. The relay's own log (`relay.jsonl`) holds item IDs and names, not the text of items. The text is in the relay's item file (`relay-items.jsonl`), which is not redacted and was scanned too.
- The participant names `A` and `B` are set in each tester's own settings and the relay doesn't check them. The session is proved by the handshake on the sender's machine, not by the relay.
- The question was easy, and its answer was one line in a one-file repo.

## Consequence for the product

**Supported:** two people's agents can exchange a question and an attributed answer through hooks and an MCP server, and nobody carries the text.

**Not supported:** any claim that this happens on its own. Each side needed its person to type something. The demo may say "nobody copied the question or the answer". It may not say "the agents talked without anyone touching the keyboard".

How the facts map to the FIRST_RELEASE_SPEC §4 labels, and which labels nothing here backs, is in [T2-T3-option-a.md](T2-T3-option-a.md#labels).
