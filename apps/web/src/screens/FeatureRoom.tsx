import { Link, useParams } from 'react-router';

import { usePageTitle } from '../app/Layout';
import { ROUTES } from '../app/routes';
import { ResourceView, Time } from '../components/Resource';
import { StatusFacts } from '../components/StatusFacts';
import { StatusLabel } from '../components/StatusLabel';
import { useNow, useResource } from '../data/context';
import type { FeatureRoom, PackageView } from '../data/types';
import { validateFeatureRoom } from '../data/validate';
import {
  describeQuestion,
  describeReconciliation,
  describeRunFacts,
  describeUncertainEffects,
  formatBundle,
  nextObservationExpiry,
  SPEC_LABELS,
} from '../status';

/** The shared feature room: outcome, work, conversation, decisions, handoffs, evidence (§3). */
export function FeatureRoomScreen() {
  const { featureId = '' } = useParams();
  const room = useResource(
    (s, listener) => s.featureRoom(featureId, listener),
    `room:${featureId}`,
    validateFeatureRoom,
  );
  usePageTitle(
    (room.state === 'ready' || room.state === 'stale') && room.value ? room.value.title : 'Feature room',
  );

  return (
    <ResourceView resource={room}>
      {(value: FeatureRoom | null) =>
        value === null ? (
          <>
            <h1>Feature room not found</h1>
            <p>
              No feature room with this ID is visible to you.{' '}
              <Link to={ROUTES.overview}>Back to the project overview</Link>
            </p>
          </>
        ) : (
          <Room room={value} />
        )
      }
    </ResourceView>
  );
}

function Room({ room }: { room: FeatureRoom }) {
  return (
    <>
      <h1>{room.title}</h1>

      <section aria-labelledby="outcome-heading">
        <h2 id="outcome-heading">Outcome</h2>
        <p>{room.goal}</p>
        <ul>
          {room.criteria.map((c) => (
            <li key={c.id}>
              <strong>{c.id}</strong> {c.text}
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="work-heading">
        <h2 id="work-heading">Work and agents</h2>
        {room.packages.map((p) => (
          <PackageSection key={p.package_id} pkg={p} />
        ))}
      </section>

      <section aria-labelledby="conversation-heading">
        <h2 id="conversation-heading">Conversation</h2>
        <ul className="card-list">
          {room.questions.map((q) => (
            <li key={q.question_id} className="card">
              <p>
                <strong>{q.from}</strong> asked <strong>{q.to}</strong> (<Time iso={q.asked_at} />)
              </p>
              <blockquote>{q.text}</blockquote>
              <StatusLabel status={describeQuestion(q.state)} />
              {q.answer !== undefined && <blockquote>{q.answer}</blockquote>}
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="decisions-heading">
        <h2 id="decisions-heading">Decisions</h2>
        {room.contracts.map((c) => {
          const current = c.revisions.find((r) => r.version === c.current_version);
          return (
            <div key={c.contract_id} className="card">
              <h3>{c.title}</h3>
              <p>
                Owner: {c.owner.name}. Current: {current?.label ?? `version ${c.current_version}`}.
              </p>
              <ol>
                {c.revisions.map((r) => (
                  <li key={r.version}>
                    <strong>{r.label}</strong> {r.summary}
                  </li>
                ))}
              </ol>
            </div>
          );
        })}
      </section>

      <section aria-labelledby="handoffs-heading">
        <h2 id="handoffs-heading">Handoffs</h2>
        <ul className="card-list">
          {room.handoffs.map((h) => (
            <li key={h.handoff_id} className="card">
              <h3>
                {h.label}: {h.title}
              </h3>
              <p>
                Published by {h.producer} (<Time iso={h.published_at} />)
                {h.replaces !== undefined && <>; replaces {h.replaces}</>}.
              </p>
              <details>
                <summary>Commit and assumptions</summary>
                <p>
                  <code>{h.commit}</code>
                </p>
                <ul>
                  {h.assumptions.map((a) => (
                    <li key={a}>{a}</li>
                  ))}
                </ul>
              </details>
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="evidence-heading">
        <h2 id="evidence-heading">Evidence</h2>
        <p className="muted">
          Each package’s verification row above shows its recorded checks. Checks never carry forward to new
          inputs.
        </p>
      </section>
    </>
  );
}

function PackageSection({ pkg }: { pkg: PackageView }) {
  const now = useNow((n) => (pkg.run ? nextObservationExpiry([pkg.run.status], n) : undefined));
  // Obligations belong to the task owner, so they show whether or not a run is connected.
  const reconciliation = describeReconciliation(pkg.open_obligations);
  const uncertain = pkg.run ? describeUncertainEffects(pkg.run.status) : undefined;
  return (
    <article className="card" aria-labelledby={`${pkg.package_id}-heading`}>
      <h3 id={`${pkg.package_id}-heading`}>
        {pkg.title} <span className="muted">· owned by {pkg.owner.name}</span>
      </h3>
      {pkg.last_report && (
        <p>
          Last reported: {pkg.last_report.text} (<Time iso={pkg.last_report.at} />)
        </p>
      )}
      {(reconciliation || uncertain) && (
        <p className="inline-list">
          {reconciliation && <StatusLabel status={reconciliation} tone="attention" />}
          {uncertain && <StatusLabel status={uncertain} tone="attention" />}
        </p>
      )}
      <details>
        <summary>Accepted versions</summary>
        <dl className="details-list">
          <div>
            <dt>Current target</dt>
            <dd>
              <code>{formatBundle(pkg.current)}</code>
            </dd>
          </div>
          <div>
            <dt>Task pins</dt>
            <dd>
              <code>{formatBundle(pkg.pinned)}</code>
            </dd>
          </div>
        </dl>
      </details>
      {pkg.run ? (
        <StatusFacts
          caption={`${pkg.run.agent}: what has been observed`}
          rows={describeRunFacts(pkg.run, pkg.current, now)}
        />
      ) : (
        <StatusLabel status={SPEC_LABELS.notConnected} />
      )}
    </article>
  );
}
