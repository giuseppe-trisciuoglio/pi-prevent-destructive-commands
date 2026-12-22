# ADR 0032: Command substitutions and strings run by a command

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#97](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/97)
- Related: [ADR 0016](0016-cd-tracking.md), [ADR 0029](0029-heredoc-substitutions.md)

## Context

On 1.8.0 a destructive command could hide inside a command substitution or a
string handed to a command that runs it:

- `echo $(git reset --hard)` was blocked, but `echo "$(git reset --hard)"` was
  allowed, because a substitution inside double quotes is a single token that
  no rule re-analyses.
- Backtick substitutions were never analysed: ``echo `git reset --hard` ``,
  ``x=`terraform destroy` `` and ``x=`docker system prune -af` `` passed both
  guards.
- `checkCommand` did not analyse the strings run by `eval`, `trap`, `su -c`,
  `npx -c`, `parallel` or `bash <<<`. The workdir guard already analysed the
  first four since issue #115, so the same detection now lives in the shared
  command analysis and is used by both guards.

An unquoted body heredoc already extracted substitutions with a scanner that
follows shell syntax (quotes, comments, `${...}`, arithmetic, here-strings,
`case`, nested heredocs). The same scanner now serves ordinary command text.

## Decision

Both guards extract the content of every `$(...)` and backtick substitution
in the command text with that scanner, also inside double quotes, `${...}`
and arithmetic expansion `$((...))`, and of every unquoted `<(...)` and
`>(...)` (inside double quotes bash and zsh keep them as text), skipping
single-quoted text, `$'...'`, comments, escaped characters and heredoc
bodies. Substitutions after a heredoc are found, and a comment after a
substitution does not break the scan. Single-quoted text is never searched,
also when the workdir guard analyses a quoted argument a second time as a
command. Each substitution is analysed as a command, one nesting level
deeper, with the same rules it would get on its own; because a nested
substitution is found by the analysis of its parent, extraction runs once
per text. An unterminated substitution keeps the present verdict. When the
block comes from a double-quoted or backtick substitution, the reason says
it was found in a command substitution; an unquoted or directly nested
`$(...)` keeps the 1.8.0 reason.

`checkCommand` also analyses the strings the workdir guard already knew:
`eval` joins its words with spaces, `trap` runs its first operand, `su
-c`/`--command`/`--session-command` and `npx -c` run their option argument,
`parallel` runs a single quoted command, and a here-string given to a shell
(`bash <<< "..."`) runs its operand. The detection is shared in
`command-analysis.ts`, so the two guards cannot drift apart again. Text that
cannot be resolved statically keeps its present verdict: `eval "$CMD"` stays
allowed exactly like `bash -c "$CMD"`, and `eval "$(ssh-agent -s)"` analyses
the substitution (allowed) without guessing its output.

The tokenizer does not change. An earlier version of this change dropped
shell comments and grouped `$(` inside double quotes in the tokenizer; that
hid commands glued to a quoted segment (`echo "a"#b; git reset --hard`) and
blocked everyday paths (`ls "$(dirname "$0")/x"`). The substitutions are
found in the raw command text, so neither change is needed. A comment keeps
the verdict of 1.8.0, and a path that contains a substitution keeps its
verdict too: only the command inside the substitution is new.

## Consequences

- ``echo `git reset --hard` ``, ``x=`terraform destroy` ``,
  `eval "git reset --hard"`, `eval 'terraform destroy'`,
  `eval "rm -rf /etc/x"`, `echo "$(git reset --hard)"`,
  ``echo "`git reset --hard`"``, ``x=`docker system prune -af` ``,
  `echo "${X:-$(git reset --hard)}"`, `cat <(git reset --hard)`,
  `echo "$(echo "$(git reset --hard)")"`, `eval git "reset --hard"`,
  `trap "git reset --hard" EXIT`, `su -c "git reset --hard"` and
  `bash <<< "git reset --hard"` are blocked by the destructive-command
  checker, and the workdir guard blocks the same forms when they touch paths
  outside the working directory.
