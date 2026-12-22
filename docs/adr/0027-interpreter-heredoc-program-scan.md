# ADR 0027: Scan interpreter heredoc bodies as program literals

- Status: accepted
- Date: 2026-12-23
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

When every executor on the command line is a Python, Node, Ruby or Perl
interpreter reading its program from stdin (`python3 -`, `node -`, `ruby -`,
`perl -`), the heredoc body is passed to a program-body callback with the
interpreter's language, and the body is scanned with `extractProgramLiterals` —
the same scan used for `python -c` and `node -e`. The workdir guard checks each
literal with `checkProgramLiteral` (outside path literals and literals holding
a command line); the destructive-command checker analyzes as a command every
literal that contains a command line, so `os.system("rm -rf /etc")` in a body
stays blocked.

The shell analysis of the body is kept in every case where the body is not
plain, unexpanded program source:

- The executor is not in stdin mode (`python3 <<'PY'` without `-`), is another
  interpreter family (awk reads the body as data), or a shell, `ssh`, `eval` or
  any other executor appears on the command line (`python3 - <<'EOF' | bash`).
- The delimiter is unquoted and the body contains `$`, a backtick or a
  backslash: the shell expands those before the interpreter sees the text, so
  the expansion must be analyzed as shell (`print($(rm -rf /etc))` in an
  unquoted body stays blocked). An unquoted delimiter with a body free of
  expansions still gets the literal scan.
- The literal scan hits an unterminated literal (for example a quote inside a
  JavaScript regex literal desynchronising the scan): the whole body falls back
  to the shell analysis, as `python -c` already does at the token level.

JavaScript comments or regex literals that desynchronise the scan therefore
keep the conservative fallback rather than a permissive result. Executor names
elsewhere in the command (#114) and paths built at runtime (#105) remain out of
scope.

## Consequences

Both reproductions of the issue (`Path.cwd() / 'notes.md'` and `# find the
edge`) are allowed by `checkCommand` and `checkCommandWorkdir`, matching the
behavior of the equivalent `-c` forms. Real risks keep their coverage: outside
paths in string literals of the body are blocked by the workdir guard, command
lines inside literals are blocked by the checker, shell heredocs and pipes into
a shell stay blocked.

The stdin-mode requirement (`-`) makes `python3 <<'PY'` stricter than
`python3 - <<'PY'` for bare code words such as `rm /etc/passwd`, which a
program scan would allow just like `python3 -c "rm /etc/passwd"` already does.
The stricter reading stays until the stdin-program detection can distinguish
interpreter stdin bodies more precisely without changing existing expectations.

## Verification

`npm run test:heredoc` and `npm run test:workdir-guard` cover the reproductions,
the outside-path and `os.system` blocks, the shell-executor and unquoted
delimiter fallbacks, and the existing `python3 <<'PY'` expectation.
