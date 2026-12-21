import { EXTRA_LABELS, type FactRow } from '../status';
import { StatusLabel } from './StatusLabel';

/**
 * One row per fact: connection, updates received, checkout, delivery, context supplied,
 * acknowledgement, adoption, reported implementation and verification. There is deliberately
 * no summary row. Versions, receipts and IDs sit behind a disclosure on each row. A row whose
 * value may be behind (updates missing or still arriving) says so next to its label.
 */
export function StatusFacts({ caption, rows }: { caption: string; rows: readonly FactRow[] }) {
  return (
    <table className="status-facts">
      <caption>{caption}</caption>
      <thead>
        <tr>
          <th scope="col">Fact</th>
          <th scope="col">Status</th>
          <th scope="col">Next step</th>
          <th scope="col">Details</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.fact} data-fact={row.fact} data-current={row.current}>
            <th scope="row">{row.title}</th>
            <td>
              <StatusLabel status={row} />
              {!row.current && (
                <>
                  {' '}
                  <StatusLabel status={EXTRA_LABELS.notCurrent} tone="attention" />
                </>
              )}
            </td>
            <td>{row.nextAction}</td>
            <td>
              {row.details.length > 0 ? (
                <details>
                  <summary>Versions and IDs</summary>
                  <dl className="details-list">
                    {row.details.map((d) => (
                      <div key={d.term}>
                        <dt>{d.term}</dt>
                        <dd>
                          <code>{d.value}</code>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </details>
              ) : (
                <span className="muted">None</span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
