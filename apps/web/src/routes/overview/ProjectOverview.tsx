import { Link, useParams, useSearchParams } from 'react-router';

import { usePageTitle } from '../../app/Layout';
import { ROUTES } from '../../app/routes';
import { ResourceView, Time } from '../../components/Resource';
import { StatusLabel } from '../../components/StatusLabel';
import { useNow, useResource } from '../../data/context';
import type { AttentionItem, FeatureSummary, ProjectOverview } from '../../data/types';
import { validateOverview } from '../../data/validate';
import { describeAttention, describeConnection, nextObservationExpiry, verificationText } from '../../status';
import { filterFeatures, readFilter, type FeatureFilter } from './filter';
import { InviteMembers } from './InviteMembers';

const ROLE_NAMES = { reader: 'Reader', contributor: 'Contributor', admin: 'Admin' } as const;

/** Needs your attention first, then active features (FIRST_RELEASE_SPEC §3). */
export function ProjectOverviewScreen() {
  usePageTitle('Project overview');
  const { projectId = '' } = useParams();
  const overview = useResource(
    (s, listener) => s.overview(projectId, listener),
    `overview:${projectId}`,
    validateOverview,
  );
  const [params, setParams] = useSearchParams();
  const filter = readFilter(params.get('show'));
  const choose = (next: FeatureFilter) => setParams(next === 'all' ? {} : { show: next }, { replace: true });

  return (
    <ResourceView resource={overview}>
      {(value: ProjectOverview) => {
        const features = filterFeatures(value.features, filter, value.viewer.user_id);
        return (
          <>
            <h1>{value.project.name}</h1>
            <p className="muted">
              You are {value.viewer.name}, {ROLE_NAMES[value.viewer.role]}.
            </p>
            <section aria-labelledby="attention-heading">
              <h2 id="attention-heading">Needs your attention</h2>
              {value.attention === 'unavailable' ? (
                <p className="muted">
                  This list isn’t available yet. Each feature below shows its open questions, change requests
                  and reconciliations.
                </p>
              ) : value.attention.length === 0 ? (
                <p className="muted">Nothing needs you right now.</p>
              ) : (
                <ul className="card-list">
                  {value.attention.map((item, index) => (
                    <AttentionCard key={`${item.kind}-${index}`} item={item} features={value.features} />
                  ))}
                </ul>
              )}
            </section>
            <section aria-labelledby="features-heading">
              <h2 id="features-heading">Active features</h2>
              {value.features.length === 0 ? (
                <EmptyProject />
              ) : (
                <>
                  <fieldset className="filter">
                    <legend>Show</legend>
                    <label>
                      <input
                        type="radio"
                        name="show"
                        checked={filter === 'all'}
                        onChange={() => choose('all')}
                      />{' '}
                      All active features
                    </label>{' '}
                    <label>
                      <input
                        type="radio"
                        name="show"
                        checked={filter === 'owned'}
                        onChange={() => choose('owned')}
                      />{' '}
                      Owned by me
                    </label>
                  </fieldset>
                  {features.length === 0 ? (
                    <p className="muted">You don’t own any of these features or their packages.</p>
                  ) : (
                    <ul className="card-list">
                      {features.map((feature) => (
                        <FeatureCard key={feature.feature_id} feature={feature} />
                      ))}
                    </ul>
                  )}
                </>
              )}
            </section>
            {value.viewer.role === 'admin' && <InviteMembers projectId={value.project.project_id} />}
          </>
        );
      }}
    </ResourceView>
  );
}

/** FIRST_RELEASE_SPEC §3: one meaningful shared feature, then the first agent. */
function EmptyProject() {
  return (
    <div className="notice">
      <p>No features yet. Start with one meaningful shared feature, then connect the first agent to it.</p>
      <p>A teammate can join later with an invitation link.</p>
      <p>
        <Link to={ROUTES.connection}>Connect an agent</Link>
      </p>
    </div>
  );
}

function AttentionCard({ item, features }: { item: AttentionItem; features: readonly FeatureSummary[] }) {
  const status = describeAttention(item);
  const feature = features.find((f) => f.feature_id === item.feature_id);
  return (
    <li className="card">
      <StatusLabel status={status} tone="attention" />
      <p>
        {item.kind === 'question' && (
          <>
            {item.from} asked <Time iso={item.asked_at} />.{' '}
          </>
        )}
        {item.kind === 'evidence' && <>Criterion {item.criterion_id}. </>}
        {item.kind === 'reconciliation' && (
          <>
            {item.package_title} must reconcile with {item.contract_label}.{' '}
          </>
        )}
        {status.nextAction}
      </p>
      {feature && <Link to={ROUTES.featureRoom(feature.feature_id)}>Open room: {feature.title}</Link>}
    </li>
  );
}

/**
 * One feature. What was reported and what is unresolved come only from recorded reports and
 * records; presence sits in its own group and never feeds them. Nothing here is computed from
 * how long ago anything happened.
 */
function FeatureCard({ feature }: { feature: FeatureSummary }) {
  const now = useNow((n) =>
    nextObservationExpiry(
      feature.agents.flatMap((a) => (a.status === undefined ? [] : [a.status])),
      n,
    ),
  );
  return (
    <li className="card">
      <h3>
        <Link to={ROUTES.featureRoom(feature.feature_id)}>{feature.title}</Link>
      </h3>
      <p>{feature.goal}</p>
      <dl className="summary-list">
        <div>
          <dt>Responsible people</dt>
          <dd>{feature.people.map((p) => p.name).join(', ')}</dd>
        </div>
      </dl>
      <section aria-label={`Reported for ${feature.title}`} data-testid="reported">
        <h4>Reported</h4>
        <dl className="summary-list">
          <div>
            <dt>Last report</dt>
            <dd>
              {feature.last_report === undefined ? (
                'No report yet'
              ) : (
                <>
                  {feature.last_report.by !== undefined && <>{feature.last_report.by}: </>}
                  {feature.last_report.text ?? 'A report was published; open the room to read it.'} (
                  <Time iso={feature.last_report.at} />)
                </>
              )}
            </dd>
          </div>
          <div>
            <dt>Open questions</dt>
            <dd>{feature.open_questions}</dd>
          </div>
          <div>
            <dt>Open change requests</dt>
            <dd>{feature.open_change_requests}</dd>
          </div>
          <div>
            <dt>Open reconciliations</dt>
            <dd>{feature.open_obligations}</dd>
          </div>
          <div>
            <dt>Evidence</dt>
            <dd>
              {feature.evidence.length === 0 ? (
                'No evidence recorded yet'
              ) : (
                <ul className="inline-list">
                  {feature.evidence.map((e) => (
                    <li key={e.criterion_id}>
                      {e.criterion_id}: <StatusLabel status={verificationText(e)} />
                    </li>
                  ))}
                </ul>
              )}
            </dd>
          </div>
        </dl>
      </section>
      <section aria-label={`Presence for ${feature.title}`} data-testid="presence">
        <h4>Presence</h4>
        <p className="muted">Whether agents are connected now. This says nothing about progress.</p>
        {feature.agents.length === 0 ? (
          <p>No agents connected to this feature yet.</p>
        ) : (
          <ul className="inline-list">
            {feature.agents.map((a) => (
              <li key={a.run_id}>
                {a.agent}
                {a.status !== undefined && (
                  <>
                    : <StatusLabel status={describeConnection(a.status, now)} />
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </li>
  );
}
