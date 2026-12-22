# ADR 0033: Shell comments

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#160](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/160)
- Related: [ADR 0031](0031-analysis-failure-blocks.md), [ADR 0032](0032-command-substitutions.md)

## Context

The tokenizer does not know comments, so a quote or an apostrophe inside a
comment opens a quoted text that swallows the lines that follow. Agents write
such comments all the time:

```sh
# don't do this
git reset --hard
```

On main this script is allowed: the apostrophe opens a quote, `git reset
--hard` lands inside it, and the re-analysis of the quoted text runs as a
string executor that finds nothing. The same happens with `# don't worry`
before `docker compose down -v`, with a trailing `ls # it's fine`, and with a
double quote or a backtick in the comment text.

A first attempt on PR #159 removed comments inside the tokenizer with a wrong
test for the start of a word and hid real commands: in
`echo "a"#b; git reset --hard` the `#` is not a comment, because it follows a
closing quote and stays part of the shell word. That attempt was reverted.

## Decision

A comment starts at an unquoted, unescaped `#` that begins a shell word, and
ends before the next newline. The tokenizer, the substitution and heredoc
scanners of `src/command-analysis.ts` and the `for` loop scanner of
`src/for-loops.ts` share one function, `isShellCommentStart` in
`src/tokenizer.ts`, so there is one definition of a comment.

The function decides from the raw input: the `#` begins a word when it is the
first character of the input, or the previous raw character is an unescaped
blank or newline, or one of `;`, `&`, `|`, `(`, `<`, `>`. A `#` right after a
quote, a backtick, a `}`, an escaped blank, or an escaped operator (an odd
number of backslashes before the previous character) does not begin a word,
and neither does a `#` right after a `)` — the parenthesis rule keeps main's
reading whatever the parenthesis closes. A newline preceded by a
backslash-newline continuation does not begin a word, so
`echo \` newline `#x` keeps `#x` literal. Inside `${...}`, `$((...))` and
`((...))` a `#` is never a comment: the tokenizer tracks these contexts while
it scans, and each scanner keeps its own nesting context.

Inside an unquoted backtick substitution the comment ends at the closing
unescaped backtick, not only at the newline: the tokenizer tracks the open
backtick, so `` x=`ls #`; rm -rf /etc `` stays blocked while an unbalanced
backtick in a comment (`# a \` tick`) still skips the whole line. The heredoc
extractor also skips comments: a `<<` inside a comment, also after a real
heredoc, does not open one.

The scanners combine the shared function with their own quote-aware word
state, which they already tracked before this change. When the tokenizer
cannot decide, it keeps the previous reading: if the naive pairing of a
double-quoted segment closes the quote at a `"` that really belongs to a
substitution inside the quotes (`"$(git log --format="%h # %s")"`), comment
detection is suspended until the true end of the quoted region, so a `#`
inside such text is never read as a comment. The newline after a comment ends
the command as usual, and the comment text is never analysed.

## Consequences

- Every script of the issue table is now blocked, also with a double quote or
  a backtick in the comment, with a shebang, `set -e`, `if`, loops, a heredoc
  before or after the comment, and inside `bash -c '...'` and `$(...)`.
- Real comments no longer produce verdicts from their prose: `ls # see
  /etc/hosts`, `grep '#' a` and `echo "#5 don't"` keep the verdict of the rest
  of the line.
- The change only allows commands whose blocked verdict on main came from
  comment text that bash itself never runs; commands blocked on main whose
  destructive part the shell would actually execute stay blocked. The verdicts
  were compared against main over the commands of the test files and a
  generated corpus, and validated against real bash with harmless marker
  twins: no twin that real bash executes became allowed.
- Known limits: `(ls)# it's` still hides the next lines, as on main, because
  the `#` after a `)` is not read as a comment; `((true); true) # it's` and
  `echo $((true); echo) # it's` read as arithmetic, so the `#` is literal and
  the apostrophe swallows what follows; `$'it\'s'` keeps the reading of main.
- Interactive zsh, where `#` is not a comment by default, stays out of scope.
