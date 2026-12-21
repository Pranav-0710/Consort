import { Link } from 'react-router';

import { usePageTitle } from '../app/Layout';
import { ROUTES } from '../app/routes';
import { ResourceView, Time } from '../components/Resource';
import { StatusLabel } from '../components/StatusLabel';
import { useNow, useResource } from '../data/context';
import type { AttentionItem, FeatureSummary, ProjectOverview } from '../data/types';
import { validateOverview } from '../data/validate';
import { describeAttention, describeConnection, nextObservationExpiry, verificationText } from '../status';

/** Needs your attention first, then active features (FIRST_RELEASE_SPEC §3). */
export function ProjectOverviewScreen() {
  usePageTitle('Project overview');
  const overview = useResource((s, listener) => s.overview(listener), 'overview', validateOverview);

  return (
    <ResourceView resource={overview}>
      {(value: ProjectOverview) => (
        <>
          <h1>{value.project.name}</h1>
          <section aria-labelledby="attention-heading">
            <h2 id="attention-heading">Needs your attention</h2>
            {value.attention.length === 0 ? (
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
              <p>Start one shared feature, then connect the first agent. A teammate can join later.</p>
            ) : (
              <ul className="card-list">
                {value.features.map((feature) => (
                  <FeatureCard key={feature.feature_id} feature={feature} />
                ))}
              </ul>
            )}
          </section>
        </>
      )}
    </ResourceView>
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

function FeatureCard({ feature }: { feature: FeatureSummary }) {
  const now = useNow((n) =>
    nextObservationExpiry(
      feature.agents.map((a) => a.status),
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
          <dt>People</dt>
          <dd>{feature.people.map((p) => p.name).join(', ')}</dd>
        </div>
        <div>
          <dt>Agents</dt>
          <dd>
            <ul className="inline-list">
              {feature.agents.map((a) => (
                <li key={a.status.run_id}>
                  {a.agent}: <StatusLabel status={describeConnection(a.status, now)} />
                </li>
              ))}
            </ul>
          </dd>
        </div>
        {feature.last_report && (
          <div>
            <dt>Last report</dt>
            <dd>
              {feature.last_report.by}: {feature.last_report.text} (<Time iso={feature.last_report.at} />)
            </dd>
          </div>
        )}
        <div>
          <dt>Open questions</dt>
          <dd>{feature.open_questions}</dd>
        </div>
        <div>
          <dt>Open reconciliations</dt>
          <dd>{feature.open_obligations}</dd>
        </div>
        <div>
          <dt>Evidence</dt>
          <dd>
            <ul className="inline-list">
              {feature.evidence.map((e) => (
                <li key={e.criterion_id}>
                  {e.criterion_id}: <StatusLabel status={verificationText(e)} />
                </li>
              ))}
            </ul>
          </dd>
        </div>
      </dl>
    </li>
  );
}
