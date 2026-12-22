# ADR 0028: Quoted prose in the workdir guard

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#110](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/110)

## Context

A quoted argument with whitespace, passed to a command that treats it as data,
was split into words and scanned as a command line. Prose such as
`echo "done / see notes"` or `notify-cli send agent-1 "done / see notes"` was
blocked because the lone `/` between words resolves outside the working
directory.

The same scan also protects against executing the quoted string as a command
(`bash -c "cat /etc/passwd"`, `unknown-runner "cat /etc/passwd"`). A list of
executor commands alone cannot cover every program that runs its string
argument, so the change must only allow, never block.

## Decision

Two rules apply to a quoted argument with whitespace in the generic branch of
`checkCommandTokens`:

1. **Text commands.** The operands of `echo` and `printf`, and the text options
   of `gh` (`--title`/`-t`, `--body`/`-b`, `--notes`/`-n`, `--message`/`-m`,
   `--comment`/`-c`, `--description`/`-d`) on `pr`, `issue`, `release`, `repo`
   and `label`, are data: the argument is neither split nor checked as a path.
2. **Every other command.** Only a lone slash is text. The string is analysed
   as before, but a word made only of `/` between two other words is ignored —
   implemented by removing lone-slash words before the nested analysis — when
   the first word of the string is not a known command (shell builtin, file,
   delete, wrapper or interpreter command of `src/config.ts`, directory
   commands such as `ls`, `tar` or `make`, the command runners `doas`,
   `busybox` and `chroot`, plus classified text tools; assignments, `!`,
   quotes and backslashes do not hide it) and
   the string contains no shell structure (`;`, `&`, `|`, `(`, `)`, `<`, `>`,
   `{`, `}` or a newline), so a second command inside the string is never
   prose. `notify-cli send agent-1 "done / see notes"` is allowed;
   `notify-cli send agent-1 "cat /etc/passwd"`, `foo "ls / x"`,
   `foo "a; ls / x"` and `notify-cli send agent-1 "done / see /etc/hosts"`
   stay blocked.

No exemption of either rule applies when:

- the argument contains a shell expansion (`isExpandableToken`, `$NAME`,
  `${`, `$(`, backtick), or an earlier word of the line is expandable;
- the string is analysed at a nested level (inside `bash -c '...'` and the
  like), where the outer pipe, redirect or shell is no longer visible;
- the simple command also contains a string executor command
  (`STRING_EXECUTOR_COMMANDS` in `src/config.ts`: shells, `eval`, `ssh`,
  `watch`, `xargs`, `parallel`, `su`, `find`, `docker`, `kubectl`, `npx`,
  `tmux`, `script`, ...), or `echo`/`printf`/`gh` is not at the start of the
  simple command (after assignments);
- the output of the command goes through a pipe, is redirected to a file, or
  is captured by `$(...)` or `<(...)` (a plain subshell does not capture);
- a shell, `eval`, `source` or `.` runs anywhere on the command line (`.` as
  an operand, as in `ls .`, does not count);
- `alias`, `unalias`, `function` or a function definition (`(` directly
  followed by `)`) appears anywhere on the command line, so
  `alias echo=eval; echo "cat /etc/passwd"` stays blocked.

The `gh` text options are compared exactly (`-b`, `--body`, `--body=` with the
value attached by the tokenizer); an option sharing only the first letter is
not a text option. `-d` is not a text option on `gh release`, where it is the
boolean `--draft` and the next word is an asset to upload. The argument is judged as a whole shell word
(`joinedWord`); the fallback analysis is the untouched nested analysis of
main (`checkNested(token)`).

This change can only allow a command. A quoted argument that reaches exemptions
through a path (`cat "/etc/my file"`, `cat "../../../../my file"`) stays
blocked, and commands allowed by main stay allowed: the branch predicate is
unchanged, and the rules only skip checks inside the whitespace branch.

## Consequences

- `echo "done / see notes"`, `echo "done / see /etc/hosts"`,
  `notify-cli send agent-1 "done / see notes"` and
  `gh pr create --body "Closes #9 / see notes"` are allowed.
- `bash -c "cat /etc/passwd"`, `ssh host "cat /etc/passwd"`,
  `watch "cat /etc/passwd"`, `sudo bash -c "cat /etc/passwd"`,
  `npx concurrently "cat /etc/passwd"`, `unknown-runner "cat /etc/passwd"`,
  `echo "cat /etc/passwd" | bash`, `echo "cat /etc/passwd" > run.sh` and
  `echo "x" > /etc/x` stay blocked.
- `echo "$(cat /etc/passwd) / x"` stays blocked: an expansion disqualifies both
  rules.
- `foo "a; ls / x"`, `foo "x && cat / y"`, `foo "a | cat / y"` and
  `alias echo=eval; echo "cat /etc/passwd"` stay blocked.

### Known limits

These were blocked before and are now allowed:

- `exec > run.sh; echo "cat /etc/passwd"; ./run.sh`: the redirect set by
  `exec` is not tracked.
- `printf -v cmd "cat /etc/passwd"; $cmd`: `-v` stores the text in a variable.
- `enable -n echo; echo "cat /etc/passwd"`, with a different `echo` on `PATH`.
- A string whose first word is not a known command but runs what follows it
  (for example `ncdu`), when its only path outside the boundary is a lone `/`.

### Remaining false positives

Also still blocked, as before this change: prose when a later command on the
same line has a pipe or redirect (`echo "a / b"; ls 2>/dev/null`), `echo` after
`then`, `do` or `{`, `echo "a / b" >&2`, and shell names used as operands
(`which bash && echo "a / b"`).

Prose passed as a quoted argument to a command outside rules 1 and 2's text
case is still blocked when it contains an absolute path
(`notify-cli send agent-1 "done / see /etc/hosts"`), and quoted prose handed
to a string executor (`git tag -a v1 -m "a / b"` beyond the existing git
message exemption, or `xargs -I{} echo {}` with prose) keeps the verdict of
main. These are accepted: the nested analysis costs false positives, while
removing it for unknown commands would let any program that executes its
string argument read outside the boundary.
