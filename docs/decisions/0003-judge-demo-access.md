# 0003: Limit how judges see the demo

- **Status:** Proposed. The event's rules on judge access are not confirmed yet (see "The event's rules" below).
- **Date:** 2027-01-01
- **Deciders:** not yet accepted
- **Issue:** #65

## Context

Judges have to see Consort working. The production design only gives access through a signed-in member's authority, with every request checked against current membership (`../planning/ROOM_AGENT_CONTRACT.md §4`, rules H06 and H12). This record settles how judges see the demo, before someone under deadline pressure builds a shortcut around that.

### The event's rules

**Not confirmed.** The event isn't named anywhere in the repo, and on 2027-01-01 no link to its rules had been found. So this record can't quote them yet.

- **What was observed:** `../planning/REASONING_AND_EVIDENCE.md §7` says an older source, the historical hackathon handoff, "mentions judge accessibility without an authentication barrier". It calls the source's details "inconsistent or tentative", and says no access scheme has been chosen.
- **What is assumed:** nothing. Whether judges must open the app themselves, and whether they may sign in to do so, are both open questions.

**To confirm before this record is accepted:** find the event's current rules, quote every passage on judge access or demo links with the date it was read, and answer these two questions:

1. Must judges be able to use the app themselves, or is a live or recorded presentation enough?
2. If they must use it themselves, may they sign in with GitHub, or must it open without signing in?

The decision below gives the answer for each case.

### What the coordinator allows today

These are checked against the code on `main` at 1dee33a:

- **Reads are open to every member, whatever their role.** They cover the overview, rooms, snapshot, events, the web event stream and the connections list. The connections list shows each paired device's name, such as a machine's hostname.
- **Every command needs `contributor` or `admin`.** The protocol's command catalogue gives no command to `reader`. A reader's adapter credentials act for nothing (`apps/coordinator/src/commands/membership.ts`).
- **Any signed-in GitHub user can create a project** (`POST /v1/projects`).
- **Environments:** the `demo` environment is its own Worker, with its own storage, OAuth app and secrets, separate from staging (`../runbooks/ENVIRONMENTS.md`). It hasn't been deployed yet.
- **Routes that need no sign-in:**
  - sign-in itself (`/auth/github/start`, `/auth/github/callback`);
  - device pairing start and poll (`POST .../pairings`, `POST .../pairings/poll`). They are rate-limited and grant nothing until a signed-in member approves the pairing.

## Decision

**No unauthenticated write or control endpoint will exist for judges, whatever the rules say.** Judge access adds no route that changes state or controls an agent. It also adds no route that shows project content without checking a credential on every request. "Without signing in" can at most mean a narrower credential, never no credential.

**Which option applies, by the answer to the two questions above:**

| Rules say | Option | Build work |
| --- | --- | --- |
| A presentation is enough | 1. Presenter screen only | None |
| Judges use it themselves, signing in is allowed | 3. Judges invited as `reader` members | One small follow-up, for revoking judges |
| Judges use it themselves, no sign-in | 2. Expiring read-only spectator link | A follow-up issue, and an amendment to this record before building |

**Until the rules are confirmed, plan for option 1.** It needs nothing built and removes nothing, and options 2 and 3 can be added later without undoing it.

### Option 1: presenter screen only

- **Exposes:** nothing new. Judges watch a team member's screen, live or recorded, signed in to the `demo` environment.
- **After the event:** nothing to revoke. The presenter signs out.
- **Tested by:** the demo rehearsal (#62, #63), which runs the walkthrough on `demo`.

### Option 3: judges invited as `reader` members

- **Exposes:** the same read routes every member has, for one demo project in the `demo` environment. It opens nothing new.
  - Judges need GitHub accounts, and accept an ordinary invitation link (#30).
  - The demo project must hold only demo content, because readers also see the connections list with its device names.
  - A judge can also create projects of their own in `demo`, like any signed-in user. They can't reach the team's.
- **After the event:** an admin removes each judge with `member.remove`. That closes their open event streams and refuses their next request (H06, stress E02 and E03). Unused invitations are revoked with `invitation.revoke`.
  - The web app has no members page yet. Until one exists, removal needs a command sent by a script or from the browser console. That's the follow-up.
- **Tested by:** the coordinator's existing tests, such as "a member removed while their browser is open gets not_a_member on the next command and their sockets close" (`apps/coordinator/test/membership.test.ts`). Add a rehearsal step: invite a test account as `reader`, check it can read but every command is refused, remove it, and check that its next read is refused and its stream closes.

### Option 2: expiring read-only spectator link

This needs building, so it is only outlined here. It would be amended into this record, with review, before any work starts.

- **Exposes:** one new read route, for example `GET /v1/spectate/:linkId/overview` and `.../rooms/:featureId`, for one project.
  - The link's secret travels in the URL fragment and in a request header, never in a path or query, the same way as invitation tokens (#30).
  - There are no command routes, command windows, receipts, event stream or connections list.
  - What it returns is a separate, reduced view. It is not a member's snapshot, so device names, user IDs and cursors never reach it.
- **After the event:** every link has an expiry, at most a few days. An admin can revoke it at once, and the next request is then refused. Revoking or expiring the link is checked on every request, not cached (H06).
- **Tested by:** route tests showing that:
  - every command, window, receipt and stream route refuses the link's credential;
  - a link for one project reads nothing of another's (stress E01);
  - an expired or revoked link is refused on its next request;
  - a cursor or ID copied from a member's view grants nothing (stress E04).

## Alternatives

- **A public, unauthenticated demo project.** Rejected: anyone with the address could read, and a shortcut that allows reading tends to grow into one that allows writing. This record rules out the second, and the first gives up the same authorization path H06 requires.
- **A shared team login for judges.** Rejected: nobody could tell judges' actions apart, and it can't be revoked for one person without revoking it for all.
- **Fixture data on a static page.** Rejected for showing the product: it would show data Consort never recorded, which the web app's rules forbid outside development. A recording of the real walkthrough (option 1) is the honest version.

## Consequences

- **Easier:** option 1 needs nothing built or deployed beyond the `demo` environment that already exists. No new route means no new authorization path to get wrong.
- **Harder:** if the rules require hands-on access without signing in, option 2 is real work, in coordinator routes and a web view, and it needs a review of this record before it starts.
- **Invariants:** no identity, authorization or recovery invariant is relaxed. Options 1 and 3 use the existing member path unchanged. Option 2 adds a narrower credential, and never an unchecked one.
- **Revisit** when the event's rules are read, or if judges need to act, not only watch. Acting would need a contributor account and its own decision.

### Follow-ups to file once an option is chosen

- **Option 3:** a members page in the web app, or a documented script, so an admin can remove judges and revoke unused invitations after the event.
- **Option 2:** the spectator link's coordinator routes and web view, after this record is amended.
- **Any option:** add the judge-access steps to the demo rehearsal (#62, #63) and the demo script (#66).

## Traces to

AC01; rules H06, H12; stress E01, E02, E03, E04; `../planning/REASONING_AND_EVIDENCE.md §7`. `../planning/TRACEABILITY.md` already lists #65 against each of these, so coverage doesn't move.
