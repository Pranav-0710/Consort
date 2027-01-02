// The project overview (#23): every feature room with its goal, owners, participating runs,
// last meaningful report and unresolved work, built from stored records at read time. Fields
// whose records later issues add (plans #33, questions #34, change requests #43,
// reconciliation #44) are empty or zero until then, because nothing of theirs is stored.
import type { Overview, RoomSummary } from '@consort/protocol';

import type { SqlPort } from '../db/sql.js';

import { packagesOf } from './room.js';

export function overview(sql: SqlPort, projectId: string): Overview {
  const features = sql
    .exec<{ feature_id: string; title: string; goal: string; responsible_owner: string }>(
      'SELECT feature_id, title, goal, responsible_owner FROM features ORDER BY created_at DESC, feature_id DESC',
    )
    .toArray();
  const rooms: RoomSummary[] = features.map((feature) => ({
    feature_id: feature.feature_id,
    title: feature.title,
    goal: feature.goal,
    responsible_owner_id: feature.responsible_owner,
    packages: packagesOf(sql, feature.feature_id).map((row) => ({
      package_id: row.package_id,
      title: row.title,
      owner_id: row.owner_user_id,
    })),
    participating_run_ids: sql
      .exec<{ run_id: string }>(
        `SELECT r.run_id FROM runs r JOIN packages p ON p.package_id = r.package_id
         WHERE p.feature_id = ? AND r.state = 'active' ORDER BY r.registered_at, r.run_id`,
        feature.feature_id,
      )
      .toArray()
      .map((run) => run.run_id),
    last_report_at: sql
      .exec<{ at: string | null }>(
        `SELECT max(a.acknowledged_at) AS at FROM acknowledgements a JOIN runs r ON r.run_id = a.run_id
         JOIN packages p ON p.package_id = r.package_id WHERE p.feature_id = ?`,
        feature.feature_id,
      )
      .one().at,
    unresolved: { questions: 0, change_requests: 0, reconciliations: 0 },
  }));
  return { project_id: projectId, rooms };
}
