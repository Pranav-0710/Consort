// Cloudflare's runtime lets one compound SELECT join at most 5 SELECTs, and Node's SQLite many more
// (#109). The test storage refuses a longer one in any query a test runs. This also covers the
// queries no test runs, by reading every string in the source.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { compoundTerms, MAX_COMPOUND_TERMS, memoryStorage } from './support/sqlite.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));

const union = (terms: number) => Array.from({ length: terms }, () => 'SELECT 1 AS n').join(' UNION ALL ');

/** Every string and template in a source file, with `?` where a template has an expression. */
function strings(path: string): { text: string; line: number }[] {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
  const found: { text: string; line: number }[] = [];
  const visit = (node: ts.Node): void => {
    const text = ts.isStringLiteralLike(node)
      ? node.text
      : ts.isTemplateExpression(node)
        ? [node.head.text, ...node.templateSpans.map((span) => span.literal.text)].join(' ? ')
        : undefined;
    if (text !== undefined) {
      found.push({ text, line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

describe("Cloudflare's limit on compound SELECTs", () => {
  it('no query in the source goes over it', () => {
    const files = readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
    const compound = files.flatMap((file) =>
      strings(join(SRC, file))
        .map(({ text, line }) => ({ query: `${file}:${line}`, terms: compoundTerms(text) }))
        .filter(({ terms }) => terms > 1),
    );
    // The alarm's query is one, so an empty list would mean the scan has stopped working.
    expect(compound).not.toEqual([]);
    expect(compound.filter(({ terms }) => terms > MAX_COMPOUND_TERMS)).toEqual([]);
  });

  it('the test storage runs a query at the limit and refuses one over it, as the runtime does', () => {
    const { sql } = memoryStorage();
    expect(sql.exec(union(5)).toArray()).toHaveLength(5);
    expect(() => sql.exec(union(6))).toThrow('too many terms in compound SELECT');
  });

  it('a nested compound SELECT counts on its own, and quoted text and comments not at all', () => {
    expect(compoundTerms('SELECT 1')).toBe(1);
    expect(compoundTerms(`SELECT n FROM (${union(4)}) UNION SELECT n FROM (${union(3)})`)).toBe(4);
    expect(compoundTerms('SELECT 1 union select 2 INTERSECT SELECT 3 EXCEPT SELECT 4')).toBe(4);
    expect(compoundTerms(`SELECT 'a UNION (' AS "UNION" /* UNION */ UNION SELECT 2 -- UNION`)).toBe(2);
  });
});
