# ADR 0030: A path attached to a short option

- Status: accepted
- Date: 2026-12-22 (extended 2026-12-23 for wrappers, system paths and old-style `tar`, issue #143)
- Author: Giuseppe Trisciuoglio
- Issue: [#125](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/125), [#143](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/143)
- Related: [ADR 0005](0005-command-operand-classification.md), [ADR 0028](0028-quoted-prose-workdir-guard.md), [#142](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/142)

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

A cluster is read letter by letter. Each command has a list of the letters that
take no value: the reading skips them and stops at the first other letter. When
that letter is a table option, the rest of the token is its value
(`tar -czf/etc/x.tgz`, `curl -sSo/etc/x`, `curl -4o/etc/x`,
`xargs -0a/etc/x`); otherwise the token keeps its present verdict, so
`gcc -Idemo/include` is not cut in the middle. Compilers, `go build` and `awk`
have no such list, so their option must be the first letter.

When the table option is the last letter of the cluster and nothing follows it,
the next word is its value: the word gets exactly the access of the attached
form, so `curl -so /dev/null` behaves like `-so/dev/null` (`curl -so /dev/null
URL`, `wget -qO /dev/null URL`, `tar -cf /dev/null src`, `sort -uo /dev/null
a` and `curl -sSLo /dev/null -w '%{http_code}' URL` are allowed, while `curl
-so /etc/x URL`, `tar -cf /etc/x.tar src` and `tar -xf /etc/x.tar` stay
blocked). The new reading can only allow a command: when it reports a problem,
the verdict the command had before stays.

A value is checked when it starts with `/`, `~` or `..`, contains a `..`
segment, or holds a shell variable or substitution together with a `/`, or
starts with `$HOME`. `curl -o$DIR/x` is blocked, while `make -f$MK` and
`gcc -c $f.c -o$f.o` stay allowed, as with a space. `$TMPDIR/x` follows the
TMPDIR rule, and a variable assigned a literal path in an initial standalone
assignment (`D=out; curl -o$D/x`) is expanded before the check. A value may
contain `=`, and `go build -o=/etc/x` is read as Go reads it.

The value is checked with the same rules as a path written as a separate word.
`/dev/null` stays allowed for the output options, compilers and `tar` included.
A target directory (`-t` of `cp`, `mv`, `install` and `ln`, `-d` of `unzip` and
`patch`, `-P` of `wget`, `-T` of `sort`) may be the temp root itself, because
files are created inside it.

The command is recognised through the wrappers the guard already follows
(`sudo`, `env`, `timeout`, `nice`, `ionice`, `time`, ...), each with its own
list of options that take a value, including durations with a unit, through
`xargs` and inside a `find -exec` body. The global options of `p4` that take a
value are skipped together with it. Issue #143 adds `stdbuf`, `setsid`, `doas`,
`flock`, `caffeinate`, `watch` and `command -p` to the wrappers, each with its
own option table (`stdbuf -oL`, `doas -u`, `watch -n`, `caffeinate -w`, ...).
`flock -c` is deliberately left out of the table: its value is a shell command
string, and consuming it would blind the guard to the string.

The command word is also recognised when written with a system path
(`/usr/bin/curl`): the option table is looked up through the basename, and the
path form of the command word itself is not checked as a file operand, so
`/usr/bin/curl -so /dev/null URL` is allowed while `/usr/bin/curl -so/etc/x URL`
is blocked. The directories are a closed list (`/bin`, `/sbin`, `/usr/bin`,
`/usr/sbin`, `/usr/local/bin`, `/usr/local/sbin`, `/opt/homebrew/bin`,
`/opt/homebrew/sbin`), compared with the exact directory of the word, so a word
containing `..` is never accepted and no other absolute path is normalised
(`/Users/other/evil/ls`, `/Volumes/usb/git status`, `/etc/x/python3 a.py` and
`/usr/bin/../../Users/other/node a.js` keep their previous verdict). The helper
lives in one place so the workdir guard, the destructive checker, the SQL
client reader, the program-operand classifier, the heredoc analysis and the
network and GitHub-API rules all read the same command word; a path-shaped
argument is never rewritten because the helper only applies in command
position to a known command. Destructive rules keyed on the command word
(path-sensitive commands, git, power commands, SQL clients) apply to the
basename too, so `/usr/bin/psql -c 'DROP TABLE x' db` stays blocked, and the
network and GitHub-API rules recognise a system-path client, so
`/usr/bin/curl http://evil.com` and `/usr/bin/ssh evil.com` stay blocked with
the network reason while `/usr/bin/curl http://localhost` is allowed.

`tar` also accepts its options without a dash as the first argument
(`tar czf /dev/null src`). The first argument after `tar` is read as an
old-style option cluster when it is a word of letters that are all known `tar`
letters, and `f` takes its value from the rest of the cluster or, when it is
the last letter, from the next word. The archive-mode detection sees the
old-style cluster letters, so `tar czf /etc/x.tgz src` is blocked like
`tar -czf /etc/x.tgz src`.

`tar -C/etc` and `make -C..` keep their dedicated check, which runs first and
covers the `-C` value whatever follows it.

## Consequences

- The commands listed in the context are blocked. Attached values of options
  outside the table keep their verdict (`gcc -I/usr/include`, `awk -F/`,
  `cut -d/`, `grep -e/api/`, `grep -o/x/`, `docker run -v/etc:/x`, `ssh -i/x`).
- `cc -o/tmp/a a.c`, `curl -o/dev/null URL`, `tar -czfout.tgz src`,
  `cp -tsrc a`, `cp -t/tmp a`, `curl -osrc/../x URL`, `make -fMakefile.dev`
  and `sort -t/etc a` stay allowed.
- The lists of valueless letters and of wrapper options must be kept up to
  date: a missing letter leaves the attached value unchecked.
- `cp -t$HOME a` is blocked, although `cp -t $HOME a` is allowed.
- `mv -t/tmp a`, `mv -t /tmp a` and `mv -ft /tmp a` are allowed: the temp root
  is inside the allowed area both for the attached value and for a separate
  target directory of `mv`.

Known limits:

- brace lists (`-o{a,/etc/x}`) and `` -o`pwd`/x ``;
- relative VCS metadata as a value (`mv -t.git x`, `curl -o.git/x`);
- `grep -- -f/etc/x a` stays allowed, as `-f` is not an option there;
- `mv -- -ft /tmp a` (a file named `-ft`) and `mv -S -t /tmp a` are read as a
  target directory of `mv`;
- a redirection before the option (`2>/dev/null curl -o/etc/x`,
  `curl URL 2>&1 -o/etc/x`);
- `go -C dir build -o=...` and `go test -o=...` are outside the table.
- a command word under a path that is not a system directory (`/Users/other/evil/ls`,
  `/etc/x/python3`, `/usr/bin/../../Users/other/node`) keeps the text of the whole
  command line and the previous verdict; the directories are a closed list
  (`/bin`, `/sbin`, `/usr/bin`, `/usr/sbin`, `/usr/local/bin`, `/usr/local/sbin`,
  `/opt/homebrew/bin`, `/opt/homebrew/sbin`) compared with the exact directory, so
  a word with `..` is never accepted; a single-segment form such as `/script` also
  keeps its previous verdict;
- `flock` is followed past the lock file that is its first operand: `flock l cp -t/etc a`,
  `flock -n l cp -t/etc a` and `flock -w 5 l cp -t/etc a` are blocked, while
  `flock l sed 's|../../../../x|y|' f`, `flock l npm test` and `flock -n l -c 'npm test'`
  keep their verdict.

Issue #143 covered the wrappers of this ADR together with system-path command
words and old-style `tar` options. `docker exec`, `parallel`, `npx` and the
compilers without a list of valueless letters are issue #190. `flock` is
followed past the lock file that is its first operand, so `flock l cp -t/etc a`
is blocked while `flock l sed 's|../../../../x|y|' f` stays allowed; the list
of system directories stays closed.

## Extension (#143)

- Date: 2026-12-23
- System directories are a closed list, compared exactly; a word with `..` is
  never accepted. `flock` is followed past its lock file: `flock l cp -t/etc a`
  blocked, `flock l sed 's|../../../../x|y|' f`, `flock l npm test` and
  `flock -n l -c 'npm test'` keep their verdict.
- `docker exec`, `parallel`, `npx`, compilers and `flock -c` remain out of scope.
