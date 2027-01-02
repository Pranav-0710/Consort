# @consort/client

**Area:** Web experience (`web`), also used by tools. Reviewers are listed in [CODEOWNERS](../../.github/CODEOWNERS).

Typed coordinator client with stable request IDs, shared by the web app and the tools.

**May import:** `@consort/protocol`. ESLint enforces this (`eslint.config.mjs`).

## Commands

```ts
const client = new CoordinatorClient({
  transport: fetchTransport({ baseUrl, credentials: { kind: 'session' } }), // or { kind: 'bearer', token }
  projectId,
  principal: 'human',
});

const intent = client.prepare('change_request.accept', { change_request_id }, expectedVersions);
const outcome = await client.send(intent);
```

- **One intent, one request ID.** `prepare` creates the ID once. The first `send` freezes the command, with its window and epoch, as exact bytes. Every later `send` of that intent repeats those bytes or sends nothing. Nothing is retried automatically.
- **Unknown outcomes.** A timeout, a network failure or an unreadable answer gives `outcome_unknown`. Sending that intent again reads its receipt by the original request ID first. It resends only when the coordinator holds no outcome and the original window is still valid. While any outcome is unknown, even while it is being settled, `prepare` and the first `send` of any other intent throw `OutcomeUnknownError`.
- **The end of a window (#111).** Once less than one timeout is left in the original window, a resend might arrive too late, so nothing is resent. The first send could still arrive and commit, though, so the outcome stays `outcome_unknown` with reason `window_closing`, and `settles_at` says when to send again. At that point the receipt is read once more. Only if that read began after `settles_at` and finds nothing does the intent become `reconcile_required`.
- **The device clock.** `settles_at` is the window's `expires_at` plus `clockMarginMs`, 5 minutes by default, measured by the device clock. A clock running fast by less than the margin is handled. A clock running fast by more can make the outcome final while the first send could still commit, which is the limit of what is handled. A slow clock only makes the wait longer. By default the coordinator keeps a receipt for the window length plus a day after a commit, so the final read still finds a late commit.
- **A refused resend.** It settles the earlier send only if the coordinator recorded the refusal against the request ID, so the client reads the receipt again before calling it final. Sign-in, limit and availability refusals are never recorded, so they leave the outcome unknown.
- **Unknown outcomes live in memory.** Reloading the page forgets them. Keeping them across reloads is not part of #27.
- **A newer coordinator.** A refusal with a code this client doesn't know is `rejected` with `error.code` set to `unrecognised`. It is still final once the receipt confirms it. An answer the client can't read is `outcome_unknown` with reason `client_outdated`. In both cases a reload updates the client.
- **Final outcomes:**
  - `committed`
  - `rejected`
  - `conflict`: the request ID was already used with different content
  - `reconcile_required`: the window is invalid or expired, or the recovery epoch changed

  None of these is ever sent again. To try again, reconcile current state and prepare a new intent.
- **Transports.** `fetchTransport` authenticates with the browser's session cookie or a bearer credential. Everything above the transport is shared. With the session cookie, every request carries `X-Consort-Client: web`, which the coordinator requires on a cookie request that changes state.

## Event stream

```ts
const store = new MemoryStore(); // or your own durable StreamStore
const stream = new EventStream({
  transport, // the same fetchTransport
  projectId,
  principal: { kind: 'human', id: userId }, // or { kind: 'agent_run', id: runId } for a run's inbox
  store,
  onStatus: (status) => render(status),
});
void stream.start(); // resolves to the final status
```

- **Current means checked.** The stream catches up over HTTP, subscribes, then catches up once more before it reports `current`. No server frame announces that a subscription is up to date.
- **Gaps.** A frame that does not directly follow the last one makes the state `stale` first. The gap is then filled from replay, or replaced by a snapshot if the events are no longer kept. Only then is the state `current` again.
- **Quiet connections.** After 60 seconds without a frame, the client asks over HTTP whether it missed anything, because a dead connection can look like a quiet one.
- **Lost access.** When access or the session ends, the store is cleared before `access_removed` is reported. If clearing fails, `cleared` is false and the caller must delete the state itself.
- **Acknowledgements.** A cursor is acknowledged only after the store has saved what it covers. A `StreamStore` must save the state and its position together.
- **Cursors are opaque.** A saved position names the project and the person or run it belongs to. One that belongs to another is cleared, never sent.
- **Reconnecting.** It retries by itself, from the saved cursor. It stops for good on `access_removed` and `stopped`.
- **A newer coordinator.** A frame or reply that is well formed but not readable by this version stops the stream with `client_outdated`, so the page can ask for a reload instead of reconnecting forever.
- **Callbacks.** If `onStatus` or `onChange` throws, the stream stops with `callback_failed` and the error, and `onStatus` is told once more. `start()` rejects only on a bug in the client.

`MemoryStore` keeps record IDs and versions, because that is all a snapshot carries today. Pages that need record contents bring their own store.

With a bearer credential, the socket sends its header through the second argument of Node's built-in `WebSocket`. Browsers use the session cookie.
