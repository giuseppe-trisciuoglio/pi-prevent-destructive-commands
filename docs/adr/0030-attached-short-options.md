# ADR 0030: A path attached to a short option

- Status: accepted
- Date: 2026-12-22 (extended 2026-12-23 for wrappers, system paths and old-style `tar`, issue #143)
- Author: Giuseppe Trisciuoglio
- Issue: [#125](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/125), [#143](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/143), [#213](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/213)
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
  `curl`, `sort`, `patch`, `gcc`, `cc`, `clang`, `g++`, `ld`, `go build` and
  `p4`; `-O` and `-P` of `wget`; `-t` of `cp`, `mv`, `install` and `ln`; `-d`
  of `unzip` and `patch`; `-f` of `tar` when the command creates or updates an
  archive; `-T` of `sort`;
- read access: `-T` of `curl`; `-f` of `tar` otherwise; `-f` of `grep`, `awk`
  and `make`; `-a` of `xargs`; `-x` and `-d` of `p4` in global position (before
  the subcommand only; after it `-d` is the description text of `submit` and
  `change`, see ADR 0025).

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
`xargs` and inside a `find -exec` body (`p4 print -o/etc/x //depot/x.c` is
blocked behind `sudo -u bob`, `timeout 30`, `find -exec` and in the system
path form, while `p4 print -oout.c //depot/x.c` and
`p4 print -o src/out.c //depot/x.c` are allowed). The global options of `p4`
that take a value are skipped together with it. Issue #143 adds `stdbuf`, `setsid`, `doas`,
`flock`, `caffeinate`, `watch` and `command -p` to the wrappers, each with its
own option table (`stdbuf -oL`, `doas -u`, `watch -n`, `caffeinate -w`, ...).
`flock -c` is deliberately left out of the table: its value is a shell command
string, and consuming it would blind the guard to the string.

A command word written with a system path (`/usr/bin/curl`) is replaced by its base name once, before any rule of the destructive checker or the workdir guard runs, so both forms get the same rules. This happens only when the word is certainly run as a command (first word of a command, after a wrapper with its options and operands, or the command of `find -exec` or `xargs`) and the base name is a command the guard knows, or `p4` (ADR 0025). A redirect target, a lock file of `flock`, an option value or an argument keeps its path and is checked as a path; so does any doubtful case (after `)`, after `command -v`, `sudo -e` or `sudo -l`, behind `parallel`, behind an unlisted wrapper such as `docker exec`) and any command the guard does not know (`/usr/bin/which`, `/bin/date`, `/usr/bin/aws`). The system directories are a closed list (`/bin`, `/sbin`, `/usr/bin`, `/usr/sbin`, `/usr/local/bin`, `/usr/local/sbin`, `/opt/homebrew/bin`, `/opt/homebrew/sbin`), compared with the exact directory of the word, so a word with `..` is never accepted (`/Users/other/evil/ls`, `/usr/bin/../../Users/other/node a.js`).

Replacing the word in the token list keeps every index, so the per-token information (attached values, glued tokens, quoted operators, source positions) stays valid. Reading the base name rule by rule was tried first and dropped: rules that still read the original word were skipped while the path check on it was gone, which allowed writes over system programs, wrappers written with a path and writes into `.git`.

Behind `stdbuf`, `setsid`, `doas`, `flock`, `caffeinate`, `watch` and `command`, a power command, a piped SQL client or a string executor is recognised only where the option tables find the command, so `stdbuf -oL grep reboot app.log` and `command -v shutdown` stay allowed while `doas reboot` and `stdbuf -oL shutdown now` are blocked. The network guard skips the lock file of `flock` (`flock l curl https://example.com` is blocked).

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

## Extension (#143)

- Date: 2026-12-23
- Scope: the wrappers above, system-path command words and `tar` options without a dash.
  `docker exec`, `parallel`, `npx` as a wrapper and compilers without a list of valueless
  letters are issue #190; `flock -c` strings are not analysed.
- Known limits kept from before: `watch` is followed only to block, `tar cfz /dev/null src`
  (`f` not last) stays blocked, and a lock file named like a command (`flock halt npm test`)
  is read as one.

## Extension (#213)

- Date: 2026-12-23 (second pass after the functional review: program calls, redirects after
  keywords, delegates with options, short-option clusters, other classified tools and
  linear scan cost)
- Scope: inline programs and command strings behind the wrappers.

The inline-program analysis of the workdir guard (the `-c`/`-e` operand of `node` and
`python3`, with the write-path, shell-call and home/parent-join checks) and the destructive
checker's program calls (`execSync`, `os.system`, `subprocess` with `shell=True`) now run for
every interpreter the wrapper reader (`commandHeadAt` in `src/rules/command-words.ts`) finds
as the command of its simple command, not only at a command start or after a shell keyword.
The same reader also classifies the program or pattern operands of the other tools the guard
already knows (`awk`, `grep`/`rg`/`ag`, `ruby`, `perl` and `deno eval`), so `env awk '{print
$1 / 2}' f.txt`, `env grep '/api/' src` and `ruby -e 'File.delete("/etc/x")'` behind a prefix
get the verdict of the plain command (allowed, allowed, blocked).

The reader looks through the wrappers and their option tables, variable assignments and
redirections in any order (`X=1 2>/dev/null env node -e …`, `sudo -u root 2>/dev/null node -e
…`), also after a shell keyword (`do`, `else`, `{`), and accepts a variable or substitution as
the duration of `timeout` (`timeout "$N" curl …`), which the network guard uses to find the
client it protects. Redirections are peeled with the shared redirect reader of
`src/rules/args.ts`: a redirect written after a keyword or a group brace (`for f in a b; do >
out.txt python3 -c …; done`, `{ > out.txt node -e …; }`) counts like one at the line start,
and a word that is only a redirect target (`> python3 -c …`) is not taken for the command.

Delegation (`xargs`, `parallel`, `find -exec`) is read with its own options: `commandHeadAt`
skips them through the same option table, both in the outer token list and in the delegate
the delegation recurses into (the workdir guard passes the delegate's leading options down,
and the checker finds the command from the outer list). So `xargs -n 1 python3 -c
'open("/etc/x","w")'`, `find . -exec python3 -c 'open("/etc/x","w")' \;` and `xargs -n 1
node -e 'execSync("git reset --hard")'` are blocked like the plain commands, while harmless
programs behind a delegate (`xargs node -e 'const re=/^[a-z]+\d$/; …'`, `xargs python3 -c 'x
= 10 // 3; print(x)'`, `xargs -I{} node -e 'console.log("{}")' < f`) are allowed like the
plain program. The flag that decides whether printed output is data (`console.log("/x")`) is
taken from the delegation's own command for a delegate, so a delegate does not turn printed
data into a path; the tokens that feed the `exec`/line-executor tests are scanned after the
command word with a cached suffix scan, so a command with many lines or many prefix words
grows linearly (3000 lines of `X=1 node -e …`: 68 ms against 69 ms on the previous release;
3000 lines of `sudo -u a nice -n 5 node -e …`: 124 ms against 157 ms).

The destructive checker treats the command strings of `flock -c` / `--command` and
`env -S` / `--split-string` like a `bash -c` script: the string is analysed as a command,
wherever the option stands in the simple command, behind a wrapper, an assignment or a
redirect, and in the system-path form. Short options written in one cluster are read letter
by letter with the wrapper's option table, so `env -iS 'git reset --hard'` and `flock -nc
'rm -rf ..' l` are blocked, an attached value (`env -S'git reset --hard'`) is read, and a
letter that takes a value before the command letter (`env -uS …`) consumes the rest of the
cluster as its value. Harmless strings keep their verdict (`flock l -c 'npm test'`,
`env -iS 'node a.js'`).

Known limits: a command not listed in `WRAPPER_COMMANDS` is not followed (`chronic python3 -c
…` keeps its previous verdict); the separate value of a `parallel` option outside the xargs
option table (`parallel -j 2 python3 -c …`, where `-j` is not a value letter there) is read
as the command word, so the program behind it keeps the previous verdict; `xargs -u` is not
in the option table either; a program behind a delegation that prints a path is treated as
data only when the delegation itself is not captured.

Compared with the previous release over 12,580 generated lines, no command blocked before
becomes allowed except where the same command without the prefix (or with a numeric
duration) is allowed, and no harmless command becomes blocked except where the same command
without the prefix is also blocked.
