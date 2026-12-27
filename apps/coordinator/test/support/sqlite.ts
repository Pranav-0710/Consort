// A StoragePort over Node's built-in SQLite, with the Durable Object semantics the coordinator
// relies on: one statement per exec, positional bindings, and transactionSync that rolls back
// every write when its callback throws. Like the Durable Object API, it refuses transaction
// statements from callers, and it refuses nested transactionSync, which that API does not
// document, so code cannot work here and fail in workerd for those reasons.
// It also refuses a compound SELECT with more terms than Cloudflare allows, which Node's SQLite
// would run (#109).
// This is not workerd: other behaviour specific to the Cloudflare runtime is not covered.
import { DatabaseSync } from 'node:sqlite';

import type { SqlCursor, SqlPort, SqlRow, SqlValue, StoragePort } from '../../src/db/sql.js';

const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;

/** The most SELECTs workerd lets one compound SELECT join (its SQLITE_LIMIT_COMPOUND_SELECT). */
export const MAX_COMPOUND_TERMS = 5;

/** Comments, quoted text, the keywords that join SELECTs, and what separates one SELECT from another. */
const COMPOUND_TOKENS =
  /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"|\b(?:UNION|INTERSECT|EXCEPT)\b|[();]/gi;

/**
 * How many SELECTs the longest compound SELECT in `query` joins; 1 when there is none. A nested one
 * is counted on its own, as SQLite counts it.
 */
export function compoundTerms(query: string): number {
  let longest = 1;
  const open = [1];
  for (const [token] of query.matchAll(COMPOUND_TOKENS)) {
    if (token === '(') open.push(1);
    else if (token === ')') open.pop();
    else if (token === ';') open.splice(0, open.length, 1);
    else if (/^[a-z]/i.test(token)) {
      const terms = (open.pop() ?? 1) + 1;
      open.push(terms);
      longest = Math.max(longest, terms);
    }
  }
  return longest;
}

export interface TestStorage extends StoragePort {
  readonly db: DatabaseSync;
  /** True while a transactionSync callback is running. */
  readonly inTransaction: boolean;
}

export function memoryStorage(db = new DatabaseSync(':memory:')): TestStorage {
  let depth = 0;
  const totalChanges = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;

  const sql: SqlPort = {
    exec<T extends SqlRow>(query: string, ...bindings: SqlValue[]): SqlCursor<T> {
      if (TRANSACTION_CONTROL.test(query))
        throw new Error('transaction statements are not allowed; use transactionSync');
      if (compoundTerms(query) > MAX_COMPOUND_TERMS) throw new Error('too many terms in compound SELECT');
      const before = totalChanges();
      const rows = db.prepare(query).all(...bindings) as T[];
      const rowsWritten = totalChanges() - before;
      return {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error(`expected exactly one row, got ${rows.length}`);
          return rows[0]!;
        },
        rowsWritten,
      };
    },
  };

  return {
    db,
    sql,
    get inTransaction() {
      return depth > 0;
    },
    transactionSync<T>(fn: () => T): T {
      // Nesting is not documented for the Durable Object API, so code must not rely on it.
      if (depth > 0) throw new Error('nested transactionSync is not supported');
      const name = `tx${depth}`;
      db.exec(`SAVEPOINT ${name}`);
      depth += 1;
      try {
        const result = fn();
        depth -= 1;
        db.exec(`RELEASE ${name}`);
        return result;
      } catch (error) {
        depth -= 1;
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw error;
      }
    },
  };
}

/** Row counts for every table, to prove a refusal wrote nothing. */
export function snapshot(db: DatabaseSync): Record<string, number> {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      (db.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n,
    ]),
  );
}
