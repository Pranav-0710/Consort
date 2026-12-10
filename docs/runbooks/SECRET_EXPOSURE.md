# Runbook: a secret was exposed

**Traces to:** rule H12, stress E08, issue #26.

Use this when a credential, key or private content may have reached somewhere it should not: a commit, room text, an agent's context, captured evidence, or a log. Work through the steps in order. Rotation comes before cleanup, because a copy may already exist somewhere you cannot purge.

Consort's credential check (`secret_detected`) catches common credential formats before a command is stored. It has false negatives, so assume it can miss one.

## 1. Contain

- Stop the spread. Ask the people involved not to copy, quote or forward the text, and to close sessions whose context holds it. An agent that has read a secret keeps it in that session's context, so starting a fresh session is part of containment.
- Note what was exposed, where, when, and who could see it. Write the kind of credential and where it was, never the value itself, in the incident note, issue or chat.

## 2. Revoke and rotate

Do this first for anything that grants access, even if you are not sure it was seen.

| What leaked | Revoke and rotate |
|---|---|
| A provider credential (Claude, ChatGPT) | Sign out and revoke it in the provider's own account settings. Consort never holds these, so there is nothing to rotate on the Consort side. |
| A GitHub token or OAuth client secret | Revoke it in GitHub's settings. For the OAuth app's client secret, generate a new one and update the Worker secret (#18 lists them). |
| A Consort session | Sign out everywhere, which revokes every session of that account and closes its web sockets (#19). |
| A Consort run or collector credential | Revoke the credential, which fences its connection, and pair again with a new device code (#21). |
| A pairing code | Cancel it, or let it expire: device codes expire (#21). If it was already used, revoke the credential it issued, as in the row above. |
| A Worker secret or signing key | Replace it with `wrangler secret put` in each environment, then redeploy. If it signs sessions, raise the session epoch so every existing session is refused (#19). |
| Any other third-party key | Revoke it with its issuer and issue a new one. |

Rows that point to #18, #19 and #21 depend on those issues. Until they are merged, a maintainer with Cloudflare and GitHub access does the step by hand.

## 3. Purge

Remove every copy you can reach, after rotation.

- **A commit.** Remove the value from the branch's history before it is merged, and force-push only that branch, with the author's agreement. If it reached `main`, rotation is the fix: do not rewrite `main`. Never add the value to the gitleaks allowlist (see [Checks on every PR](../CONTRIBUTING.md#checks-on-every-pr)).
- **Room text, questions, answers or evidence.** These live in the project's coordinator storage and its event log. Redacting or deleting a stored record is the retention and deletion work in #73, and is not available yet. Until it is, a maintainer records the record IDs and the rotation, and the exposure is treated as permanent.
- **An agent's local context or transcript.** These are on the participant's machine, outside Consort. The participant deletes the session transcript in their own client.
- **The adapter's local store.** Inbox items are stored in the per-user data folder: `%LOCALAPPDATA%\Consort` on Windows, `~/Library/Application Support/Consort` on macOS, `$XDG_DATA_HOME/consort` on Linux, or `CONSORT_DATA_DIR` when it is set. Stop the daemon, delete the folder, and pair again.
  - The daemon refuses to queue a command or report that holds a recognised credential, so its outbox never stores one: the caller gets `secret_detected` with the kind and field, and `consort status` shows the same as its last error. A value the patterns do not recognise is still queued, and an entry queued by a build from before this check stays on disk until the coordinator refuses it. Either way, deleting the folder as above removes it.
- **Logs.** The coordinator and adapter log only allowlisted identifiers, codes and numbers, so a value should never reach them. If one did, delete the affected Workers Logs entries or let them age out, and open an issue: a value in a log is a bug in the logger's allowlist.
- **Spike captures.** Raw captures stay in the git-ignored `raw/` folders under `spike/`. Delete the affected files. Excerpts in `docs/capability/` must already have passed `npm run redact -w @consort/spike-harness`; if one did not, remove it from the branch as for a commit.

## 4. Verify and record

- Confirm the old credential is refused: try it once against the service that issued it.
- Search where it was exposed for any remaining copy, by its prefix or a fragment, never the full value.
- Record the incident in an issue: what leaked (the kind, not the value), where, the rotation done, what was purged, and what could not be. Link the issue from any PR that fixed the cause.
