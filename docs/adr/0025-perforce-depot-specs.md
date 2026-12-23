# ADR 0025: Perforce depot specs are not filesystem paths

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#100](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/100), [#131](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/131)
- Related: [ADR 0008](0008-api-endpoint-arguments.md), [ADR 0005](0005-command-operand-classification.md)

## Context

The workdir guard treats any token containing `/` as a path. Almost every
`p4` command names files in depot syntax (`//depot/...`), which is an address
on the Perforce server, not a path on the local file system. The guard
therefore blocked the canonical form of `p4` commands: `p4 edit //depot/x.c`,
`p4 sync //depot/main/...` and `p4 files //depot/...` were reported as
outside the working directory, even though destructive subcommands already
have their own guard.

## Decision

`collectPerforceDepotSpecIndices` in `src/rules/workdir-guard.ts` marks the
operands of `p4` whose whole shell word matches a depot-spec allowlist as
non-file operands, with the same mechanism as the endpoint operands of API
clients. `p4` counts only as a whole shell word in command position
(behind wrappers such as `sudo`/`env`, after shell operators, or inside
`bash -c`), never glued to a neighbour and never as a redirect target
(`>|`, `>&`, `<&`, `<<` included, as the tokenizer splits them), and the
exemption lasts until the next shell operator. The command head is the
one the shared wrapper option tables find, so a wrapper with arguments
(`timeout 30`, `sudo -u bob`), a delegate (`xargs`, `flock` past its lock
file) and a `find -exec` body all count, and a system path form
(`/usr/bin/p4`) counts through the same replacement the other command
rules use. A wrapper whose command cannot be read (a variable or a
substitution among its words) gives no exemption.

The allowlist is `//` followed by letters, digits, spaces and
`_ . - / @ # , % * + = : ~`. Any other character (`$`, backtick, `{`, `(`,
`;`, `&`, `|`, `<`, `>`, quotes, backslash, newline) keeps the analysis of
`main`. A depot spec written with quoted segments is judged on the joined
word (`//depot/"my dir"/x.c` is allowed).

The decision is taken on the whole shell word, so a glued fragment that
starts with `//` does not exempt a word that begins differently
(`p4 add src"//../../../../etc/passwd"` stays blocked). Plainness is decided
per `p4` command: a plain command's specs stay exempt even when a command
follows it (`p4 edit //depot/x.c && echo ok`), while a non-plain command's
specs are dropped without affecting a later plain one.

The exemption does not track where a substitution opens or closes; that
pairing can be fooled. Instead the whole command line must be plain where
substitutions are concerned, and each `p4` command must be plain where its
options are concerned:

- no token anywhere on the line contains a backtick or `$(`, quoted or not,
  and `eval` does not run in it;
- no option word of the `p4` command is written with glued quoted segments
  (`-"x"`);
- every global option before the subcommand is a known one (value options
  `-b -c -C -d -H -L -M -p -P -Q -r -u -v -x -z`, or the boolean `-G -V -s -t -a -h -I`);
  an unknown one (`-F`, `-Gx`) makes that command's specs non-exempt.
- no word of the `p4` command contains `$`, `{` or a backtick, tested
  before any option-value skip, so a variable or brace expansion cannot
  hide an option (`p4 print $O ...`, `p4 print {-q,-o} ...`,
  `p4 print -o $OUT //depot/a.c`, `p4 -c $CL sync //depot/...` stay blocked).

Accepted cost: a depot spec next to a harmless substitution stays blocked,
as on `main`. Likewise `p4 edit -c $CL //depot/x.c` and
`p4 edit "//depot/$BRANCH/x.c"` stay blocked.

Local path operands of `p4` are still checked: `p4 add /etc/x` and
`p4 edit ../x.c` stay blocked. A `//...` operand of any other command is
still a filesystem path: `cat //etc/passwd` stays blocked. A `//...` value
written after an output option or a redirection in a `p4` command is a local
file destination, not a depot spec, and stays checked, also in grouped
form (`-qo`), while the command itself goes on after the redirection
(`p4 files > out.txt //depot/...` is allowed, and its redirect target
stays checked). A value attached to `-o` is checked as a write path
through the per-command table of ADR 0030, in every form
(`p4 print -o/etc/x //depot/x.c`, `p4 print -qo/etc/x //depot/x.c`,
also behind wrappers, in `find -exec` and in the system path form),
while a value inside the workdir stays allowed. Only `-o` is an output option of `p4`, so a clustered
form whose letters carry no `o` (`p4 fstat -Ol //depot/x.c`) reads the
following operand as a spec. The same applies to the values of the global
options `-x` and `-d`, which name local files (`p4 -x //etc/passwd files`
stays blocked, also after other global options:
`p4 -c cl -x //etc/passwd files`); `-d` after the subcommand is a
different option: on `submit` and `change` its value is free text
(`p4 submit -d "fix //depot/x.c"` is allowed, its value included), read
separate, attached or quote-joined like other message options, and a
value holding a variable or a substitution keeps the command non-plain.

## Known limits

The word test is static, so a few spellings that only a deliberate author
writes can still slip through, and `main` already allows equivalent routes
(`alias gh=cat; gh api /etc/passwd`): an array literal holding the whole
command (`A=(p4 x //etc/passwd)` followed by a use of the array), `$_`, a
wildcard that expands to an option (`p4 print -? //etc/x //depot/x.c`),
and nested `eval` writing the command as data. The exemption protects
against mistakes, not against a deliberate evasion.

## Consequences

- `p4 edit //depot/x.c`, `p4 sync //depot/main/...` and `p4 files //depot/...`
  are allowed by both guards.
- `p4 delete //depot/x.c` and `p4 obliterate -y //depot/x/...` stay blocked
  by the destructive-subcommand guard, which is unchanged.
- Client-syntax specs (`//client/...` mapped to local files) and depot-like
  syntaxes of other tools are out of scope and keep the previous behavior.
- Covered by regression tests in `test/workdir-guard-test.ts` and
  `test/smoke-test.ts`.
