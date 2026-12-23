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
(`>|`, `>&`, `<&`, `<<` included, as the tokenizer splits them). The
exemption lasts until the next operator that is not part of a redirection.

Every command position accepted before issue #131 is still accepted,
including a function body or a `case` branch written on one line. The
shared wrapper option tables add the wrapped forms: a wrapper with
arguments (`timeout 30`, `sudo -u bob`), `xargs` without options, `flock`
past its lock file and a `find -exec` body. A system path form
(`/usr/bin/p4`) is recognised here and in the same replacement of the
command word that the other rules use, so `/usr/bin/p4 delete` reaches the
destructive guard. `p4` is not added to the list of command words that
other rules use to decide whether a text is a command. A wrapper whose
command cannot be read (a variable or a substitution among its words) adds
no exemption.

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
- no argument word of the `p4` command contains `$`, `{` or a backtick,
  tested before any option-value skip, so a variable or brace expansion
  cannot hide an option (`p4 print $O ...`, `p4 print {-q,-o} ...`,
  `p4 print -o $OUT //depot/a.c`, `p4 -c $CL sync //depot/...` stay
  blocked). The target of a redirection is not an argument, so
  `p4 files //depot/... > "$OUT"` is allowed; the target itself is checked
  as before.

Accepted cost: a depot spec next to a harmless substitution stays blocked,
as on `main`. Likewise `p4 edit -c $CL //depot/x.c` and
`p4 edit "//depot/$BRANCH/x.c"` stay blocked.

Local path operands of `p4` are still checked: `p4 add /etc/x` and
`p4 edit ../x.c` stay blocked. A `//...` operand of any other command is
still a filesystem path: `cat //etc/passwd` stays blocked.

Redirections (operator, descriptor number and target) are removed from a
`p4` command before its options are read, so
`p4 files > out.txt //depot/...` is allowed and a target is never exempt.
The command stops being read, leaving the rest without exemption, when a
redirection stands between an option and its value, or before an attached
global path (`> log -x/etc/x`) or before a cluster holding `o`
(`> log -qo`, `> log -ofile`).

Only `-o` is an output option of `p4` (besides the long `--output` forms
the guard already knew), so `p4 fstat -Ol //depot/x.c` is allowed. In a
cluster the first `o` is the option. Letters before it are readable when
they are in the flag list `G I V a h s t q k K A`; the value of a readable
cluster is checked as a write path through the table of ADR 0030
(`p4 print -ko/etc/x //depot/x.c` is blocked). A cluster with another
letter before `o` and a path-like value (starting with `/`, `~` or `..`,
or holding `..`) exempts nothing. An attached value that holds a `/` or
starts with `.` also keeps the next word without exemption, as before
(`-o.git/config`).

The values of the global options `-x` and `-d` name local files
(`p4 -x //etc/passwd files` stays blocked, also after other global options:
`p4 -c cl -x //etc/passwd files`). `-d` after the subcommand is a different
option: on `submit` and `change` its value is free text
(`p4 submit -d "fix //depot/x.c"` is allowed, its value included), read
separate, attached or quote-joined, and a value holding a variable or a
substitution keeps the command non-plain.

## Known limits

The word test is static, so a few spellings that only a deliberate author
writes can still slip through, and `main` already allows equivalent routes
(`alias gh=cat; gh api /etc/passwd`): an array literal holding the whole
command (`A=(p4 x //etc/passwd)` followed by a use of the array), `$_`, a
wildcard that expands to an option (`p4 print -? //etc/x //depot/x.c`),
and nested `eval` writing the command as data. The exemption protects
against mistakes, not against a deliberate evasion.

Forms that stay blocked:

- `xargs` with any option (`xargs -n 1 p4 edit //depot/x.c`);
- `{}` next to the spec, or a second `-exec` in the same `find`;
- a redirection before `p4` (`> out.txt p4 files //depot/...`);
- `fstat -Ro`, and `-o` that takes no value (`p4 stream -o //streams/main`,
  `p4 change -o -d "fix //depot/x.c"`);
- wrappers without an option table such as `strace`, `gtimeout` or
  `docker exec`, also `watch` and `sudo -u $USER`;
- a literal `$` in a description, and `changelist -d`;
- the system path form right after `)` on the same line
  (`case x in a) /usr/bin/p4 sync //depot/...;; esac`,
  `f() { /usr/bin/p4 sync //depot/...; }`).

Forms that are allowed although they should not be:

- a redirection between `p4` and a destructive subcommand
  (`p4 2>/dev/null delete //depot/x.c`): the destructive guard does not read
  past it, and the spec is now exempt for the workdir guard;
- an attached `-o` value without `/` and not starting with `.` is not
  resolved, so a symbolic link of that name is not followed.

## Consequences

- `p4 edit //depot/x.c`, `p4 sync //depot/main/...` and `p4 files //depot/...`
  are allowed by both guards.
- `p4 delete //depot/x.c` and `p4 obliterate -y //depot/x/...` stay blocked
  by the destructive-subcommand guard, also in the system path form, except
  for the redirection listed in the known limits.
- Client-syntax specs (`//client/...` mapped to local files) and depot-like
  syntaxes of other tools are out of scope and keep the previous behavior.
- Covered by regression tests in `test/workdir-guard-test.ts` and
  `test/smoke-test.ts` and `test/system-path-test.ts`.
