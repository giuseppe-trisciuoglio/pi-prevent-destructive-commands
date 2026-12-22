# ADR 0027: Scan interpreter heredoc bodies as program literals

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#109](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/109)
- Related: [ADR 0012](0012-program-and-pattern-operands.md), [ADR 0016](0016-cd-tracking.md), issue #12, issue #61

## Context

A heredoc fed to an interpreter is executed as code, and the heredoc analysis
handed that body to the shell-token checker. Interpreter syntax was then read
as shell words: the `/` operator of `Path.cwd() / 'notes.md'` or of a division
became the root path, and a Python comment containing the word "find" became a
`find` command. The logs recorded about 68 such false blocks across 25
sessions, while the equivalent `python3 -c` invocations already passed, because
inline program text has had a string-literal scan since
[ADR 0012](0012-program-and-pattern-operands.md).

## Decision

The literal scan is used only for a simple program body. In doubt the body keeps
the shell analysis. `simpleProgramLiterals` takes the decision once, for both
guards.

A body is simple when all of these hold:

- Every executor on the command line is a Python, Node, Ruby or Perl
  interpreter reading its program from stdin (`python3 -`, `node -`, `ruby -`,
  `perl -`). Without `-`, or with a shell, `ssh`, `eval` or any other executor,
  the body keeps the shell analysis.
- With an unquoted delimiter, the body has no `$`, backtick or backslash, which
  the shell would expand before the interpreter reads it.
- It has no process-running construct: `system`, `popen`, `readpipe`,
  `subprocess`, `spawn`, `exec` and its variants, `child_process`, `Open3`,
  `pty`, `fork`, `eval`; for Ruby and Perl also backticks, `%x`, `qx` and a pipe
  open (a literal starting or ending with `|`). The words are matched anywhere
  in the body, strings and comments included.
- It has no comment that can desynchronise the scan: a Ruby or Perl `#`, or a
  JavaScript `//` or `/*`, followed by a quote character. The match is textual,
  so the same characters inside a string also count.
- The literal scan finds no unterminated literal.

For a simple body the workdir guard checks each literal with
`checkProgramLiteral`, the scan used for `python -c` and `node -e`. The
destructive-command checker has nothing to analyze, because the body runs no
command.

For a stdin program that runs processes the checker also analyzes as a command
every literal holding whitespace and a `/`, on top of the shell analysis: the
shell analysis alone never reads the string in `os.system("rm -rf /etc")`.

Executor names elsewhere in the command (#114) and paths built at runtime (#105)
remain out of scope.

## Consequences

Both reproductions of the issue (`Path.cwd() / 'notes.md'` and `# find the
edge`) are allowed by `checkCommand` and `checkCommandWorkdir`. Text held in a
string (`s = "git push --force origin feature/x"`) is not read as a command.

The accepted cost: a script that runs processes, or has a quoted comment as
above, keeps the false positives of the shell analysis.

The lists are textual. A process started through a name built at runtime or a
third-party helper is not recognised, and a JavaScript regex literal or a Ruby
or Perl string form unknown to the scan can still hide code from it.

Without `-`, `python3 <<'PY'` stays stricter than `python3 - <<'PY'` for bare
code words such as `rm /etc/passwd`.

## Verification

`npm run test:heredoc` and `npm run test:workdir-guard` cover the reproductions,
the outside-path blocks, each fallback and the existing `python3 <<'PY'`
expectation.
