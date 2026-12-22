# ADR 0030: A path attached to a short option

- Status: accepted
- Date: 2026-12-23
- Author: Giuseppe Trisciuoglio
- Issue: [#125](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/125)
- Related: [ADR 0005](0005-command-operand-classification.md), [ADR 0028](0028-quoted-prose-workdir-guard.md)

## Context

A file name can be written attached to a short option (`curl -o/etc/x`) or as a
separate word (`curl -o /etc/x`). Only the separate form was checked: the
attached form starts with `-`, so it was never read as a path. On 1.7.0 the
commands `curl -o/etc/x URL`, `sort -o/etc/x a`, `p4 -x/etc/passwd files`,
`cp -t/etc a`, `mv -t/etc a`, `tar -cf/etc/x.tar a`, `curl -T/etc/passwd URL`,
`wget -O/etc/x URL`, `unzip -d/etc a.zip`, `patch -d/etc`, `grep -f/etc/x a`
and `make -f/etc/x` were allowed, while the same commands with a space after
the option were blocked.

Checking every attached value is not possible statically: for many commands an
attached value is not a path (`gcc -I/usr/include`, `awk -F/`,
`grep -e/api/`, `sed -es/a/b/`, `cut -d/`, `docker run -v/etc:/x`,
`ssh -i/x`). Deciding per command which short options take a file or directory
keeps those forms allowed.

## Decision

The workdir guard keeps a per-command table of short options whose attached
value is a file or directory, with the access kind of each option:

- write access (`redirect`, so `/dev/null` stays a discard sink): `-o` of
  `curl`, `sort`, `patch`, `gcc`, `cc`, `clang`, `g++`, `ld` and `go build`;
  `-O` and `-P` of `wget`; `-t` of `cp`, `mv`, `install` and `ln`; `-d` of
  `unzip` and `patch`; `-f` of `tar` when the command creates or updates an
  archive; `-T` of `sort`;
- read access: `-T` of `curl`; `-f` of `tar` otherwise; `-f` of `grep`, `awk`
  and `make`; `-a` of `xargs`; `-x` and `-d` of `p4` in global position (before
  the subcommand).

An attached value is checked only when the option is in the table of the
command being run. Every other attached option keeps its present verdict, so
the forms listed in the context stay allowed.

An attached value is checked only when the option is in the table of the
command being run. Every other attached option keeps its present verdict, so
the forms listed in the context stay allowed.

The option is read from the token in two ways. In the cluster reading the
option is the last letter of a run of letters followed by a value that starts
with a non-letter (`tar -czf/etc/x.tgz`, `curl -sSo/etc/x`): the table letters
are the only ones known to take a value, so when another table letter appears
earlier in the cluster the reading is ambiguous and the present verdict is
kept. In the first-letter reading, used only when the cluster reading does not
apply, a token whose first letter is a table option has its value in everything
after that letter (`curl -osrc/../../../x`): without it, a value that begins
with letters would push its own letters into the cluster and a traversal that
leaves the working directory later would go unnoticed. The first-letter reading
never touches options outside the table, so `gcc -Lfoo/../../lib` and
`gcc -Iinclude/../../x` keep their verdict.

A value is checked when it starts with `/` or `~`, starts with `..`, contains a
`..` segment, or holds a shell variable. A variable is treated exactly like the
same word written after a space: the value goes through the same path check, so
an unresolvable variable (`curl -o$HOME/x`) is blocked, `$TMPDIR/x` follows the
TMPDIR rule, and a variable assigned a literal path in an initial standalone
assignment (`D=out; curl -o$D/x`) is expanded before the check. Every other
value is relative inside the working directory and needs no check. The value is
checked with the same rules as a path written as a separate word: `/dev/null`
stays allowed for output options, the system temp directories keep their
present exceptions, and the globs and brace lists inside the value are handled
like in any other path.

The command is recognised through the same wrappers the guard already follows
(`sudo`, `env`, `timeout`, `nice`, ...), through `xargs` (both the delegation
target and the options of `xargs` itself) and inside a `find -exec` body.

`tar -C/etc` and `make -C..` keep their dedicated check, which runs first and
covers the `-C` value whatever follows it.

## Consequences

- Every command that was allowed on 1.7.0 with an attached file name is
  blocked, except the options whose value is not a path, which keep their
  verdict (`gcc -I/usr/include`, `awk -F/`, `cut -d/`, `grep -e/api/`,
  `grep -o/x/`, `docker run -v/etc:/x`, `ssh -i/x`).
- `cc -o/tmp/a a.c`, `curl -o/dev/null URL`, `tar -czfout.tgz src`,
  `cp -tsrc a`, `cp -tsrc/lib a`, `curl -osrc/../x URL`, `make -fMakefile.dev`
  and `sort -t/etc a` stay allowed.
- Known limits: a cluster whose earlier letters belong to an option outside
  the table is read by its last letter, so `curl -Ab/etc/x` (where `-A` takes
  a user agent) resolves to a non-table letter and the first-letter reading is
  not used, so it stays allowed. A value that begins with letters and holds no
  traversal or variable (`gcc -oout.bin`) is indistinguishable from a cluster
  and is not checked. These limits only concern values that would resolve
  inside the working directory.
- No command allowed before for another reason changes verdict: the check
  only adds blocks, and only for the options of the table.
