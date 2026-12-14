# @consort/spike-harness

**Area:** Agent adapter and capability (`adapter`, `spike`). Reviewers are listed in [CODEOWNERS](../../.github/CODEOWNERS).

Throwaway capability-spike harness for real-client tests. Product code is designed from its observations and never grown out of it, and no product workspace may import it.

**May import:** nothing from other workspaces, including through `import()` and `import('…')` types. ESLint enforces this (`eslint.config.mjs`).

This is a placeholder created by #2. Real code starts in #4.
