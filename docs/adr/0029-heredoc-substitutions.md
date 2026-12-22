# ADR 0029: Command substitutions in unquoted heredoc bodies

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#126](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/126)
- Related: [ADR 0027](0027-interpreter-heredoc-program-scan.md)

## Context

Heredoc extraction treats a body fed to a data sink as text rather than a shell
command line. That removed false positives from prose, but it also skipped the
command substitutions that the shell performs before passing an unquoted body
to the receiving program. Both `$(rm -rf /etc)` and its backtick form could
therefore execute without either command guard analysing the substitution.

Quoted delimiters are different: the shell passes their bodies through without
expansion. Plain variables and paths mentioned in prose are also not commands,
so analysing the whole body again would reintroduce the false positives that
heredoc extraction removed.

## Decision

For every body whose delimiter is unquoted, the shared heredoc analysis
extracts complete command substitutions and passes each one to the same
recursive command callback used for an executed body. Consequently
`checkCommand` and `checkCommandWorkdir` analyse the substitution one nesting
level deeper with their existing rules and working-directory tracking.

The scanner recognizes `$(...)` and backticks, including those nested inside
`${...}` and arithmetic expansion. A `$((...))` form is arithmetic rather than
a command substitution, but command substitutions inside it are still
extracted. Backslash-escaped `$(` and backticks are literal.

A parenthesized substitution ends at its balanced closing parenthesis.
Parentheses inside single or double quotes do not affect the balance, and
backslash-escaped characters are skipped. Outside quotes, a `#` at the start
of a word begins a comment extending through the end of the line; its quotes
and parentheses are ignored. Comments are removed before recursive command
analysis so an apostrophe or other quote in a comment cannot hide a later
command. A hash inside quotes or within a word is not a comment.

A nested `$()` inside double quotes is scanned recursively with its own quote
state. A `${...}` expansion inside double quotes is likewise scanned with
independent quotes, including nested command and parameter expansions. Quotes
elsewhere in the heredoc body have no syntactic meaning and do not hide a
substitution. Backtick substitutions end at the next unescaped backtick.

When an unquoted `case` word or `<<` occurs inside a parenthesized
substitution, the scanner does not attempt to parse that shell structure. The
substitution extends through the final `)` of the heredoc body, ensuring that
case-item parentheses or a nested heredoc cannot leave a later command outside
the analysed text.

An unterminated substitution produces no new substitution analysis: the shell
reports a syntax error and runs nothing, so the previous verdict is retained.
When heredoc extraction itself fails, its existing whole-command fallback is
unchanged.

A body already analysed as shell because an executor receives it is not scanned
again for substitutions. SQL analysis and Python or Node literal analysis keep
their existing behavior. Text outside complete substitutions is never sent to
command analysis by this change.

## Consequences

- Unquoted data bodies containing `$(rm -rf /etc)`, `` `rm -rf /etc` ``,
  `${X:-$(rm -rf /etc)}` or a command substitution inside arithmetic expansion
  are checked by both guards.
- A quoted parenthesis, a comment containing quotes or parentheses, a nested
  substitution or parameter expansion with independent quotes, a `case`
  statement, and a nested heredoc cannot truncate a substitution and hide a
  following destructive command.
- `$(echo "issue #5")`, `$(git log -1 --format="%h (%an)")` and
  `$(echo a#b)` remain allowed.
- Multiple heredoc bodies are inspected in their extracted order, including a
  substitution in the second body.
- Harmless substitutions such as `$(date)`, `$(git rev-parse HEAD)` and
  `` `npm test` `` remain allowed.
- Quoted delimiters, escaped substitutions, plain variables, arithmetic without
  a nested command substitution, and prose containing paths remain data.
- Ordinary prose supplied to `git commit -F -` or `gh pr create --body-file -`
  receives no new heredoc block. Independent git, SQL, sensitive-file and
  workdir rules retain their existing configuration and responsibilities.

The accepted limit is that this is a shell-expansion scanner, not a complete
shell parser. Its delimiter rules intentionally cover parentheses, quotes,
backslashes and backticks; unsupported whole-heredoc forms continue to use the
conservative fallback already provided by extraction.

## Verification

`npm run test:heredoc` and `npm run test:workdir-guard` cover dangerous and
harmless dollar and backtick substitutions, parameter and arithmetic nesting,
quoted parentheses, comments and literal hashes, recursive quote state,
`case` statements, nested heredocs, escaped forms, quoted delimiters,
unterminated substitutions, plain variables and paths, multiple heredocs, SQL
and interpreter bodies, and ordinary commit and pull-request prose. The full
`npm test` and `npm run typecheck` guard against changes to existing verdicts.
