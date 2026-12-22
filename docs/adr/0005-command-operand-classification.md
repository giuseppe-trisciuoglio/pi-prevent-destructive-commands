# ADR 0005: Classify command operands before applying path rules

- Status: accepted
- Date: 2026-10-27
- Author: Giuseppe Trisciuoglio
- Issue: [#33](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/33)
- Related: [#34](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/34), [#113](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/113)
- Amends: [ADR 0002](0002-workdir-guard.md)

## Context

The workdir boundary guard historically treated any token containing a slash as
a possible filesystem path. This is useful for ordinary commands, but it does
not distinguish the role of a command operand. A slash-delimited `sed` address
is an expression interpreted by `sed`, not a path that the command reads.

The same distinction matters for security. A `sed` input file and a script
file supplied with `-f` or `--file` are real filesystem reads, while a `sed`
script can also write files or execute commands. Those operations must not be
hidden by classifying the whole script as harmless text.

The destructive-command checker and the workdir guard also contained three
larger blocks of duplicated token-analysis logic. Keeping separate copies made
future operand-classification changes harder to apply consistently.

## Decision

The shared command-analysis module owns the token cursor, scoped working
directory state, heredoc orchestration, nested-command helpers, and command
operand classification. Both analyzers import these primitives while keeping
their command-specific decisions in their own modules.

For `sed`, operands are classified before the generic path check:

- an inline, fully parsed script is a script and is not treated as a
  filesystem path; it covers the read-only slash-delimited addresses and,
  since [#113](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/113),
  substitutions (`s`) and transliterations (`y`) with any delimiter,
  including escaped delimiters and bracket expressions;
- file names written inside a fully parsed script are checked against the
  workdir boundary: the `w` flag of `s` and the `w`/`W` commands as write
  targets, the `r`/`R` commands as reads;
- an inline expression supplied with `-e` or `--expression` is handled the
  same way when it has the supported form, including the attached value
  written as `--expression='…'`;
- an input file remains a path and is checked against the workdir boundary;
- a script file supplied with `-f` or `--file` remains a path and is checked
  against the workdir boundary;
- an inline script that uses the `e` command or the `e` flag, that does not
  parse completely, or that contains a shell expansion (`$NAME`, `$1`, `$*`,
  `$@` and the other special parameters, `${…}`, `$(…)`, backticks, in
  unquoted or double-quoted form; a `$` used as an address or regex anchor is
  not one) is not exempted and gets the result it had before substitutions
  were recognized: only read-only addresses are exempt, and a `/`-leading
  `-e` script of any other kind is blocked;
- sed joins several scripts, so when one `-e` chunk does not parse on its own,
  or a `-f` script file is present, no chunk is exempted by the new parser;
- the same applies to shapes where the parser and sed could disagree: `[` as
  a delimiter, `\c` escapes, `[.…]` and `[=…]` inside brackets, a newline
  inside a bracket expression, a script followed by an adjacent quoted part,
  an `-e` written after an operand, and a `/`-leading operand after `-i ''`
  (GNU sed reads it as a file);
- an empty script is still the script, so the next operand is a file.

The recognition is deliberately conservative. It covers scripts whose
commands only select and print, substitute or transliterate with a delimited
body, or name a file whose path can be checked. A more complex or unfamiliar
script remains subject to the existing conservative path decision.

## Amendment: substitutions with other delimiters (2026-12)

A substitution such as `sed 's|../../../../x|y|g' file.txt` was not
recognized: its text, starting with `s` followed by the delimiter, went
through the generic path check and was reported as an outside path. The
parser now accepts `s` and `y` with any valid delimiter and returns the file
names the script uses, which the workdir guard checks with write or read
access. A script using `e`, failing to parse, or holding a shell expansion is
not exempt and keeps the analysis above. The variable marking used for this is
separate from the one used for `grep`, `rg`, `ag`, `awk` and `perl` operands,
which are analyzed as before. See issue #113.

Sed options are read as follows. In a short-option cluster, `e` or `f` takes
a value only when it follows flags that take none (`n`, `E`, `r`, `s`, `u`,
`z`, `a`, `H`, `l`); the rest of the token is that value, otherwise the next
operand is. An option that merely contains the letter `e` (`-i.save`,
`--in-place`, `--quiet`, `--regexp-extended`) does not turn the next file into
a script. An abbreviated `--expression=` supplies a script that is not parsed,
so the operands are files and no chunk gets the new exemption; an abbreviated
`--file=` counts as a script file. After `-i ''`, a lone operand is not
exempted.

`/dev/stdin`, `/dev/stdout` and `/dev/stderr` named by `r`, `R`, `w`, `W` or
the `w` flag are standard streams and are not checked as paths. Other `/dev`
targets are still checked.

Known limits:

- D2: in a parsed script, a literal file name such as `$x` in a single-quoted
  `w` command (`sed 's/a/b/w $x' f`) is blocked as an unresolvable variable.
- D4: shell brace expansion can build a `w` target that is not checked. This
  predates the change.

## Consequences

- Common commands that search an HTML or source file with a slash-delimited
  `sed` address work without disabling the workdir guard.
- `sed` input files and script files cannot escape the workdir boundary.
- Scripts with file-writing or command-execution effects remain blocked.
- The destructive-command checker and the workdir guard share one token-walking
  implementation, removing the duplicate blocks reported by jscpd.
- The shared cursor exposes whether the current token starts a command, which
  prevents operand classification from being applied to an unrelated token
  that merely contains the name `sed`.
