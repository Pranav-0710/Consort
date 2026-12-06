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
- **Unknown outcomes.** A timeout, a network failure or an unreadable answer gives `outcome_unknown`. Sending that intent again reads its receipt by the original request ID first. It resends only when the coordinator holds no outcome and the original window is still valid. While any outcome is unknown, `prepare` throws `OutcomeUnknownError`.
- **Final outcomes:**
  - `committed`
  - `rejected`
  - `conflict`: the request ID was already used with different content
  - `reconcile_required`: the window is invalid or expired, or the recovery epoch changed

  None of these is ever sent again. To try again, reconcile current state and prepare a new intent.
- **Transports.** `fetchTransport` authenticates with the browser's session cookie or a bearer credential. Everything above the transport is shared.

Following events from a cursor arrives with the event stream (#13).
