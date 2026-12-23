# ADR 0004: Allow Unix null device redirection and selected reads

- Status: accepted
- Date: 2026-10-27
- Author: Giuseppe Trisciuoglio
- Issue: [#31](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/31)
- Amends: [ADR 0002](0002-workdir-guard.md)
- Amended by: [#153](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/153)

## Context

The workdir boundary guard treats every path outside the working directory as
unsafe. That is appropriate for ordinary files, but it also blocks a standard
shell idiom for discarding output:

```bash
grep -rn "pattern" docs/ .pi/ 2>/dev/null | head -30
```

The destination is the Unix null device. It does not expose or modify files
outside the working directory, so treating it like an ordinary external path
causes a false positive in a common read-only workflow.

A broad exception would weaken the boundary. In particular, allowing the path
through file tools, ordinary write commands, or destructive commands would
also allow access that the issue does not need to permit.

Reading the null device is similarly useful for commands that need an empty
input, for example `grep -n "^A" /dev/null` or `diff /dev/null src/a.ts`.
Issue #153 extends the exception to this case without opening other devices or
allowing writes.

## Decision

The workdir guard distinguishes a shell redirect destination from an ordinary
write target. The exact normalized path `/dev/null` is allowed only when it is
the destination of a configured shell write-redirect operator, including `2>`
and `>`.

The same exception applies when `/dev/null` is the value of an output option
(`-o`, `-O`, `--output`, `--output-document`), as in
`curl -s -o /dev/null -w '%{http_code}' URL` or `wget -q -O /dev/null URL`
(amended for [#37](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/37)).
It does not apply when the token is also an operand of a destructive or write
command (`rm -o /dev/null`, `cp -o ./file /dev/null` stay blocked), and output
options pointing anywhere else (`curl -o /etc/passwd`, `curl -o /dev/stdout`)
remain blocked.

The exact normalized path `/dev/null` is also allowed as a positional read
operand when the command word of its simple command is `grep`, `egrep`,
`fgrep`, `cat`, `diff`, `cmp`, `wc`, `head` or `tail`. Command-head detection
reuses the existing wrapper, nested-shell, `xargs` and `find -exec` analysis.
Quoted and quote-joined operands are checked as whole shell words. A following
word is considered positional only after a known flag or an option with an
attached value; separate option arguments and options whose arity is unknown
keep their previous verdict.

The null-device exception does not apply to unlisted commands, option
arguments, file-tool reads or writes, ordinary write commands, or destructive
commands. Other paths under `/dev` remain blocked, and another outside operand
in the same command remains blocked. Redirecting into an installed skills
directory remains blocked because the redirect is still a write operation for
that location.

The redirect classification lives in `src/rules/workdir-guard.ts`. The shared
path decision in `src/rules/path-utils.ts` enforces the narrow null-device
exception and keeps the existing read, write, and skill protections.

## Consequences

- Common commands that discard standard output or standard error through
  `/dev/null` work without disabling the workdir guard.
- Output options that discard downloads or build output (`curl -o /dev/null`,
  `wget -O /dev/null`) work without disabling the workdir guard.
- Selected reading commands can consume an empty input without disabling the
  workdir guard, while unlisted commands and non-positional option arguments
  keep their previous behavior.
- Direct file-tool access, writes and destructive access to `/dev/null` remain
  blocked.
- Other special devices remain outside the exception and are blocked.
- The behavior is covered by regression tests in
  `test/workdir-guard-test.ts`.
