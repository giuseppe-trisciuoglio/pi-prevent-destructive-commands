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

Local path operands of `p4` are still checked: `p4 add /etc/x` and
`p4 edit ../x.c` stay blocked. A `//...` operand of any other command is
still a filesystem path: `cat //etc/passwd` stays blocked. A `//...` value
written after an output option or a redirection in a `p4` command is a local
file destination, not a depot spec, and stays checked.

## Consequences

- `p4 edit //depot/x.c`, `p4 sync //depot/main/...` and `p4 files //depot/...`
  are allowed by both guards.
- `p4 delete //depot/x.c` and `p4 obliterate -y //depot/x/...` stay blocked
  by the destructive-subcommand guard, which is unchanged.
- Client-syntax specs (`//client/...` mapped to local files) and depot-like
  syntaxes of other tools are out of scope and keep the previous behavior.
- Covered by regression tests in `test/workdir-guard-test.ts` and
  `test/smoke-test.ts`.
