# ADR 0023: Runtime replacement placeholders require command-context validation

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#107](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/107), [#149](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/149)
- Pull request: [#111](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/pull/111)
- Related: [ADR 0002](0002-workdir-guard.md), [ADR 0003](0003-glob-patterns.md)

## Context

The workdir guard treated the `{}` replacement token used by `find -exec` and
`xargs -I{}` as an unresolvable shell variable. This rejected harmless commands
such as `find generated -exec basename {} \;` and
`xargs -I{} ps -p {} -o cwd=`.

The two delegation mechanisms have different safety properties. A `find`
replacement is selected below known search roots, but `xargs` input can arrive
from any source. A replacement can also become a write target, in which case a
static root check alone cannot protect VCS metadata or the system temp root.

Escaped or quoted parentheses in a `find` expression were subsequently found
to end the analyzed command early. This made a group without an action look
like an unresolved search root and prevented the placeholder and `sed` rules
from seeing the complete `-exec` delegate.

## Decision

Handle `{}` only in explicitly recognized command contexts instead of changing
its general variable classification.

For `find -exec`, permit placeholders used for reads only when every search
root passes the workdir validation. Keep placeholders used as write targets
blocked, and continue checking every other delegate operand normally.

For `xargs`, permit `-I{}`, `-I {}`, `--replace={}` and `--replace {}` only with
the known non-file delegates `ps`, `echo`, `printf`, `basename` and `dirname`.
File readers, delete commands, interpreters and unrecognized delegates remain
blocked because their runtime input cannot be bounded statically.

The tokenizer records the index of every operator token written escaped or
quoted and preserves those indexes when token arrays are sliced. For command
boundaries, working-directory tracking, `find` analysis and placeholder
validation, an escaped or quoted parenthesis is an expression word rather than
a subshell operator. Unescaped parentheses retain their shell meaning, an
escaped `\;` still terminates `-exec`, and other escaped operators keep their
existing handling. A newline continues the command after `(` only when that
parenthesis is a real, unescaped shell operator; after an escaped or quoted
parenthesis, the newline separates commands as usual. A grouped `find` with no
explicit search root still validates the implicit `.` against the effective
working directory, and escaped or quoted parentheses do not open or close
command substitutions during path analysis.

## Consequences

- Safe `find -exec` reads and the reported non-file `xargs` pipelines no longer
  produce false-positive unresolved-variable blocks.
- Outside or otherwise unsafe `find` roots remain blocked, and every root of a
  multi-root command participates in the decision.
- Placeholder-only writes remain blocked, preserving VCS metadata and
  temp-root protections.
- New non-file `xargs` delegates require an explicit allowlist addition;
  unknown commands continue to fail closed.
- The guard does not trace arbitrary pipeline input or attempt general runtime
  value inference.
- Grouped `find` expressions no longer cause false search-root or unresolved
  placeholder blocks, while outside roots and delegate paths remain checked.
- Known limits include `eval \( cd \; rm -rf foo \)` and
  `eval \( poweroff \)`, where `eval` rebuilds a real subshell from escaped
  words; a `case` pattern written `\(` after a `cd`; and commands newly blocked
  by the stricter analysis, such as `git commit -m '(' -m 'fix / x'`.
