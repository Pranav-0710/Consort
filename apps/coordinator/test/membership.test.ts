// Membership and invitations in the project's own storage (#20): the project coordinator is the
// only authority on who is a member, and every change goes through one transaction.
import { INVITATION_TOKEN } from '@consort/protocol';
import { describe, expect, it } from 'vitest';

import { INDEX_RETRY_MS, INVITATION_LIFETIME_MS, invitationTokenHash } from '../src/membership/store.js';
import { CLOSE_CODES } from '../src/ws/subscriptions.js';

import { requestId } from './support/harness.js';
import { ANA, BEN, CAL, projectId, world } from './support/projects.js';
import { connect, hello, identityOf } from './support/sockets.js';
import { snapshot } from './support/sqlite.js';

const A = projectId(1);
const B = projectId(2);

/** Every text value stored anywhere in the project. */
function storedText(db: { prepare(sql: string): { all(): unknown[] } }): string {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  return tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM "${t.name}"`).all())).join('\n');
}

describe('creation makes the creator an admin', () => {
  it('the creator is an active admin and the project summary shows their role', () => {
    const w = world();
    const p = w.create(A, ANA);
    expect(p.core.summary(ANA)).toEqual({
      ok: true,
      value: { project_id: A, name: 'Checkout', repository_remote: 'acme/checkout', role: 'admin' },
    });
    expect(p.core.summary(BEN)).toMatchObject({ ok: false, error: { code: 'not_a_member' } });
  });

  it("a reader's work command is forbidden, and a contributor's is not", () => {
    // The issue names room.create, which the catalogue does not have yet; feature.create needs
    // the same minimum role.
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'reader');
    w.join(p, ANA, CAL, 'contributor');
    const payload = { title: 'Checkout', goal: 'Ship it' };
    expect(w.send(p, BEN, 'feature.create', payload)).toMatchObject({
      ok: false,
      error: { code: 'not_authorized', field: 'type' },
    });
    expect(w.send(p, CAL, 'feature.create', payload)).toMatchObject({ ok: true });
  });

  it('only an admin may invite or change membership', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'contributor');
    expect(w.send(p, BEN, 'invitation.create', { role: 'reader' })).toMatchObject({
      ok: false,
      error: { code: 'not_authorized' },
    });
    expect(w.send(p, BEN, 'member.remove', { user_id: ANA.user_id, reason: 'no' })).toMatchObject({
      ok: false,
      error: { code: 'not_authorized' },
    });
  });
});

describe('invitations', () => {
  it('the token is shown once to the inviter and only its hash is stored', () => {
    const w = world();
    const p = w.create(A, ANA);
    const request = requestId();
    const created = w.send(p, ANA, 'invitation.create', { role: 'reader', note: 'welcome' }, request);
    if (!created.ok) throw new Error(created.error.code);
    const token = (created.result as { token: string }).token;
    expect(token).toMatch(INVITATION_TOKEN);
    expect(storedText(p.storage.db)).not.toContain(token);
    // The receipt, and so a retry, does not carry it.
    const receipt = p.core.readReceipt(ANA, request);
    expect(JSON.stringify(receipt)).not.toContain(token);
    expect(receipt).toMatchObject({ ok: true, receipt: { status: 'committed' } });
  });

  it('a preview shows only the project name, the role and the inviter', () => {
    const w = world();
    const p = w.create(A, ANA);
    const token = w.invite(p, ANA, 'reader');
    expect(p.core.previewInvitation(invitationTokenHash(token))).toEqual({
      ok: true,
      value: { project_name: 'Checkout', role: 'reader', invited_by: ANA.user_id },
    });
  });

  it('accepting makes the person a member with the invitation role, and a retry returns the same answer', () => {
    const w = world();
    const p = w.create(A, ANA);
    const token = w.invite(p, ANA, 'reader');
    const request = requestId();
    expect(w.accept(p, BEN, token, request)).toEqual({
      ok: true,
      project_id: A,
      role: 'reader',
      replayed: false,
    });
    expect(w.accept(p, BEN, token, request)).toEqual({
      ok: true,
      project_id: A,
      role: 'reader',
      replayed: true,
    });
    expect(p.core.summary(BEN)).toMatchObject({ ok: true, value: { role: 'reader' } });
    const events = p.storage.db.prepare('SELECT type, record_id FROM events ORDER BY seq').all();
    expect(events).toEqual(
      expect.arrayContaining([
        { type: 'member.joined', record_id: BEN.user_id },
        expect.objectContaining({ type: 'invitation.accepted' }),
      ]),
    );
  });

  it('an accepted invitation cannot be reused', () => {
    const w = world();
    const p = w.create(A, ANA);
    const token = w.invite(p, ANA);
    expect(w.accept(p, BEN, token)).toMatchObject({ ok: true });
    const before = snapshot(p.storage.db);
    expect(w.accept(p, CAL, token)).toMatchObject({ ok: false, error: { code: 'invitation_invalid' } });
    expect(w.accept(p, BEN, token)).toMatchObject({ ok: false, error: { code: 'invitation_invalid' } });
    expect(snapshot(p.storage.db)).toEqual(before);
  });

  it('an expired or revoked invitation fails, for preview and acceptance alike', () => {
    const w = world();
    const p = w.create(A, ANA);
    const expiring = w.invite(p, ANA);
    const revoked = w.invite(p, ANA);
    const id = (
      p.storage.db.prepare('SELECT invitation_id FROM invitations ORDER BY created_at, rowid').all() as {
        invitation_id: string;
      }[]
    )[1]!.invitation_id;
    expect(w.send(p, ANA, 'invitation.revoke', { invitation_id: id })).toMatchObject({ ok: true });
    expect(w.accept(p, BEN, revoked)).toMatchObject({ ok: false, error: { code: 'invitation_invalid' } });
    expect(p.core.previewInvitation(invitationTokenHash(revoked))).toMatchObject({
      ok: false,
      error: { code: 'invitation_invalid' },
    });
    w.time.advance(INVITATION_LIFETIME_MS);
    expect(w.accept(p, BEN, expiring)).toMatchObject({ ok: false, error: { code: 'invitation_invalid' } });
    expect(p.core.previewInvitation(invitationTokenHash(expiring))).toMatchObject({
      ok: false,
      error: { code: 'invitation_invalid' },
    });
  });

  it('a token for project A fails on project B', () => {
    const w = world();
    const a = w.create(A, ANA);
    const b = w.create(B, ANA);
    const token = w.invite(a, ANA);
    expect(w.accept(b, BEN, token)).toMatchObject({ ok: false, error: { code: 'invitation_invalid' } });
    expect(w.accept(a, BEN, token)).toMatchObject({ ok: true });
  });

  it('a member cannot accept another invitation, and a revoked one cannot be revoked again', () => {
    const w = world();
    const p = w.create(A, ANA);
    expect(w.accept(p, ANA, w.invite(p, ANA))).toMatchObject({
      ok: false,
      error: { code: 'already_a_member' },
    });
    w.invite(p, ANA);
    const id = (
      p.storage.db.prepare('SELECT invitation_id FROM invitations LIMIT 1').get() as { invitation_id: string }
    ).invitation_id;
    expect(w.send(p, ANA, 'invitation.revoke', { invitation_id: id })).toMatchObject({ ok: true });
    expect(w.send(p, ANA, 'invitation.revoke', { invitation_id: id })).toMatchObject({
      ok: false,
      error: { code: 'invitation_invalid' },
    });
  });

  it('an unknown project creates nothing when an invitation is previewed or accepted there', () => {
    const w = world();
    const empty = w.project(B);
    const hash = invitationTokenHash(`consort_invite_${'a'.repeat(43)}`);
    const before = snapshot(empty.storage.db);
    expect(empty.core.previewInvitation(hash)).toMatchObject({
      ok: false,
      error: { code: 'project_not_found' },
    });
    expect(empty.core.acceptInvitation(BEN, { request_id: requestId(), token_hash: hash })).toMatchObject({
      ok: false,
      error: { code: 'project_not_found' },
    });
    expect(snapshot(empty.storage.db)).toEqual(before);
  });
});

describe('the last admin', () => {
  it('the last active admin cannot be removed or demoted without naming a replacement', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'contributor');
    // A refusal writes only its receipt.
    const standing = () => ({
      members: p.storage.db.prepare('SELECT * FROM members ORDER BY user_id').all(),
      meta: p.storage.db.prepare('SELECT membership_policy_version FROM meta').all(),
      events: p.storage.db.prepare('SELECT count(*) AS n FROM events').get(),
    });
    const before = standing();
    expect(w.send(p, ANA, 'member.remove', { user_id: ANA.user_id, reason: 'leaving' })).toMatchObject({
      ok: false,
      error: { code: 'last_admin' },
    });
    expect(w.send(p, ANA, 'member.set_role', { user_id: ANA.user_id, role: 'reader' })).toMatchObject({
      ok: false,
      error: { code: 'last_admin' },
    });
    expect(standing()).toEqual(before);

    expect(
      w.send(p, ANA, 'member.set_role', {
        user_id: ANA.user_id,
        role: 'reader',
        successor_user_id: BEN.user_id,
      }),
    ).toMatchObject({ ok: true });
    expect(p.core.summary(BEN)).toMatchObject({ ok: true, value: { role: 'admin' } });
    expect(p.core.summary(ANA)).toMatchObject({ ok: true, value: { role: 'reader' } });
  });

  it('a successor must be another active member', () => {
    const w = world();
    const p = w.create(A, ANA);
    const remove = (successor: string) =>
      w.send(p, ANA, 'member.remove', { user_id: ANA.user_id, reason: 'x', successor_user_id: successor });
    // Someone who was never a member is an unknown reference to the mutation path.
    expect(remove(CAL.user_id)).toMatchObject({
      ok: false,
      error: { code: 'unknown_reference', field: 'payload.successor_user_id' },
    });
    w.join(p, ANA, CAL, 'reader');
    w.send(p, ANA, 'member.remove', { user_id: CAL.user_id, reason: 'x' });
    expect(remove(CAL.user_id)).toMatchObject({
      ok: false,
      error: { code: 'not_a_member', field: 'payload.successor_user_id' },
    });
    expect(remove(ANA.user_id)).toMatchObject({ ok: false, error: { code: 'invalid_payload' } });
  });

  it('removing one admin while another remains needs no replacement', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'admin');
    expect(w.send(p, BEN, 'member.remove', { user_id: ANA.user_id, reason: 'handover' })).toMatchObject({
      ok: true,
    });
    expect(p.core.summary(ANA)).toMatchObject({ ok: false, error: { code: 'not_a_member' } });
  });
});

describe('an admin who stops being one', () => {
  /** Who created each invitation not yet accepted, and its state. */
  const states = (p: { storage: { db: { prepare(sql: string): { all(): unknown[] } } } }) =>
    p.storage.db
      .prepare(
        "SELECT invited_by, state FROM invitations WHERE state <> 'accepted' ORDER BY created_at, rowid",
      )
      .all();

  it('a removed admin cannot use an invitation they kept, from any account', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'admin');
    const kept = w.invite(p, BEN, 'admin');
    const other = w.invite(p, BEN, 'reader');
    const events = () =>
      (
        p.storage.db.prepare("SELECT count(*) AS n FROM events WHERE type = 'invitation.revoked'").get() as {
          n: number;
        }
      ).n;
    expect(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'left' })).toMatchObject({
      ok: true,
    });
    expect(events()).toBe(2);
    for (const token of [kept, other]) {
      expect(w.accept(p, BEN, token)).toMatchObject({ ok: false, error: { code: 'invitation_invalid' } });
      expect(w.accept(p, CAL, token)).toMatchObject({ ok: false, error: { code: 'invitation_invalid' } });
    }
    expect(p.core.summary(BEN)).toMatchObject({ ok: false, error: { code: 'not_a_member' } });
    expect(p.core.summary(CAL)).toMatchObject({ ok: false, error: { code: 'not_a_member' } });
  });

  it("a demoted admin's invitations are revoked, and nobody else's are", () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'admin');
    const bens = w.invite(p, BEN, 'admin');
    const anas = w.invite(p, ANA, 'reader');
    expect(w.send(p, ANA, 'member.set_role', { user_id: BEN.user_id, role: 'reader' })).toMatchObject({
      ok: true,
    });
    expect(states(p)).toEqual([
      { invited_by: BEN.user_id, state: 'revoked' },
      { invited_by: ANA.user_id, state: 'pending' },
    ]);
    expect(w.accept(p, CAL, bens)).toMatchObject({ ok: false, error: { code: 'invitation_invalid' } });
    expect(p.core.summary(BEN)).toMatchObject({ ok: true, value: { role: 'reader' } });
    expect(w.accept(p, CAL, anas)).toMatchObject({ ok: true });
  });

  it('a role change that keeps someone an admin, or a refused one, leaves their invitations', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'contributor');
    w.invite(p, ANA);
    expect(w.send(p, ANA, 'member.set_role', { user_id: ANA.user_id, role: 'admin' })).toMatchObject({
      ok: true,
      result: { changed: false },
    });
    // Ana is the last admin, so demoting her is refused, and the revocation rolls back with it.
    expect(w.send(p, ANA, 'member.set_role', { user_id: ANA.user_id, role: 'reader' })).toMatchObject({
      ok: false,
      error: { code: 'last_admin' },
    });
    expect(states(p)).toEqual([{ invited_by: ANA.user_id, state: 'pending' }]);
  });
});

describe('membership changes', () => {
  it('each change raises the policy version once, so a command naming the old one is refused', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'reader');
    const version = () =>
      (p.storage.db.prepare('SELECT membership_policy_version AS v FROM meta').get() as { v: number }).v;
    const start = version();
    expect(w.send(p, ANA, 'member.set_role', { user_id: BEN.user_id, role: 'contributor' })).toMatchObject({
      ok: true,
      result: { changed: true, membership_policy_version: start + 1 },
    });
    expect(version()).toBe(start + 1);
    // Members read the version from the snapshot, so nobody has to guess what to name.
    expect(p.core.snapshot(ANA)).toMatchObject({
      ok: true,
      value: { membership_policy_version: start + 1 },
    });
    // Setting the role it already has changes nothing.
    expect(w.send(p, ANA, 'member.set_role', { user_id: BEN.user_id, role: 'contributor' })).toMatchObject({
      ok: true,
      result: { changed: false },
    });
    expect(version()).toBe(start + 1);
  });

  it('a member removed while their browser is open gets not_a_member on the next command and their sockets close', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'contributor');
    const snap = p.core.snapshot(BEN);
    if (!snap.ok) throw new Error(snap.error.code);
    const socket = connect(p.core, p.host, BEN, 'ben-session');
    hello(p.core, socket, snap.value.cursor);
    const stays = connect(p.core, p.host, ANA, 'ana-session');
    const request = requestId();
    expect(w.send(p, BEN, 'feature.create', { title: 'T', goal: 'G' }, request)).toMatchObject({ ok: true });

    expect(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'left the team' })).toMatchObject({
      ok: true,
    });
    expect(socket.last()).toMatchObject({ kind: 'closing', reason: 'revoked', code: 'not_a_member' });
    expect(socket.closed).toEqual({ code: CLOSE_CODES.revoked, reason: 'revoked' });
    expect(stays.closed).toBeUndefined();

    const refused = { ok: false, error: { code: 'not_a_member' } };
    expect(w.send(p, BEN, 'feature.create', { title: 'T', goal: 'G' })).toMatchObject(refused);
    expect(p.core.issueCommandWindow(BEN)).toMatchObject(refused);
    expect(p.core.readReceipt(BEN, request)).toMatchObject(refused);
    expect(p.core.replay(BEN, snap.value.cursor)).toMatchObject(refused);
    expect(p.core.snapshot(BEN)).toMatchObject(refused);
    expect(p.core.summary(BEN)).toMatchObject(refused);
    expect(p.core.openSocket(identityOf(BEN, 'ben-session'))).toMatchObject(refused);
  });

  it('a removed member can be invited back, at a higher member version', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'reader');
    expect(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'x' })).toMatchObject({
      ok: true,
    });
    w.join(p, ANA, BEN, 'contributor');
    expect(p.core.summary(BEN)).toMatchObject({ ok: true, value: { role: 'contributor' } });
    expect(p.storage.db.prepare('SELECT version FROM records WHERE id = ?').get(BEN.user_id)).toEqual({
      version: 3,
    });
  });
});

describe('index updates', () => {
  it('every membership change queues the newest index update for that person', () => {
    const w = world();
    const p = w.create(A, ANA);
    const queued = () =>
      p.storage.db.prepare('SELECT user_id, membership_version, listed FROM index_updates').all();
    // The creator's index row was written by the Directory with the reservation.
    expect(queued()).toEqual([]);
    w.join(p, ANA, BEN, 'reader');
    expect(queued()).toEqual([{ user_id: BEN.user_id, membership_version: 1, listed: 1 }]);
    w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'x' });
    expect(queued()).toEqual([{ user_id: BEN.user_id, membership_version: 2, listed: 0 }]);
  });

  it('a failed index update does not undo or block the change, and is delivered later', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'reader');
    expect(w.deliver(p, true)).toBeDefined();
    // Still a member, and the update waits for its retry.
    expect(p.core.summary(BEN)).toMatchObject({ ok: true });
    expect(w.deliver(p)).toBeUndefined();
    w.time.advance(INDEX_RETRY_MS);
    expect(w.deliver(p)).toMatchObject({ project_id: A, updates: [{ user_id: BEN.user_id, listed: true }] });
    expect(p.storage.db.prepare('SELECT count(*) AS n FROM index_updates').get()).toEqual({ n: 0 });
    expect(
      w.dir.storage.db
        .prepare('SELECT project_id, listed FROM project_index WHERE user_id = ?')
        .all(BEN.user_id),
    ).toEqual([{ project_id: A, listed: 1 }]);
  });

  it('an update queued while an older one is being delivered is kept', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'reader');
    const batch = p.core.claimIndexUpdates();
    if (batch === undefined) throw new Error('nothing claimed');
    w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'x' });
    p.core.indexDelivered(batch);
    expect(p.storage.db.prepare('SELECT membership_version, listed FROM index_updates').all()).toEqual([
      { membership_version: 2, listed: 0 },
    ]);
  });

  it('failures are reported only once the oldest update is an hour old', () => {
    const w = world();
    const p = w.create(A, ANA);
    w.join(p, ANA, BEN, 'reader');
    w.deliver(p, true);
    expect(p.errors).toEqual([]);
    w.time.advance(60 * 60 * 1000);
    w.deliver(p, true);
    expect(p.errors).toHaveLength(1);
  });
});
