# ADR 0033: Shell comments

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#160](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/160)
- Related: [ADR 0031](0031-analysis-failure-blocks.md), [ADR 0032](0032-command-substitutions.md), [ADR 0034](0034-nested-quote-readings.md), issue [#164](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/164)

## Context

The tokenizer does not know comments, so an apostrophe or a quote in a comment
opens a quoted text that swallows the lines that follow. This script was
allowed:

```sh
# don't do this
git reset --hard
```

## Why not in the tokenizer

The first fix made the tokenizer skip comments. The tokenizer pairs quotes
approximately (nested quotes in `"$(...)"`, `$'it\'s'`), so a comment test
inside it can always meet a `#` that is not a comment and drop real commands.
The review of PR #162 found four such forms. `src/tokenizer.ts`,
`src/heredoc.ts` and `src/for-loops.ts` are therefore unchanged.

## Decision

`checkCommand` and `checkCommandWorkdir` read a command twice and block when
either reading blocks. Both readings are in `src/comments.ts`.

1. **Present reading.** The analysis used so far. At the top level only,
   *certain* comments are reduced first (`removeCertainComments`).
2. **Reading without comments.** `removeComments(command)`, analysed when it
   differs from the first text. It runs at every nesting level, so it also
   covers `bash -c`, `eval`, `$(...)` and heredoc bodies that are analysed.

The reason of the present reading is kept when it blocks. `for` loop values are
resolved for each reading. Verdicts of nested texts are cached for the duration
of one check, so two readings per level do not grow exponentially.

**Certain comments** come before anything hard to read: a strict scan from the
start accepts plain characters, `'...'`, `"..."` without `\`, `$` or backtick,
and `$NAME`. It stops for good at a backslash, a backtick, `(`, `)`, `<<`, `=~`
(`[[ $x =~ a|#b ]]`), a `[` right after a word character (`m[issue #5]=x`), any
other `$` or an unclosed quote. Such a comment loses its text but keeps its
quote characters (with the backslashes before them) and its `<<WORD`. The
present reading sometimes blocks only because these pair with something later,
and this keeps those blocks:

```sh
# don't
x="$(echo "it's")"
git reset --hard
```

**All comments** follows bash as far as it can: quotes, `$'...'`, `${...}`,
arithmetic, substitutions, backticks, `case` and heredoc bodies (left as they
are). Where it cannot decide, it leaves the rest of the text unchanged. It can
be wrong without hiding anything, because its reading only adds blocks.

## Consequences

- A comment can no longer hide the commands that follow in the cases of the
  issue, including `(ls)# it's`.
- A verdict that came from the words of a certain comment is gone:
  `ls # see /etc/hosts` and `# use git reset --hard to undo` are allowed.
- The second reading can block a command that was allowed before.
- A script given to a shell `-c` option is the whole word, with its adjacent
  quoted and escaped pieces joined as the shell joins them; the same joined
  reading is used for `eval`, `trap`, `su -c`/`npx -c`, `parallel`,
  `watch`/`strace`/`ltrace` and here-strings. So
  `bash -c 'echo '\''a'\''; git reset --hard'`,
  `bash -c 'echo '"'"'a'"'"'; git reset --hard'` and
  `bash -c '# don'\''t` followed by a newline and `git reset --hard` are
  blocked, while `bash -c 'grep '\''git reset --hard'\'' notes.md'` stays
  allowed. A form that bash itself rejects as a syntax error runs nothing and
  keeps the verdict of main: `bash -c 'echo it'\''s; git reset --hard'` is
  still allowed.

## Known limits

- Prose in a comment that follows something not certain keeps its verdict:
  `echo "$x"`, newline, `# use git reset --hard` is blocked.
- Misreadings of the tokenizer that involve no comment were unchanged here:
  `echo "$(echo "it's #1")"; git reset --hard` and
  `gh pr comment 5 --body $'It doesn\'t work\n\nCloses #12' && git reset --hard`
  were allowed. ADR 0034 blocks them with a third reading.
- Where the reading without comments gives up, a later comment can still hide
  commands: `let x=1<<2`, newline, `# don't`, newline, `git reset --hard` is
  allowed.
- A watch, strace or ltrace script whose first piece is empty
  (`watch ''"git reset --hard"`) is still allowed, as in 1.9.0.
- A block that came only from the words of a certain comment no longer covers an
  unrelated misreading after it: `# see /etc/hosts`, newline, `echo $'it\'s'`,
  newline, `git reset --hard` was allowed, as it always was without the comment.
  ADR 0034 blocks it.
- Interactive zsh, where `#` is not a comment by default, is out of scope.

## Verification

`npm run test:comments`.
