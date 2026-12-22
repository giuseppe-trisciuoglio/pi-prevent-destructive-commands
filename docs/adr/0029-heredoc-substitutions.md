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

The scanner follows the shell syntax inside a substitution to find its end:
nested quotes (including `$'...'`), `$(...)`, `${...}`, arithmetic, backticks,
comments, escaped characters, here-strings, shifts, `case ... esac` and nested
heredocs. Comments are removed from the text passed to command analysis. Quotes
elsewhere in the heredoc body have no syntactic meaning and do not hide a
substitution. There is no fallback to the last `)` of the body.

An unterminated substitution produces no new substitution analysis, so the
previous verdict is retained. When heredoc extraction itself fails, its
existing whole-command fallback is unchanged.

The substitutions are checked also when the body itself is analysed as shell, a
program or SQL, because the outer shell runs them before the receiver starts,
whatever quotes surround them in the body.

When a substitution found by this scan causes the block, the reason ends with
advice to quote the delimiter (`<<'EOF'`) to write the text literally. A block
raised by the analysis of the body itself keeps its reason unchanged.

## Consequences

- Unquoted bodies containing `$(rm -rf /etc)`, `` `rm -rf /etc` ``,
  `${X:-$(rm -rf /etc)}` or a command substitution inside arithmetic expansion
  are checked by both guards, also when fed to Python, SQL, Node or a shell.
- Harmless substitutions such as `$(date)`, `$(git rev-parse HEAD)` and
  `` `npm test` `` remain allowed.
- Quoted delimiters, escaped substitutions, plain variables, arithmetic without
  a nested command substitution, and prose containing paths remain data.
- **Cost:** unescaped Markdown backticks in an unquoted body are now blocked
  when their content is, for example `` `/etc/nginx/nginx.conf` `` or
  `` `git push --force` ``, and so is a code fence with a blocked command.
  Agents write these often. The shell really runs this text and removes it from
  the file. Quoting the delimiter or escaping the backticks avoids the block.
- `git commit -F -` and `gh pr create --body-file -` prose without
  substitutions receives no new heredoc block. Independent git, SQL,
  sensitive-file and workdir rules keep their configuration.

## Known limits

This is a shell-expansion scanner, not a complete shell parser. A substitution
nested in escaped backticks is not analysed, so this body is allowed:

```sh
`echo \`docker system prune -af\``
```

## Verification

`npm run test:heredoc` and `npm run test:workdir-guard` cover dangerous and
harmless substitutions, the syntax listed above, prose that must stay data after
it, and interpreter and SQL bodies. `test:heredoc` also checks the text of the
block reason. The full `npm test` and `npm run typecheck` guard against changes
to existing verdicts.
