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

A character class always stands for exactly one character. Each class is
compiled on its own; when it is not a valid regular expression, only that class
is replaced by `.` in the segment expression. The rest of the segment keeps its
meaning, and a negated class follows the same rule. Thus `app/[post-id]`,
`app/[...post-id]` and `x[z-a]` cannot be `.git`, while `.g[z-a]t` and
`.[z-a]it` can.

The end of a class is found as the shell finds it: a leading `]` and a POSIX
class such as `[:alpha:]` do not close the containing class. A class containing
`[:name:]` stands for any one character, so `.[[:alpha:]]*` can expand to
`.git` and is blocked.

When the whole expression cannot be built or run, as with a huge glob, the
segment is treated as one that may match. The engine can report "Regular
expression too large" only on the first use, so building and running the
expression are covered by the same error handling.

The `tool_call` handler wraps its whole analysis, for bash and for the file
tools. When the analysis throws, the handler blocks the tool call with a reason
that names the extension and asks to report the command, and it does not
include the error or a stack trace.

The tests call the analysis functions directly, so a programming error in them
still surfaces as a failing test instead of being turned into a block.

## Consequences

- `rm -rf x[z-a]` no longer throws and is allowed; `rm -rf src/a[9-0] /etc`
  no longer throws and stays blocked because `/etc` is outside the working
  directory.
- Everyday Next.js routes such as `app/[post-id]/page.tsx` and
  `app/[...post-id]/page.tsx` stay allowed for bash and for the write, edit and
  patch tools. Replacing the whole segment would have blocked them.
- `.g[z-a]t`, `.[z-a]it/x` and `.gi[!z-a]` stay blocked because only the invalid
  class becomes a wildcard and the remainder can still name `.git`.
- A huge glob whose expression cannot be built or run is treated as a possible
  match instead of throwing.
- An internal error in the analysis now produces a block with a reason instead
  of an unhandled exception, and the reason stays free of internal details.

Known limits:

- The slow repeated inputs identified in the functional review (N3) are not
  addressed by this change.
- Negated ranges such as `[!--a]` are compared ignoring case, which can differ
  from the shell.
