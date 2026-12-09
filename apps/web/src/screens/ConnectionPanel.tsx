import { CAPABILITY_FLAGS } from '@consort/protocol';

import { usePageTitle } from '../app/Layout';
import { ResourceView } from '../components/Resource';
import { StatusLabel } from '../components/StatusLabel';
import { useResource } from '../data/context';
import type { ConnectionPanel, ConnectionView } from '../data/types';
import { CAPABILITY_STATE_TEXT, describeConnection } from '../status';

/**
 * What a connection binds and shares, shown before pairing (FIRST_RELEASE_SPEC §3).
 * Pairing approval, detach and revoke arrive in #31; this screen is read-only.
 */
export function ConnectionPanelScreen() {
  usePageTitle('Connection and setup');
  const panel = useResource((s) => s.connections(), 'connections');

  return (
    <ResourceView resource={panel}>
      {(value: ConnectionPanel) => (
        <>
          <h1>Connection and setup</h1>
          <p>
            Each connection binds one person’s agent and checkout to one work package in{' '}
            <strong>{value.project.name}</strong>. Naming a repository does not grant repository permission or
            project membership.
          </p>
          {value.connections.length === 0 ? (
            <p>No agents are connected yet. Connect the first one to start.</p>
          ) : (
            value.connections.map((c) => <ConnectionCard key={c.status.run_id} connection={c} />)
          )}
        </>
      )}
    </ResourceView>
  );
}

function ConnectionCard({ connection: c }: { connection: ConnectionView }) {
  const headingId = `${c.status.run_id}-heading`;
  return (
    <article className="card" aria-labelledby={headingId}>
      <h2 id={headingId}>
        {c.agent} <span className="muted">· {c.package_title}</span>
      </h2>
      <StatusLabel status={describeConnection(c.status)} />
      <dl className="summary-list">
        <div>
          <dt>Person</dt>
          <dd>{c.person.name}</dd>
        </div>
        <div>
          <dt>Repository and worktree</dt>
          <dd>
            <code>{c.repository}</code> · <code>{c.worktree}</code>
          </dd>
        </div>
        <div>
          <dt>Client and adapter</dt>
          <dd>
            {c.client_version} · {c.adapter_version}
          </dd>
        </div>
        <div>
          <dt>Shared with the room</dt>
          <dd>
            {c.sharing.join(', ')}. Full transcripts and source are not uploaded; messages you publish may
            still contain code.
          </dd>
        </div>
      </dl>
      <table className="capabilities">
        <caption>Client capabilities</caption>
        <thead>
          <tr>
            <th scope="col">Capability</th>
            <th scope="col">What is known</th>
            <th scope="col">Note</th>
          </tr>
        </thead>
        <tbody>
          {CAPABILITY_FLAGS.map((flag) => {
            const cap = c.capabilities[flag];
            return (
              <tr key={flag}>
                <th scope="row">
                  <code>{flag}</code>
                </th>
                <td>
                  <StatusLabel status={CAPABILITY_STATE_TEXT[cap.state]} />
                </td>
                <td>
                  {cap.state === 'disabled' && cap.reason}
                  {cap.state === 'documented' && cap.reference}
                  {cap.state === 'detected' && `Client ${cap.client_version}`}
                  {cap.state === 'verified' && `Test ${cap.test}, client ${cap.client_version}`}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </article>
  );
}
