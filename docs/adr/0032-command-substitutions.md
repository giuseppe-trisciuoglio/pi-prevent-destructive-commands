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

Both guards extract the content of every `$(...)`, backtick, `<(...)` and
`>(...)` substitution in the command text with that scanner, also inside
double quotes and `${...}`, skipping single-quoted text, `$'...'`, comments,
escaped characters and heredoc bodies. Each substitution is analysed as a
command, one nesting level deeper, with the same rules it would get on its
own; because a nested substitution is found by the analysis of its parent,
extraction runs once per text. An unterminated substitution keeps the present
verdict. When the block comes from a substitution, the reason says it was
found in a command substitution.

`checkCommand` also analyses the strings the workdir guard already knew:
`eval` joins its words with spaces, `trap` runs its first operand, `su
-c`/`--command`/`--session-command` and `npx -c` run their option argument,
`parallel` runs a single quoted command, and a here-string given to a shell
(`bash <<< "..."`) runs its operand. The detection is shared in
`command-analysis.ts`, so the two guards cannot drift apart again. Text that
cannot be resolved statically keeps its present verdict: `eval "$CMD"` stays
allowed exactly like `bash -c "$CMD"`, and `eval "$(ssh-agent -s)"` analyses
the substitution (allowed) without guessing its output.

The tokenizer now drops shell comments (a `#` at the start of a word, outside
`${...}` and not glued to a substitution), so `# use $(git reset --hard)` is
allowed like the shell reads it, and a `$(...)` inside double quotes is read
with its own inner quotes instead of ending at the first inner `"`.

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
  `# use $(git reset --hard)` keep their previous verdict.
- `trap 'rm -f "$tmp"' EXIT` gets the verdict of `rm -f "$tmp"` alone, as the
  plan requires.
- `echo 'run `git reset --hard` to undo'` stays allowed: a backtick inside
  single quotes is literal text.
- `echo "text" | bash` stays out of scope.

Known limits:

- `source` / `.` of script files, aliases, shell functions and commands built
  at run time from variables are unchanged.
- A `#` glued to a word or to a substitution is not a comment, and a `#`
  inside a double-quoted substitution belongs to the inner command.

## Verification

`test/smoke-test.ts` covers the destructive checker over substitutions, string
executors, comments and multi-line commands, and `test/workdir-guard-test.ts`
covers the same forms against paths outside the working directory. The full
`npm test` and `npm run typecheck` guard against changes to existing verdicts.
