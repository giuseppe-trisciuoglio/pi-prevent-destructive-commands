# ADR 0024: Expand literal same-command assignments before path validation

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#106](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/106)
- Related: [ADR 0002](0002-workdir-guard.md), [ADR 0014](0014-tmpdir-variable-resolution.md), [Issue #148](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/148)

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

The same resolver also covers `for NAME in WORDS; do BODY; done` loops whose
word list holds only literal words (no `$`, backtick, glob, brace list, tilde
or quoted blanks). Each loop binds `NAME` to its list of values, valid only
inside its own body. Both guards analyse the command once per combination of
loop values, with `$NAME` and `${NAME}` (unquoted or double-quoted, also
inside a longer word) replaced inside the body of the loop that binds the
name. Nested literal loops multiply; above 200 combinations the previous
verdict stays. The command is allowed only when every analysis allows it: the
resolver can only turn a blocked verdict into an allowed one, and when an
analysis per value reports a problem the command stays blocked with that
reason and the value is named.

The binding is refused, and the previous verdict kept, when the body or any
text run from it may change the loop variable or the directory: an assignment
to the loop variable, `read`, `eval`, `unset`, `export`, `local`, `declare`,
`printf -v`, `mapfile`, `source`, `.`, `getopts`, `select`, `wait -p`, an
arithmetic command (any `((`), a function definition with any name, another
loop with the same name,
`cd`, `pushd` or `popd`. A function definition (`NAME ()` or `function NAME`),
`alias`, `trap`, `eval` or `enable` at a command position anywhere on the
command line also refuses the binding, since text defined before the loop can
change the variable when the loop body runs it; `source` and `.` refuse it on
the loop's own command line and are unaffected on their own lines. It is
also refused for a word list that is not literal, a body reference the
resolver does not handle (`${NAME%.*}` and other expansions with modifiers),
a loop header inside quotes or comments, command substitution, backticks,
heredocs, `case`/`select` in the region, and unbalanced quoting. After
`done`, `NAME` is unknown again and the previous verdict stays. Loops are
recognised wherever they appear in command position: inside `if`, groups,
subshells, after other commands, and across several lines.

Loops are resolved only at the top level of the command line (depth 0 in both
guards). Any text analysed as a nested command (`bash -c`, `eval`, `ssh`, a
heredoc fed to a shell, `echo ... | bash`, `find -exec sh -c`, ...) keeps the
previous verdict, whatever its quotes. In `bash -c "for d in build; do rm -rf
$d/*; done"` the outer shell expands `$d` before the inner loop exists, and the
analysis of the nested text cannot tell which shell expands a reference. A
top-level loop still replaces its variable inside a nested script that the
outer shell expands: `for f in a b; do bash -c "cat docs/$f"; done`.

## Consequences

- A loop written inside a nested command stays blocked when the previous
  analysis blocks it, even where it would be safe:
  `bash -c 'for f in a b; do cat docs/$f; done'`.

- Literal same-command paths with suffixes work for reads, writes and `cd`
  tracking, and the expanded value receives the normal boundary validation.
- `for` loops over literal word lists run once per value: paths written with
  the loop variable are validated for every value, and a value that leaves
  the working directory, touches VCS metadata or trips any other rule blocks
  with the value named.
- Dynamic values, parameter expansion with defaults, conditional assignments
  and uncertain reassignments continue to fail closed.
- Some shell constructs that could be proven safe with full control-flow and
  quoting analysis remain blocked conservatively.
- Bare literal write targets are now actually checked, closing the previous
  gap where a bare variable avoided path recognition.

## Known limits

These can only be written on purpose, and the same thing is already allowed
with a plain assignment:

| Form inside a loop | Already allowed as |
|---|---|
| `r=read; for f in a b; do $r f; ...` | `r=read; f=a; $r f; cat docs/$f/x` |
| `for f in a b; do f[0]=..; cat docs/$f/../x; done` | `f=a; f[0]=..; cat docs/$f/../x` |
| `for f in a b; do exec {f}>o; ...`, `coproc f { cat; }` | the same after `f=a;` |
| `IFS=:; for f in a:..; do cat docs/$f/../x; done` | `IFS=:; f=a:..; cat docs/$f/../x` |

These harmless forms stay blocked, as before: `;` followed by a newline before
`do`; any `$(...)` in the command, such as `$(basename $f)`; `out=dist/$f;
rm -rf $out/x` in the body; two loops in sequence, whose value counts are
multiplied against the limit; a list word that is itself an outside path
(`for f in ..; do rm -rf dist/$f; done`).
