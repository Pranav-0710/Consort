// ESLint flat config for the whole monorepo.
//
// Workspace boundaries are enforced here, by ESLint alone:
//   1. `no-restricted-imports` allows each workspace only the @consort/* packages it may
//      depend on, and bans Node built-ins, DOM globals and Cloudflare types in protocol.
//   2. `consort/no-cross-workspace-relative` (defined below) rejects relative imports that
//      reach into another workspace's files, which package-name rules cannot see.
//   3. `consort/no-dynamic-boundary-import` (defined below) applies rule 1's allowlist and
//      protocol's bans to `import()` and `import('…')` types, which rule 1 ignores (#85).
// The tests in test/boundaries.test.ts prove all three. See docs/CONTRIBUTING.md.
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import js from '@eslint/js';
import jsxA11y from 'eslint-plugin-jsx-a11y';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// Every workspace, the @consort packages it may import, and its runtime.
// Keep in sync with "workspaces" in package.json and the references in tsconfig.json.
export const WORKSPACES = {
  'packages/protocol': { allow: [], env: 'neutral' },
  'packages/client': { allow: ['protocol'], env: 'neutral' },
  'apps/coordinator': { allow: ['protocol'], env: 'workers' },
  'apps/web': { allow: ['protocol', 'client'], env: 'browser' },
  'packages/adapter-claude': { allow: ['protocol', 'client'], env: 'node' },
  'tools/check-runner': { allow: ['protocol', 'client'], env: 'node' },
  'tools/rehearsal': { allow: ['protocol', 'client'], env: 'node' },
  'tools/measure': { allow: ['protocol', 'client'], env: 'node' },
  'spike/harness': { allow: [], env: 'node' },
};

const ENV_GLOBALS = {
  neutral: { ...globals.es2022 },
  browser: { ...globals.es2022, ...globals.browser },
  workers: { ...globals.es2022, ...globals.serviceworker },
  node: { ...globals.es2022, ...globals.node },
};

const NODE_BUILTINS = builtinModules.filter((m) => !m.startsWith('_'));
const DOM_GLOBALS = [
  'window',
  'document',
  'navigator',
  'localStorage',
  'sessionStorage',
  'HTMLElement',
  'Element',
];

function workspaceOf(absPath) {
  const rel = path.relative(ROOT, absPath).split(path.sep).join('/');
  return Object.keys(WORKSPACES).find((dir) => rel === dir || rel.startsWith(`${dir}/`)) ?? null;
}

function allowedText(allow) {
  return allow.length ? allow.map((a) => `@consort/${a}`).join(', ') : 'no other @consort package';
}

/**
 * The module specifier of an import, export, `import()` or `import('…')` type, with the node to
 * report on. Null when it isn't a plain string, such as `import(name)`, which no rule can check.
 */
function specifierOf(node) {
  const source = node.type === 'TSImportType' ? (node.source ?? node.argument?.literal) : node.source;
  if (!source) return null;
  if (source.type === 'Literal' && typeof source.value === 'string') {
    return { value: source.value, node: source };
  }
  if (source.type === 'TemplateLiteral' && source.expressions.length === 0) {
    return { value: source.quasis[0].value.cooked, node: source };
  }
  return null;
}

