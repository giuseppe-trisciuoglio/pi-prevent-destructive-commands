# ADR 0025: Perforce depot specs are not filesystem paths

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#100](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/100)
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
operands of `p4` that start with `//` as non-file operands, with the same
mechanism as the endpoint operands of API clients. `p4` counts only in
command position (behind wrappers such as `sudo`/`env`, after shell
operators, or inside `bash -c`), and the exemption lasts until the next shell
operator.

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
  `-b -c -C -d -H -L -p -P -Q -r -u -v -x -z`, or the boolean `-G -V -s -t -a -h`);
  an unknown one (`-F`, `-Gx`) makes that command's specs non-exempt.

Accepted cost: a depot spec next to a harmless substitution stays blocked,
as on `main`.

Local path operands of `p4` are still checked: `p4 add /etc/x` and
`p4 edit ../x.c` stay blocked. A `//...` operand of any other command is
still a filesystem path: `cat //etc/passwd` stays blocked. A `//...` value
written after an output option or a redirection in a `p4` command is a local
file destination, not a depot spec, and stays checked, also in grouped
form (`-qo`). The same applies to the values of the global options `-x` and
`-d`, which name local files (`p4 -x //etc/passwd files` stays blocked,
also after other global options: `p4 -c cl -x //etc/passwd files`); `-d`
after the subcommand is a different option (`p4 submit -d "text"` stays
allowed).

## Consequences

- `p4 edit //depot/x.c`, `p4 sync //depot/main/...` and `p4 files //depot/...`
  are allowed by both guards.
- `p4 delete //depot/x.c` and `p4 obliterate -y //depot/x/...` stay blocked
  by the destructive-subcommand guard, which is unchanged.
- Client-syntax specs (`//client/...` mapped to local files) and depot-like
  syntaxes of other tools are out of scope and keep the previous behavior.
- Covered by regression tests in `test/workdir-guard-test.ts` and
  `test/smoke-test.ts`.
