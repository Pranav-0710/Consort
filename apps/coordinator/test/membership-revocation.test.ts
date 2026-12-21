// Removing a member calls the credential-revocation hook that pairing (#22) fills in, inside the
// removal's transaction. Its own file, because the hook is replaced for the whole module graph.
import { describe, expect, it, vi } from 'vitest';

const revoked = vi.hoisted(() => [] as string[]);
vi.mock('../src/membership/store.js', async (original) => ({
  ...(await original<typeof import('../src/membership/store.js')>()),
  revokeMemberCredentials: (_sql: unknown, userId: string) => void revoked.push(userId),
}));

const { ANA, BEN, CAL, projectId, world } = await import('./support/projects.js');

describe('removal and credentials', () => {
  it('removing a member calls the #22 revocation hook for them, and a role change does not', () => {
    const w = world();
    const p = w.create(projectId(1), ANA);
    w.join(p, ANA, BEN, 'contributor');
    w.join(p, ANA, CAL, 'contributor');
    expect(w.send(p, ANA, 'member.set_role', { user_id: CAL.user_id, role: 'reader' })).toMatchObject({
      ok: true,
    });
    expect(revoked).toEqual([]);
    expect(w.send(p, ANA, 'member.remove', { user_id: BEN.user_id, reason: 'left' })).toMatchObject({
      ok: true,
    });
    expect(revoked).toEqual([BEN.user_id]);
  });
});
