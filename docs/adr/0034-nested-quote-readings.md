# ADR 0034: Nested quotes and `$'...'` in a further reading

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#163](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/163)
- Related: [ADR 0031](0031-analysis-failure-blocks.md), [ADR 0032](0032-command-substitutions.md), [ADR 0033](0033-shell-comments.md)

## Context

The tokenizer pairs quotes approximately: it closes a double-quoted text at the
first `"`, also when that quote belongs to a `$(...)` inside it, and it closes
`$'...'` at the escaped quote `\'`. An apostrophe in those places therefore
hides the commands that follow, and bash runs them:

```sh
echo "$(echo "it's")"; git reset --hard
msg="$(printf "it's %s" 5)"; docker compose down -v
gh pr comment 5 --body $'It doesn\'t work' && git reset --hard
```

Without the apostrophe the same lines are blocked. `rm -rf /etc` in the same
position was already blocked by the workdir guard, so the hole was only visible
with payloads that the workdir guard does not cover.

The first review of the shell-comment change tried to fix nested quotes in the
tokenizer: one attempt blocked `source "$(dirname "$0")/x.sh"`, the other hid
commands of a real script. The tokenizer, `src/heredoc.ts` and
`src/for-loops.ts` stay unchanged here too.

## Decision

`checkReadings` in `src/comments.ts` gains a third reading, after the present
reading and the reading without comments, and blocks when it blocks. In this
reading a complete `$'...'` and a complete double-quoted text that contains
`$(...)`, or a `${...}` or a backtick with a double quote inside, are each
replaced by the neutral word `x`. Only the outermost text is replaced, so a
nested quoted text never splits the span of the enclosing one.

The spans come from the same scanner that removes comments
(`CommentScanner`), which follows shell syntax: quotes, substitutions,
`${...}`, arithmetic, backticks, `case` and heredoc bodies. When the scanner
cannot decide, the reading is skipped and the earlier verdicts stand. The
reading is applied to the text without comments, so a comment and a nested
quote on the same line cannot hide a command together, and it runs at every
nesting level like the reading without comments.

The substitution inside a replaced text is still analysed on its own by the
present reading (ADR 0032); the new reading only reveals what follows it. A
command name or a path built from such a text (`"$(echo rm)" -rf x`,
`source "$(dirname "$0")/x.sh"`) therefore keeps the verdict of the present
reading.

## Consequences

- The three commands of the context are blocked, also with `docker compose
  down -v` and `git push --force`, separated by `;`, `&&` or a newline, and
  with several levels of nesting (`echo "$(echo "$(echo "it's")")"; git reset
  --hard`).
- The same holds when the inner double quote sits in a `${...}` or in
  backticks: `x="${y:-"it's"}"; git reset --hard` and
  ``echo "`echo "it's"`"; git reset --hard`` are blocked.
- `source "$(dirname "$0")/x.sh"`, `echo "$(echo "it's")"`, `echo
  "${y:-"it's"}"`, `printf $'it\'s\n'` and `"$(echo rm)" -rf x` stay allowed.
- `cd "$(git rev-parse --show-toplevel)"` stays blocked by the workdir guard,
  which cannot resolve that directory statically.
- No command that was blocked becomes allowed: the third reading is consulted
  only when both earlier readings allow the command.

## Known limits

- A double-quoted text whose `${...}` or backticks hold no double quote does
  not trigger the reading, and neither does an escaped `\"` alone:
  `curl "http://localhost:${p}/health"` keeps the verdict of the present
  reading.
- Where the scanner cannot decide, the hole remains, as for the reading
  without comments.
- An apostrophe written as `'\''` inside `bash -c '...'` split the script until
  issue #164: a string executor now analyses the whole joined word, so that
  form is no longer a limit (see ADR 0033).

## Verification

`npm run test:comments` covers the one-line and multi-line forms and the
`neutralizeQuotedTexts` substitutions. The verdict of both guards was compared
with `origin/main` on every command literal of the test files and on a
generated set of nested-quote forms executed in real bash with a harmless
marker: no command went from blocked to allowed.
