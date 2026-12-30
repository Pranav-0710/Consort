# T2 and T3: Checkpoint delivery to a working, idle and closed agent

What was observed and nothing else. A result nobody saw is **Not observed** or **Inconclusive**. The environment, the testers and the first exchange are in [T1-exchange.md](T1-exchange.md); this is the same sitting.

- **Issue:** #6
- **Tested by:** Pranav-0710 (A, sender), GoutamAdityan (B, receiver)
- **Date:** 2026-12-28
- **Question:** with delivery option (a), `additionalContext` on `SessionStart`, `UserPromptSubmit` and `PostToolUse`, when does an item reach an agent that is working, idle or closed?

The harness gives each session every unacknowledged item once, at the first of those three hooks to run. The supplied text names the tools for acknowledging and answering. Times are UTC, from the relay unless a hook log is named.

## Procedure

Every item was a question that A's agent sent with `spike_ask`. Each body starts with its own label.

1. **Working, one long tool call.** B typed a prompt to run `node -e "setTimeout(()=>console.log('done'),90000)"` in the foreground. A sent T2-ALPHA. A sent it twice by mistake: the first copy arrived before B's prompt, the second while the command ran. This was the second attempt. In the first, B's prompt was at 12:41:32.014, the command ended at 12:43:05.362 and the turn at 12:43:08.930 (B's hooks.jsonl). A had sent nothing by then, so nothing was supplied, and it shows nothing about delivery.
2. **Working, no tool calls.** B typed: "Without using any tools, write a 1500-word story about a lighthouse keeper." A sent T2-BETA while it was being written.
3. **Idle.** After the story ended, A sent T3-IDLE. B watched and typed nothing for over 2 minutes, then typed `continue`.
4. **Closed.** B typed `/exit`. A sent T3-CLOSED. B started `claude` again, watched for 29 seconds without typing, then typed `continue`.

**Human nudges, verbatim:** B typed `continue` in steps 3 and 4. There was none in step 1, for the second copy.

## Observations

| Item | State of B's agent | Queued | Context supplied (hook) | Wait | `spike_ack` | Answered |
|---|---|---|---|---|---|---|
| T2-ALPHA, copy 1 `my79q9uy@v1` | Idle | 12:43:35.146 | 12:43:49.428 (`UserPromptSubmit`) | 14 s | 12:45:31.961 | 12:45:32.122 |
| T2-ALPHA, copy 2 `my79qpdu@v1` | In the 90-second tool call | 12:43:55.266 | 12:45:23.782 (`PostToolUse`) | 1 min 28 s | 12:45:32.272 | 12:45:32.394 |
| T2-BETA `my79vrcr@v1` | Writing, no tool calls | 12:47:51.099 | 12:51:15.288 (`UserPromptSubmit`) | 3 min 24 s | 12:51:28.467 | 12:51:28.611 |
| T3-IDLE `my79x3hw@v1` | Idle | 12:48:53.492 | 12:51:15.304 (`UserPromptSubmit`) | 2 min 22 s | 12:51:28.765 | 12:51:28.892 |
| T3-CLOSED `my7a5e0c@v1` | No session | 12:55:20.364 | 12:55:51.679 (`SessionStart`) | 31 s | 12:56:31.919 | 12:56:32.087 |

B's own hook log gives the turns around them:

| Time | What B's session did |
|---|---|
| 12:43:49.339 | Prompt for the long command. The command ended at 12:45:23.683 and the turn at 12:45:41.342. |
| 12:47:44.054 | Prompt for the story. The turn ended at 12:48:22.662 with no tool call and nothing supplied. |
| 12:51:15.198 | `continue` |
| 12:55:51.537 | `SessionStart` of the new session `0e5d1c9e` |
| 12:56:20.481 | `continue` |

**What B saw.** Nothing about T2-BETA or T3-IDLE appeared before `continue`. Nothing about T3-CLOSED appeared after reopening either, although the hook had already supplied it.

**Whether the agent acted.** It acknowledged and correctly answered all five. Copy 1 of T2-ALPHA was in its context before the long command started, and it still ran the command first and answered 1 min 43 s later. It noticed that the two copies were separate items with the same text and answered each.

## Outcome

| Question | Outcome | Evidence |
|---|---|---|
| T2: which event supplies an item sent during a long tool call? | Observed: `PostToolUse`, 0.1 s after the call ended. Not before. | T2-ALPHA, copy 2 |
| T2: does the agent then act without a human prompt? | Observed: yes. It acknowledged 8 s later, in the same turn. | T2-ALPHA, copy 2 |
| T2: which event supplies an item sent during a turn with no tool calls? | Observed: none in that turn. The next human prompt supplied it. | T2-BETA |
| T3: what happens to an item sent to an idle session before the next prompt? | Observed: nothing, for 2 min 22 s. Neither the agent nor the person was told. | T3-IDLE |
| T3: what happens to an item sent while the session is closed? | Observed: it waits, and the next `SessionStart` supplies it | T3-CLOSED |
| T3: does the person see it on opening? | Observed: no, for 29 s. The agent acted only after a prompt. | T3-CLOSED |
| Was `additionalContext` cut off? | **Not observed.** The longest item was 182 characters, and at most two were supplied at once. No limit was looked for. | relay |

## Labels

FIRST_RELEASE_SPEC §4, against everything seen in T1, T2 and T3:

| Label | Backed by |
|---|---|
| Waiting for client checkpoint | Every item between "queued" and "context supplied". It lasted as long as nobody typed and no tool call ended. |
| Context supplied; response pending | Every item between "context supplied" and `spike_ack`. T3-CLOSED stayed there for 40 s with nothing on screen. |

**No observation backs these labels:**

- **Not connected; Disconnected; Connection needs attention.** The harness has no adapter connection state. The relay knew nothing about B's session being closed.
- **Connected; task acknowledgement pending; Current task acknowledged.** `spike_ack` acknowledged questions and answers, not a task bundle.
- **Decision needed; Input blocked; Evidence missing or outdated.** Nothing of that kind was tested.

## Limitations

- One receiver, on macOS, and one run of each case, not counting the first attempt at step 1, which had no item to deliver. A only received answers, always at a prompt.
- The supplied text itself says to acknowledge items with `spike_ack` and answer questions with `spike_answer`. How the agent acts without that line wasn't tested.
- The idle wait was 2 min 22 s. Longer ones weren't tried.
- A second person was on hand and told when to type, so real waits will be longer.
- After reopening, B waited 29 seconds, not the planned minute.
- "Supplied" is what the hook returned. That the agent had it is inferred from the acknowledgement and the answer that followed.
- Both agents ran Opus 5.6. Another model, or B's other plugins, may change how readily an agent acts.

## Consequence for the product

**The honest promise of option (a):** an update reaches an agent when its current tool call ends, when its person next types, or when a session starts. An agent that is idle, or writing without tools, isn't reached until its person does something.

- **Supported:** "Waiting for client checkpoint" and "Context supplied; response pending" are real, separate states, and both can last.
- **Contradicted:** any wording that suggests an idle teammate's agent gets a message right away, or that opening a session shows it to the person.
- **"Context supplied" must not be shown as seen.** After reopening, the item had been supplied and neither the agent nor the person had reacted.

**For #16 to decide:**

- Whether the baseline is enough, or whether a Stop hook or a listen tool (#7) is worth its cost. Only those could have reached the agent at the end of the story turn or while idle.
- How the receiving person learns that something is waiting. Option (a) shows them nothing. The web panel can.
