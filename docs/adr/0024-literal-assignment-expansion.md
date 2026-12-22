# ADR 0024: Expand literal same-command assignments before path validation

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#106](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/106)
- Related: [ADR 0002](0002-workdir-guard.md), [ADR 0014](0014-tmpdir-variable-resolution.md)

## Context

The workdir guard rejected `$D/planes` and `${D}/planes` as unresolvable even
when `D=docs/style` appeared unconditionally earlier in the same command. The
bare `$D` spelling did not produce the same error because it contains no slash,
but write targets using it were not actually validated either.

Expanding every assignment would be unsound. Values can depend on command
output, other variables or glob expansion, and an assignment in a skipped
branch must not replace a value that is still active at runtime.

## Decision

Track only standalone assignments in the initial, unconditional assignment
chain of a command. Accept values without whitespace, substitutions, variables,
globs or brace lists. Replace exact `$D` and `${D}` references, including
references with attached suffixes, before applying the existing workdir, temp,
skills and VCS checks.

A later assignment in this initial chain replaces the earlier literal value.
After a non-assignment command or an uncertain control-flow operator, any new
assignment invalidates that variable for subsequent expansion. Temporary
environment prefixes such as `D=docs/style ls $D/planes` are not expanded
because the shell evaluates the reference before the temporary assignment takes
effect.

Expansion is local to the current token analysis. It does not cross nested
shells or infer values from the process environment, except for the separate
`TMPDIR` mechanism.

## Consequences

- Literal same-command paths with suffixes work for reads, writes and `cd`
  tracking, and the expanded value receives the normal boundary validation.
- Dynamic values, parameter expansion with defaults, conditional assignments
  and uncertain reassignments continue to fail closed.
- Some shell constructs that could be proven safe with full control-flow and
  quoting analysis remain blocked conservatively.
- Bare literal write targets are now actually checked, closing the previous
  gap where a bare variable avoided path recognition.
