import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router';

import { newRequestId } from '@consort/client';

import { usePageTitle } from '../../app/Layout';
import { ROUTES } from '../../app/routes';
import { ResourceView } from '../../components/Resource';
import { StatusLabel } from '../../components/StatusLabel';
import { useDataSource } from '../../data/context';
import type { AcceptAnswer, InvitationAnswer } from '../../data/source';
import { EXTRA_LABELS } from '../../status';
import { saveReturnTo } from '../auth/returnTo';
import { useSession } from '../auth/session';

type Step =
  | { readonly kind: 'idle' }
  | { readonly kind: 'accepting' }
  | { readonly kind: 'declined' }
  | { readonly kind: 'answered'; readonly answer: Exclude<AcceptAnswer, { state: 'accepted' }> };

const ROLE_NAMES = { reader: 'Reader', contributor: 'Contributor', admin: 'Admin' } as const;

/**
 * An invitation link: `/invite/:projectId#<token>`. The token stays in the fragment, so it never
 * reaches a server log or a Referer header; it goes to the coordinator only in a request body.
 */
export function InviteScreen() {
  usePageTitle('Invitation');
  const { projectId = '' } = useParams();
  const token = useLocation().hash.replace(/^#/, '');
  // Another link in the same tab may change only the fragment. Keyed by the link, its answer
  // and request ID start afresh instead of carrying over from the last link.
  return <InvitationLink key={`${projectId}#${token}`} projectId={projectId} token={token} />;
}

function InvitationLink({ projectId, token }: { readonly projectId: string; readonly token: string }) {
  const location = useLocation();
  const { account } = useDataSource();
  const session = useSession();
  const navigate = useNavigate();
  const [preview, setPreview] = useState<InvitationAnswer | undefined>();
  const [step, setStep] = useState<Step>({ kind: 'idle' });
  // One request ID for every attempt to accept this link, so a retry can never join twice.
  const requestId = useRef<string>(undefined);
  requestId.current ??= newRequestId();

  const signedIn = session.state === 'signed_in';
  useEffect(() => {
    if (!signedIn) return;
    let active = true;
    setPreview(undefined);
    void account.previewInvitation(projectId, token).then((answer) => active && setPreview(answer));
    return () => {
      active = false;
    };
  }, [account, projectId, token, signedIn]);

  if (session.state === 'loading' || session.state === 'unavailable') {
    return <ResourceView resource={session}>{() => null}</ResourceView>;
  }

  if (session.state === 'signed_out' || preview?.state === 'signed_out') {
    return (
      <>
        <h1>You’ve been invited to a Consort project</h1>
        <p>Sign in with GitHub to see who invited you and to accept or decline.</p>
        {account.signInUrl === undefined ? (
          <p className="muted">Sign-in isn’t available in this build: no coordinator is connected.</p>
        ) : (
          <p>
            <a
              className="button"
              href={account.signInUrl}
              onClick={() => saveReturnTo(`${location.pathname}${location.hash}`)}
            >
              Sign in with GitHub
            </a>
          </p>
        )}
      </>
    );
  }

  if (preview === undefined) return <ResourceView resource={{ state: 'loading' }}>{() => null}</ResourceView>;
  if (preview.state === 'unavailable') return <ResourceView resource={preview}>{() => null}</ResourceView>;
  if (preview.state === 'unusable') return <Unusable />;

  const accept = async () => {
    setStep({ kind: 'accepting' });
    const answer = await account.acceptInvitation(projectId, token, requestId.current ?? newRequestId());
    if (answer.state === 'accepted') void navigate(ROUTES.project(answer.project_id), { replace: true });
    else setStep({ kind: 'answered', answer });
  };

  const { project_name, role, inviter } = preview.preview;
  const answer = step.kind === 'answered' ? step.answer : undefined;
  if (answer?.state === 'unusable') return <Unusable />;

  return (
    <>
      <h1>Join {project_name}</h1>
      <dl className="summary-list">
        <div>
          <dt>Project</dt>
          <dd>{project_name}</dd>
        </div>
        <div>
          <dt>Invited by</dt>
          <dd>{inviter.login ?? 'A project admin (their GitHub login could not be read)'}</dd>
        </div>
        <div>
          <dt>Your role</dt>
          <dd>{ROLE_NAMES[role]}</dd>
        </div>
      </dl>

      {step.kind === 'declined' ? (
        <div role="status" className="notice">
          <p>
            You declined. Nothing was recorded, so the link still works until it expires if you change your
            mind.
          </p>
          <p>
            <Link to={ROUTES.home}>Go to your projects</Link>
          </p>
        </div>
      ) : (
        <>
          {answer !== undefined && <AcceptProblem answer={answer} projectId={projectId} />}
          {answer?.state !== 'already_a_member' && (
            <p className="actions">
              <button type="button" onClick={() => void accept()} disabled={step.kind === 'accepting'}>
                {answer?.state === 'unknown' ? 'Try accepting again' : 'Accept invitation'}
              </button>{' '}
              <button
                type="button"
                onClick={() => setStep({ kind: 'declined' })}
                disabled={step.kind === 'accepting'}
              >
                Decline
              </button>
            </p>
          )}
        </>
      )}
    </>
  );
}

function Unusable() {
  const status = EXTRA_LABELS.invitationUnusable;
  return (
    <>
      <h1>Invitation</h1>
      <div role="status" className="notice">
        <StatusLabel status={status} tone="attention" />
        <p>
          {status.meaning} {status.nextAction}
        </p>
      </div>
    </>
  );
}

function AcceptProblem({
  answer,
  projectId,
}: {
  answer: Exclude<AcceptAnswer, { state: 'accepted' | 'unusable' }>;
  projectId: string;
}) {
  switch (answer.state) {
    case 'already_a_member':
      return (
        <p role="status" className="notice">
          You are already a member of this project, so nothing changed.{' '}
          <Link to={ROUTES.project(projectId)}>Open the project</Link>
        </p>
      );
    case 'unknown':
      return (
        <p role="alert" className="notice">
          It isn’t known yet whether you joined: the answer didn’t arrive. Trying again is safe; it can’t make
          you join twice.
        </p>
      );
    case 'signed_out':
      return (
        <p role="alert" className="notice">
          Your session ended before you could join. Sign in again, then open the link again.
        </p>
      );
    case 'refused':
      return (
        <p role="alert" className="notice">
          {answer.error.message}
        </p>
      );
  }
}