const consortPlugin = {
  rules: {
    'no-dynamic-boundary-import': {
      meta: {
        type: 'problem',
        docs: {
          description:
            "Apply the workspace import allowlist and protocol's runtime bans to import() and import('…') types.",
        },
        messages: {
          workspace:
            '{{dir}} may import only {{allowed}} (dependency direction, issue #2). This applies to import() and import types too.',
          runtime: 'protocol must stay runtime-neutral: no {{what}}, in import() and import types too.',
        },
        schema: [],
      },
      create(context) {
        const dir = workspaceOf(context.filename);
        if (!dir) return {};
        const { allow } = WORKSPACES[dir];
        const check = (node) => {
          const spec = specifierOf(node);
          if (!spec) return;
          const name = spec.value;
          if (name.startsWith('@consort/')) {
            if (!allow.includes(name.slice('@consort/'.length).split('/')[0])) {
              context.report({
                node: spec.node,
                messageId: 'workspace',
                data: { dir, allowed: allowedText(allow) },
              });
            }
            return;
          }
          if (dir !== 'packages/protocol') return;
          if (name.startsWith('node:') || NODE_BUILTINS.includes(name)) {
            context.report({ node: spec.node, messageId: 'runtime', data: { what: 'Node built-ins' } });
          } else if (name.startsWith('@cloudflare/')) {
            context.report({ node: spec.node, messageId: 'runtime', data: { what: 'Cloudflare types' } });
          }
        };
        return { ImportExpression: check, TSImportType: check };
      },
    },
    'no-cross-workspace-relative': {
      meta: {
        type: 'problem',
        docs: { description: "Reject relative imports that reach into another workspace's files." },
        messages: {
          cross:
            "Relative import reaches into '{{target}}'. Import another workspace by its @consort package name, if this workspace is allowed to depend on it.",
        },
        schema: [],
      },
      create(context) {
        const from = workspaceOf(context.filename);
        if (!from) return {};
        const check = (node) => {
          const spec = specifierOf(node);
          if (!spec || !spec.value.startsWith('.')) return;
          const target = workspaceOf(path.resolve(path.dirname(context.filename), spec.value));
          if (target !== from) {
            context.report({
              node: spec.node,
              messageId: 'cross',
              data: { target: target ?? 'outside any workspace' },
            });
          }
        };
        return {
          ImportDeclaration: check,
          ExportNamedDeclaration: check,
          ExportAllDeclaration: check,
          ImportExpression: check,
          TSImportType: check,
        };
      },
    },
  },
};

function boundaryRule(dir, { allow }) {
  const allowed = allowedText(allow);
  const patterns = [
    {
      group: ['@consort/*', ...allow.map((a) => `!@consort/${a}`)],
      message: `${dir} may import only ${allowed} (dependency direction, issue #2).`,
    },
  ];
  const paths = [];
  if (dir === 'packages/protocol') {
    patterns.push(
      { group: ['node:*'], message: 'protocol must stay runtime-neutral: no Node built-ins.' },
      { group: ['@cloudflare/*'], message: 'protocol must stay runtime-neutral: no Cloudflare types.' },
    );
    for (const name of NODE_BUILTINS) {
      paths.push({ name, message: 'protocol must stay runtime-neutral: no Node built-ins.' });
    }
  }
  return ['error', { paths, patterns }];
}

export default tseslint.config(
  {
    ignores: ['**/node_modules/**', '**/dist/**', '**/.wrangler/**', '**/coverage/**', 'docs/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    plugins: { consort: consortPlugin },
  },
  // Root-level config and test files run on Node.
  {
    files: ['*.{js,mjs,cjs,ts}', 'test/**/*.{js,mjs,ts}', '.github/**/*.{js,mjs}'],
    languageOptions: { globals: ENV_GLOBALS.node },
  },
  // One block per workspace: runtime globals plus its boundary rules.
  ...Object.entries(WORKSPACES).map(([dir, ws]) => ({
    files: [`${dir}/**/*.{js,mjs,cjs,ts,tsx,jsx}`],
    languageOptions: { globals: ENV_GLOBALS[ws.env] },
    rules: {
      'no-restricted-imports': boundaryRule(dir, ws),
      'consort/no-cross-workspace-relative': 'error',
      'consort/no-dynamic-boundary-import': 'error',
      ...(dir === 'packages/protocol'
        ? {
            'no-restricted-globals': [
              'error',
              ...DOM_GLOBALS.map((name) => ({
                name,
                message: 'protocol must stay runtime-neutral: no DOM.',
              })),
            ],
          }
        : {}),
    },
  })),
  // Accessibility rules for the web app's JSX.
  {
    ...jsxA11y.flatConfigs.recommended,
    files: ['apps/web/**/*.{jsx,tsx}'],
  },
);
