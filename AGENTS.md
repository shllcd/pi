# AGENTS.md

This file is the only binding document. Do not create or edit other markdown files.

## Build

- ESM TypeScript on Node >= 22.19, pnpm workspaces under `packages/*`.
- Dependency versions: only in the `catalog` in `pnpm-workspace.yaml`.
- Vite+ (`vp`) owns tooling: `vp check`, `vp fmt`, `vp lint`, and `vp pack`. Oxlint, Oxfmt, and
  TypeScript settings live in the root `vite.config.ts` and `tsconfig.json`; do not add nested
  configs or direct `oxlint` dependencies.
- `pnpm install` installs hooks from `vite.config.ts` via `vp config`; run `vp check` before
  handover.
- No hosted CI: do not create `.github/workflows/`.
- Publish locally only, manually from the `shllcd` npm account; published packages set
  `"publishConfig": { "access": "public" }`.

## Pi packages

- Packages live in `packages/<name>` and are `"private": true` unless meant for publication.
- Published packages carry `"keywords": ["pi-package"]`, `"license": "MIT"`, and a `pi` manifest
  when resources are not in conventional directories.
- Host-provided packages (`@earendil-works/pi-*`, `typebox`) go in `peerDependencies` with `"*"`,
  never `dependencies`. Other runtime imports go in `dependencies`.

## Code

- No comments. Use comments only for facts the code cannot express or ported-code license headers.
- No dead code, commented-out code, or `TODO`.
- Modules are domains, never kinds of code: no `utils`, `helpers`, `common`, `types`.
- Volatile packages depend on stable packages.
- One source of truth for every value, list, and rule.
- No mutable globals. Read env and files once at the entry point, parse into types, and pass them
  down.
- Logic is pure; I/O at the edges.
- No generic, flag, or parameter with fewer than two current uses.
- Public API returns the smallest type that answers the caller; hashes, internal ids, and cursors
  stay private.
- Replace a special case (`if` for one value, swallowed error, retry, sleep) with the general rule;
  do not add it.
- Names: units in suffix (`timeout_ms`), booleans are predicates (`is_pending`).

## Tests

- Do not commit tests unless the user asks.
- Committed tests: snapshot or fuzz only, through public interfaces, and must be able to fail.
- Verify with scratch tests; delete them before handover.

## Commits

- One logical change per commit. Subject like `Add feature`. No scope prefix, no body.
- Never edit, revert, reformat, or absorb uncommitted worktree changes you did not make. If they
  overlap your task, stop and ask.
