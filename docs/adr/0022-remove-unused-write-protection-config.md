# ADR 0022: Remove unused write-protection configuration

- Status: accepted
- Date: 2026-12-05
- Author: Giuseppe Trisciuoglio
- Issue: [#82](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/82)

## Context

`src/config.ts` exported `WRITE_COMMANDS`, `WRITE_PROTECTED_PATHS`
(`["docs/specs/guards"]`) and `ENABLE_WRITE_PROTECTION`, but nothing else in
`src/`, `test/`, `README.md` or `docs/` referenced them. They advertised a
protection that was never enforced.

History, verified with git:

- Commit `eba4d9b` (2026-07-09, "feat: add write-protection for guarded paths")
  implemented the feature in the pre-publication code: `isUnderProtected` in
  `checker.ts`, tool-path checks in `index.ts` and an Italian README row. Its
  purpose was to stop an agent from editing one project's own
  spec-driven-development guard documents in `docs/specs/guards`.
- The merge commit `ad9d0be` (2026-07-18, "feat: add initial implementation of
  prevent-destructive-commands extension ...") brought in the published code
  base without that wiring. Only the constants survived.

## Decision

Remove the three constants and their comments from `src/config.ts`. The
section header there is renamed to "Read-only locations and write redirects",
because `SKILL_ROOT_RELATIVE_PATHS`, `VCS_METADATA_DIRECTORIES` and
`WRITE_REDIRECT_OPERATORS` stay.

Re-wiring was rejected: the protected path is hard-coded and specific to one
private workflow, while the package is published for any project. Enabling it
would block writes to `docs/specs/guards` in every project that installs the
extension, an undocumented behaviour change.

## Consequences

- No behaviour change: the guard never enforced these constants in a published
  version. No test changes.
- `src/config.ts` no longer advertises a protection that does not exist.
- The need (an asset the agent may read but not modify) is a per-project
  concern. A configurable `writeProtectedPaths` key in
  `.pi/prevent-destructive-commands.json` would be the right shape; it is a
  possible follow-up, not part of this issue.
- The old implementation remains available in git history (`eba4d9b`).
