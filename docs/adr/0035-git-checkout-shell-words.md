# ADR 0035: Shell words for `git checkout` arguments

- Status: accepted
- Date: 2026-12-23
- Author: Giuseppe Trisciuoglio
- Issue: [#101](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/101), [#185](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/185), [#204](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/204)
- Related: [ADR 0033](0033-shell-comments.md), [ADR 0034](0034-nested-quote-readings.md)

## Context

`git checkout <tree-ish> <path>...` restores paths without `--`, so the guard
blocks a checkout with more than one positional argument. This needs the number
of arguments the shell passes to git. The token list cannot give it: partly
quoted names, unquoted expansions, redirect descriptors and comments are split
into several tokens, and everyday branch switches were blocked
(`git checkout origin/"$BRANCH"`, `git checkout main # it's a note`).
Rebuilding the words from the tokens failed repeatedly, because the tokens no
longer carry that information.

## Decision

`src/rules/shell-words.ts` scans the command line and gives every character its
shell word, if any, and its simple command. It follows quotes, `$'...'`,
backslashes, backticks, `${...}`, `$(...)`, process substitutions, comments,
redirects and separators. The scan remembers the last text and its result, so
a long command line with many git commands is scanned once.

The tokenizer keeps its token list and additionally records the source text and
the start position of each token (`tokenSource`). Only the git guard reads it,
and it reads the arguments of the git subcommand as shell words, also where a
redirect stands among them. For `git checkout`, the positional count, `.` and
the text after `--` are decided on the shell words when the word count is
certain: a separate `.` token inside a longer quoted word does not count, and
an empty word or quote remnant after `--` does not count either.
`--pathspec-from-file` is checked on the shell words and on the leading tokens
of the words, so a quoted option is still seen. Other git subcommands use the
same words for the options of the other subcommands. When the words are not
available, one token reader in `src/rules/args.ts` supplies the arguments,
skipping redirects with their whole target and balanced substitutions. Both
stop at the end of the git command, so an option of a later command in the same
chain does not block an earlier checkout or push. `git push --mirror` and
`--prune` and the `stash`, `reflog delete`, `remote` and `worktree remove`
checks still read the tokens up to the first operator, redirects included.
`git branch --contains`, `--no-contains`, `--merged` and `--no-merged` stay
listed as taking the next word, because git reads it as their value
(`--contains -df` fails with `malformed object name -df`).
`git branch --color` is not listed as taking a separate value, because git
takes one only when it is attached (`--color=always`). A trailing `--` under `xargs` or `parallel` is
blocked only when the git command is the command that delegation runs, up to
the first separator, newline or closing parenthesis; `xargs -I` and `xargs -J`
replace the placeholder instead of appending paths and stay allowed, except with
the `{}` placeholder, which the workdir guard blocks as an unresolved path.

`CommentScanner` in `src/comments.ts` follows the same syntax but reports
comment and quote spans, not words, and stays unchanged. So do the other guards.

When the words cannot be told apart, the positional rule does not apply and the
tokens alone decide `--`, `.` and `--pathspec-from-file`, read by the same
token reader, ignoring empty tokens so a quote remnant of a comment after `--`
does not count. A `.` token at the start of a shell word still blocks
(`git checkout ."/"`). Tokens after the first token that spans a newline are
dropped in that fallback when a `--` stands before it, so the quote kept from
a removed comment cannot pair with a quote on the next line and count as a
path. A single checkout operand that starts with `./` or `../`, ends with `/`
or is `.` is a path, unless it is the value of an option that takes a separate
value; `git checkout src` without a slash stays allowed, because it can be a
branch or a path. The `xargs` delegate range skips balanced substitutions in
its option values, so `xargs -P $(nproc) git checkout --` is seen like
`xargs -P 4 git checkout --`.

## Consequences

- Quoting, expansions, redirects and comments no longer add arguments to a
  branch switch, and quoted pieces do not create a separate `.`
  (`git checkout v"$MAJOR"."$MINOR"` is allowed).
- A path after a redirect or after `$(...)` is counted
  (`git checkout HEAD 2>/dev/null a.ts` is blocked).
- `git checkout --` with a trailing `--` is blocked when the git command is
the one delegated by `xargs` or `parallel`, because the paths come from
standard input; later commands in the same chain and `xargs -I` / `-J`
forms with a placeholder such as `%` stay allowed.
- A comment after `--` and an empty word after `--` no longer block
  (`git checkout main -- # it's a note`, `git checkout -- ""`), also when
another line follows the comment, even when that line contains a single quote.
- An option of a later command no longer blocks an earlier git command
  (`git checkout main && rm -f a.txt` is allowed), and `git branch --color -df x`
  is blocked.
- The shell syntax is now scanned in one more place, which has to stay in line
  with the tokenizer and `CommentScanner`.

## Known limits

- When a quote or an expansion is left open, or an argument spans lines, the
  positional rule is skipped (`git checkout main "a<newline>b" a.ts` stays
  allowed).
- An option or subcommand word printed by a substitution is not read:
  `git reset $(printf -- --hard)` is allowed although `main` blocked it, and
  `git clean $(printf -- -n)` is blocked.
- A checkout path written as `$'./src'` or `$(printf ./src)` is not seen as
  path-like.
- After a redirect, `git push --mirror`, `git push --prune` and
  `git reflog delete` are not seen (`git push >o --mirror origin`). A forced
  refspec (`git push origin +main`) is not detected.
- One reading of a command keeps the quote characters of a removed comment
  (ADR 0033). A final word made only of quote characters and backslashes is
  therefore not counted, so `git checkout main '`'` stays allowed. After `--`
  an empty word and an empty backtick pair are left out, so a comment with
  quotes after `--` no longer blocks, also when followed by another line without
  single quotes.
- Artificial forms still allowed although main blocks them: `git checkout
  ${DIR:-"."}`, `git checkout "$(echo ".")"`, `git checkout $'.'`,
  `git restore --pathspec-from-file --source -W --st`, and
  `git prune --expire 2>/dev/null -n`.
- The deprecated `xargs -i% git checkout % --` is
  blocked although it only switches branch.
- Where the `git` word itself sits inside a substitution, the rule applies only
  to the separate analysis of that substitution (ADR 0032).

## Verification

`npm test` covers the forms in `test/smoke-test.ts`, including the variants
from issue #185. A throw-away comparison
with real bash over 4000 generated argument lists found no command blocked where
bash passes one path, and 15 allowed where bash passes several, all ending in a
quoted or escaped backtick. A second one over 6000 commands with redirects
around `--` found no command with a path that `main` blocks and this rule
allows. For issue #204, generated commands with redirects, wrappers and later
commands were compared with `main`; the destructive forms it blocks on their
own and this rule allows had the destructive option inside a comment.
