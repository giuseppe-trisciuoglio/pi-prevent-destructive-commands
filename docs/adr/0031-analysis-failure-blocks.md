# ADR 0031: An analysis failure blocks the tool call

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#146](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/146)
- Related: [ADR 0003](0003-glob-patterns.md), [ADR 0018](0018-vcs-metadata-protection.md)

## Context

A glob segment is turned into a regular expression to decide whether it can
name a protected directory. Text that is valid for the shell is not always a
valid regular expression: a reversed range in a class (`x[z-a]`, `a[9-0]`) is
accepted by the shell and refused by the regular expression engine. On 1.7.0
both guards threw `SyntaxError: Invalid regular expression` for
`rm -rf x[z-a]` and `rm -rf src/a[9-0] /etc`.

pi does not run a tool whose handler throws, so nothing dangerous passed. The
user saw an internal error instead of a reason, and a harmless command that
merely contained such text was refused without explanation.

## Decision

A glob segment whose class is not a valid regular expression is treated as a
segment that may match a protected name. The shell matches nothing for a
reversed range, but refusing to decide keeps protected directories protected;
emulating the shell's exact behaviour is out of scope.

The `tool_call` handler wraps its whole analysis, for bash and for the file
tools. When the analysis throws, the handler blocks the tool call with a reason
that names the extension and asks to report the command, and it does not
include the error or a stack trace.

The tests call the analysis functions directly, so a programming error in them
still surfaces as a failing test instead of being turned into a block.

## Consequences

- `rm -rf x[z-a]` and `rm -rf src/a[9-0] /etc` no longer throw; both guards
  block them with a reason.
- A command that holds an invalid class is blocked even when the class would
  select nothing, which is the safe direction for protected names.
- An internal error in the analysis now produces a block with a reason instead
  of an unhandled exception, and the reason stays free of internal details.
