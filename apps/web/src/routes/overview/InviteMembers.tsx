import { useState, type FormEvent } from 'react';

import { ROLES, type Role } from '@consort/protocol';

import { ROUTES } from '../../app/routes';
import { Time } from '../../components/Resource';
import { useDataSource } from '../../data/context';
import type { CreateInvitationAnswer, InvitationRequest } from '../../data/source';

const ROLE_NAMES = { reader: 'Reader', contributor: 'Contributor', admin: 'Admin' } as const;

type State =
  | { readonly kind: 'idle' }
  | { readonly kind: 'sending'; readonly request: InvitationRequest }
  | {
      readonly kind: 'answered';
      readonly request: InvitationRequest;
      readonly answer: CreateInvitationAnswer;
    };

/**
 * Creates an invitation link for admins. The coordinator decides who may invite; this form is
 * shown to admins only so nobody is offered an action that will be refused.
 */
export function InviteMembers({ projectId }: { projectId: string }) {
  const { account } = useDataSource();
  const [role, setRole] = useState<Role>('contributor');
  const [state, setState] = useState<State>({ kind: 'idle' });
  const [copied, setCopied] = useState<'no' | 'yes' | 'failed'>('no');

  const send = async (request: InvitationRequest) => {
    setState({ kind: 'sending', request });
    setCopied('no');
    setState({ kind: 'answered', request, answer: await request.send() });
  };

  const create = (event: FormEvent) => {
    event.preventDefault();
    void send(account.inviteMember(projectId, role));
  };

  const answer = state.kind === 'answered' ? state.answer : undefined;
  const link =
    answer?.state === 'created'
      ? `${window.location.origin}${ROUTES.invite(projectId, answer.token)}`
      : undefined;

  const copy = async () => {
    if (link === undefined) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied('yes');
    } catch {
      setCopied('failed');
    }
  };

  return (
    <section aria-labelledby="invite-heading">
      <h2 id="invite-heading">Invite a teammate</h2>
      <form onSubmit={create} className="inline-form">
        <label>
          Role{' '}
          <select value={role} onChange={(e) => setRole(e.target.value as Role)}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {ROLE_NAMES[r]}
              </option>
            ))}
          </select>
        </label>{' '}
        <button type="submit" disabled={state.kind === 'sending' || answer?.state === 'unknown'}>
          Create invitation link
        </button>
      </form>

      {answer?.state === 'created' && link !== undefined && (
        <div role="status" className="notice">
          <p>
            Invitation link for a {ROLE_NAMES[answer.role]}, valid until <Time iso={answer.expires_at} />. It
            is shown only now: copy it and send it to your teammate.
          </p>
          <p>
            <input
              aria-label="Invitation link"
              readOnly
              value={link}
              size={60}
              onFocus={(e) => e.target.select()}
            />{' '}
            <button type="button" onClick={() => void copy()}>
              Copy link
            </button>
          </p>
          {copied === 'yes' && <p>Copied.</p>}
          {copied === 'failed' && <p>Couldn’t copy automatically. Select the link and copy it by hand.</p>}
        </div>
      )}
      {answer?.state === 'created_link_lost' && (
        <p role="alert" className="notice">
          The invitation was created, but its link can only be shown once and that answer was lost. Create
          another invitation.
        </p>
      )}
      {answer?.state === 'unknown' && state.kind === 'answered' && (
        <div role="alert" className="notice">
          <p>It isn’t known yet whether the invitation was created: the answer didn’t arrive.</p>
          <button type="button" onClick={() => void send(state.request)}>
            Check again
          </button>
        </div>
      )}
      {answer?.state === 'refused' && (
        <p role="alert" className="notice">
          No invitation was created. {answer.message}
        </p>
      )}
    </section>
  );
}
