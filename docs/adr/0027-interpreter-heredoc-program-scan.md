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

The literal scan is used only for a simple Python or Node program body. In doubt
the body keeps the shell analysis. Ruby and Perl bodies always keep it: the issue
reports only Python and Node, and the scan does not know enough of their quoting
forms.

A body is simple when all of these hold:

- Every executor on the command line is a Python or Node interpreter reading its
  program from stdin (`python3 -`, `node -`). Without `-`, or with a shell,
  `ssh`, `eval` or any other executor, the body keeps the shell analysis.
- With an unquoted delimiter, the body has no `$`, backtick or backslash, which
  the shell would expand before the interpreter reads it.
- It has no process-running construct: a word containing `subprocess`, `system`,
  `popen`, `spawn`, `exec` and its variants, `child_process`, `pty`, `fork`,
  `eval`.
- No literal changes directory (`cd`, `pushd`).
- It has no string made only of slashes (`'/'`), which the scan drops.
- It has no reference to the home or parent directory: `HOME`, `homedir`,
  `Path.home`, `expanduser`, `.parent`, or a string starting with `/` after a
  `+`.
- In Node, it has no `//` or `/*` comment followed by a quote character.
- The literal scan finds no unterminated literal.

The body conditions are textual, so strings and comments count too.

For a simple body the workdir guard checks each literal with
`checkProgramLiteral`, the scan used for `python -c` and `node -e`. The
destructive-command checker analyzes nothing: a string is not read as a command.
`os.system("rm -rf /etc")` stays blocked by the workdir guard through the shell
analysis.

Executor names elsewhere in the command (#114) and paths built at runtime (#105)
remain out of scope. The home and parent conditions keep the present protection
until #105 is solved.

## Consequences

Both reproductions of the issue (`Path.cwd() / 'notes.md'` and `# find the
edge`) are allowed by `checkCommand` and `checkCommandWorkdir`.

The accepted cost: a Ruby or Perl body, and a Python or Node body that matches
any condition above, keeps the false positives of the shell analysis. `s.split('/')`
stays blocked, and so does a Node script that calls `re.exec(s)` and divides.

The lists are textual. A process started by a third-party helper with a command
that neither changes directory nor matches another condition, or through a name
built at runtime, is not recognised. A JavaScript regex literal can still hide
code from the scan.

Without `-`, `python3 <<'PY'` stays stricter than `python3 - <<'PY'` for bare
code words such as `rm /etc/passwd`.

## Verification

`npm run test:heredoc` and `npm run test:workdir-guard` cover the reproductions,
the outside-path blocks, the fallbacks and the existing `python3 <<'PY'`
expectation.