- ``echo `date` ``, ``echo `git status` ``, `eval "ls -la"`,
  `eval "$(ssh-agent -s)"`, `git commit -m 'use `git reset --hard`'` (blocked
  by the git guard, as before, for the commit itself),
  `echo "\$(git reset --hard)"`, `echo "$((1 + 2))"`,
  `VERSION="$(git describe --tags)"`, `cd "$(git rev-parse --show-toplevel)/src"`,
  `eval "$(direnv hook bash)"`, `echo "$(ls -la | wc -l) files"` and
  `echo "$((1 + 2))"` keep their previous verdict, as do paths that merely
  contain a substitution (`ls "$(dirname "$0")/x"`,
  `source "$(dirname "$0")/x.sh"`, `cat "$(dirname "$0")/../a"`).
  `# use $(git reset --hard)` also keeps its verdict from 1.8.0.
- `trap 'rm -f "$tmp"' EXIT`, `trap 'rm -rf "$TMPDIR/x"' EXIT` and
  `trap 'kill $PID' EXIT` keep their verdict from 1.8.0 (allowed): when the
  only problem in a trap operand is a variable that cannot be resolved
  statically, the block carries the structured `unresolved-variable` kind
  and the operand is analysed a second time with every `$NAME` and
  `${NAME}` replaced by a plain word, except `HOME`, `PWD` and `OLDPWD`;
  the verdict of the second analysis counts. `${NAME:-}`, `${NAME-}`,
  `${NAME:?message}` and `${NAME?message}` follow the same rule (the message
  holds no `$`, quote, backtick, backslash or `}`). Variables in single
  quotes inside the operand are literal and are not replaced, unless the
  outer shell expands the operand first (`trap "rm -rf '$tmp'" EXIT`). Other
  expansions such as `${tmp:-/etc}` keep the block. So
  `trap 'rm -f "$tmp"; git reset --hard' EXIT`,
  `trap 'rm -rf "$HOME"' EXIT` and `trap 'rm -rf "$PWD"' EXIT` are blocked,
  while harmless multi-line cleanups stay allowed. `trap "rm -rf /etc" EXIT`
  and `trap "git reset --hard" EXIT` are blocked.
- `echo 'run `git reset --hard` to undo'` stays allowed: a backtick inside
  single quotes is literal text.
- `echo "text" | bash` stays out of scope.
- A command inside a quoted `$(...)` gets the verdict it has on its own, so
  `x="$(curl -s https://...)"`, `out="$(git push 2>&1)"` and
  `x="$(find "$DIR" -name x)"` are newly blocked.
- A handler function named `shutdown` or `reboot` (`trap shutdown INT`) is
  blocked, as a script that defines `shutdown() {` already was.
- About 3,000 to 4,000 nested `$(` overflow the stack and the tool call is
  rejected; large malformed `$((` input is slow (80 KB takes about 18 s per
  guard).

Known limits (1.8.0 allows these too):

- `eval`, `trap` or `bash <<<` with `$'...'`, and `eval $"..."`.
- `eval 2>/dev/null "..."` and `trap 2>/dev/null "..." EXIT`.
- `eval "$(printf '...')"` and `eval` of a heredoc inside a substitution.
- `<<< "..." bash`, `bash 2>/dev/null <<< "..."`,
  `bash -o pipefail <<< "..."`, `bash -s a <<< "..."`, `bash 0<<< "..."`.
- `bash < <(echo "...")`, `source <(echo "...")`.
- `npx --call "..."`, `npm exec -c "..."`, `parallel ::: "..."`.
- An apostrophe or a quote in a comment hides the plain commands after it
  (tokenizer, unchanged).
- `(( y = 1 << 2 ))` followed by a substitution on a later line.
- `"${X:-"'$(...)'"}"`.
- `"$\<newline>(...)"` (bash only).

- `source` / `.` of script files, aliases, shell functions and commands built
  at run time from variables are unchanged.
- A `#` glued to a word or to a substitution is not a comment, and a `#`
  inside a double-quoted substitution belongs to the inner command.

## Verification

`test/smoke-test.ts` covers the destructive checker over substitutions, string
executors, comments and multi-line commands, and `test/workdir-guard-test.ts`
covers the same forms against paths outside the working directory. The full
`npm test` and `npm run typecheck` guard against changes to existing verdicts.
