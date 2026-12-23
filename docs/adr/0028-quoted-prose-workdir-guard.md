# ADR 0028: Quoted prose in the workdir guard

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#110](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/110), [#135](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/135), [#122](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/122), [#127](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/127)
- Updated: 2026-12-23

## Context

A quoted argument with whitespace, passed to a command that treats it as data,
was split into words and scanned as a command line. Prose such as
`echo "done / see notes"` or `notify-cli send agent-1 "done / see notes"` was
blocked because the lone `/` between words resolves outside the working
directory.

The same scan also protects against executing the quoted string as a command
(`bash -c "cat /etc/passwd"`, `unknown-runner "cat /etc/passwd"`). A list of
executor commands alone cannot cover every program that runs its string
argument, so the change must only allow, never block.

## Decision

Two rules apply to a quoted argument with whitespace in the generic branch of
`checkCommandTokens`:

1. **Text commands.** The operands of `echo` and `printf`, and the text options
   of `gh` (`--title`/`-t`, `--body`/`-b`, `--notes`/`-n`, `--message`/`-m`,
   `--comment`/`-c`, `--description`/`-d`) on `pr`, `issue`, `release`, `repo`
   and `label`, are data: the argument is neither split nor checked as a path.
   `echo` and `printf` are also recognised after `then`, `do`, `else`, `{` and
   `(` when the enclosing compound commands are balanced.
2. **Every other command.** Only a lone slash is text. The string is analysed
   as before, but a word made only of `/` between two other words is ignored —
   implemented by removing lone-slash words before the nested analysis — when
   the first word of the string is not a known command (shell builtin, file,
   delete, wrapper or interpreter command of `src/config.ts`, directory
   commands such as `ls`, `tar` or `make`, the command runners `doas`,
   `busybox` and `chroot`, plus classified text tools; assignments, `!`,
   quotes and backslashes do not hide it) and
   the string contains no shell structure (`;`, `&`, `|`, `(`, `)`, `<`, `>`,
   `{`, `}` or a newline), so a second command inside the string is never
   prose. `notify-cli send agent-1 "done / see notes"` is allowed;
   `notify-cli send agent-1 "cat /etc/passwd"`, `foo "ls / x"`,
   `foo "a; ls / x"` and `notify-cli send agent-1 "done / see /etc/hosts"`
   stay blocked.

No exemption of either rule applies when:

- the argument contains a shell expansion (`isExpandableToken`, `$NAME`,
  `${`, `$(`, backtick), or an earlier word of the line is expandable;
- the string is analysed at a nested level (inside `bash -c '...'` and the
  like), where the outer pipe, redirect or shell is no longer visible;
- the simple command also contains a string executor command
  (`STRING_EXECUTOR_COMMANDS` in `src/config.ts`: shells, `eval`, `ssh`,
  `watch`, `xargs`, `parallel`, `su`, `find`, `docker`, `kubectl`, `npx`,
  `tmux`, `script`, ...), or `echo`/`printf`/`gh` is not at the start of the
  simple command (after assignments);
- the output of the text's simple command, or of a matched enclosing group,
  subshell, loop or `if`, reaches a pipe, a stdout file redirect or a
  substitution. Pipes and redirects belonging to unrelated commands do not
  count. `>&2`, `1>&2`, `2>&1`, stderr-only file redirects and stdout or stderr
  redirects to `/dev/null` do not send the text to a file; combining a
  stdout-to-stderr duplication with a stderr file redirect stays disqualified;
- a shell, `eval`, `source` or `.` runs as a command on the command line.
  Their names used as operands, as in `which bash`, and `.` as an operand, as
  in `ls .`, do not count;
- `exec` sits at a command position and any redirect appears on the line,
  because its redirect changes the output of later commands. A subcommand named
  `exec` after a wrapper (`sudo docker exec`, `timeout 60 pnpm exec`) does not
  count;
- the line has a quoted or escaped operator (`";"`, `\;`), a `2>` glued to the
  previous word or to `)`, or an unclosed backtick, because the end of the text
  command cannot be located with certainty;
- `alias`, `unalias`, `function` or a function definition (`(` directly
  followed by `)`) appears anywhere on the command line, so
  `alias echo=eval; echo "cat /etc/passwd"` stays blocked.

The end of the text's simple command skips `$(...)`, `<(...)` and `<&-`, so a
redirect or pipe written after them is still seen.

Unbalanced compound keywords, `case` patterns, functions and other structures
that cannot be matched with certainty receive no new exemption. The previous
decision remains as a fallback, so commands already allowed by main keep their
verdict even when their enclosing syntax is outside the new analysis.

The `gh` text options are compared exactly (`-b`, `--body`, `--body=` with the
value attached by the tokenizer); an option sharing only the first letter is
not a text option. `-d` is not a text option on `gh release`, where it is the
boolean `--draft` and the next word is an asset to upload. The argument is judged as a whole shell word
(`joinedWord`); the fallback analysis is the untouched nested analysis of
main (`checkNested(token)`).

Apart from the explicitly closed `exec`-redirect hole, this change can only
allow a command. A quoted argument that reaches exemptions through a path
(`cat "/etc/my file"`, `cat "../../../../my file"`) stays blocked, and commands
allowed by main stay allowed through the previous-decision fallback. The branch
predicate is unchanged, and the rules only skip checks inside the whitespace
branch.

## Quoted leading tilde

In bash, a word whose leading `~` is written inside quotes (`'~/x'`, `"~4 px"`) is
literal when the shell first reads it. It can still be expanded later, when the
text reaches another shell. The guard therefore reads such a word as `./~...`,
resolved against the working directory, only when all of these hold. In every
other case the word keeps the home-expansion reading it had before.

- The tool is not `powershell`: its cmdlets expand `~` inside quotes too.
  `src/index.ts` passes this to `checkCommandWorkdir` explicitly.
- The word belongs to the command line itself, not to text analysed as nested
  (a command or process substitution, a string given to another command).
- Its simple command has no string executor and is not `rm`, `rmdir`, `unlink`,
  `shred`, `del` or `erase`.
- The line scan in `src/rules/quoted-tilde.ts`, run once per command line with
  quotes and backslashes removed, finds no shell, interpreter, `eval`, `source`,
  `.`, `trap`, `alias`, `wsl` or other listed runner anywhere on the line. A
  trailing `.exe` and version digits are ignored (`powershell.exe`,
  `python3.11`). The lists are separate from the shared ones, so other verdicts
  do not change.
- The line does not contain `HOME` (`cat "$HOME${f#\~}"` builds the home path
  from the quoted word).
- No assignment has a value with a space (`MSG="a test" $SHELL -c ...`), which
  would hide the command that follows it from the scan.
- If the line contains `$`, a backtick, `|`, `<` or `>`, every command on it is
  in a short list of commands that do not run their input (`echo`, `printf`,
  `cat`, `ls`, `grep`, `sort`, `tee`, `cd`, ...). This covers variables, loops,
  pipes and scripts written and then run on the same line, including runners the
  first list does not name.

The paths of the `read`, `write` and `edit` tools are unchanged. The tokenizer
records per token array which tokens start with a quoted `~`.

- Allowed: `echo "~4px"`, `echo "~4 px"`, `echo '~/x'`, `cat "~/x"`,
  `echo a~4`, `echo "~/x" | grep x`, `echo "~4px" && npm test`.
- Blocked: `cat "~/../../x"`, `cat ~/x`, `rm -rf "~/x"`, `echo "~/x" | sh`,
  `for f in "~/x"; do bash -c "cat $f"; done`, `$SHELL -c "~/x"`,
  `flock l -c "~/x"`, `cat "~/x"; bash build.sh`.

### Known limits

Wrong blocks, the same verdict as before this change:

- Some quoted forms are not covered: `cat "~/a b"`, `cd "~/x"`, `D="~/x"`,
  `dd if="~/x" of=y`, `cat "~"/x`.
- Text given to a listed executor: `git commit -m "~4px"`,
  `npm install "~1.2.3"`.
- A listed name anywhere on the line, also in prose (`echo "~4px at top"`), and
  a pipe or redirect next to a command outside the short list
  (`echo "~4px" > f && git add f`). A quoted `>` counts as a redirect
  (`gem install rails -v '~> 7.0'`).
- Any line containing `HOME` or an assignment with a spaced value.

Gaps:

- Programs that expand `~` themselves are read as if they did not:
  `gpg -o "~/x"`, `emacs "~/.bashrc"`, `ansible-playbook -i "~/hosts"` are
  allowed.
- The check covers one command line. A file written now and run by a later tool
  call (`echo "~/x" > run.sh`) is allowed.
- The runner lists cannot be complete: a runner they do not name, given the
  quoted word as its own argument on a line with none of the characters above,
  is allowed.

## Quoted escaped paths

A backslash before `/` is literal inside both quote styles, so the first shell
leaves `echo "\/etc\/hosts"` as text. `xargs`, `read` and a second shell remove
the backslash, and the path becomes real.

The workdir guard checks only the text that reaches such a consumer:

- the arguments of `echo` and `printf` piped to it through the same pipeline,
  also from an enclosing group, subshell or loop and through commands in between;
- the here-string of the consumer;
- a variable assigned on the same line, when it is part of one of those texts,
  of a `-c` command string or of an `eval` argument.

Inside a loop, group or subshell that receives the text, a consumer counts only
when it reads the stdin of that construct: it has no `<`, here-string or heredoc
of its own, it is not inside `$(...)`, and if it follows a pipe, the first
command of that pipeline is `cat`, `sort`, `uniq`, `head`, `tail`, `tr`, `tee`,
`grep` or `sed` without a file operand.

A variable's value is forgotten after `read`, `unset` and `for` with its name. A
prefix assignment (`RE=x rg ...`) and an assignment inside `(...)` or `$(...)`
do not set it for the commands outside. After `&&` or `||` the earlier value is
read together with the new one. A value or consumed text longer than 100,000
characters is not read.

The text is taken as the first shell passes it on. For a shell and for `eval` it
is analysed as a nested command, so its quotes and backslashes are read as the
second shell reads them; a block counts only when the same text without its
backslash words is allowed. For `xargs` and `read` it is split into words and
each word that loses a backslash is checked as a path. `read -r`, `xargs -0`
and `xargs -d` remove nothing and get no reading, and neither does a word with
`$(...)` or backticks, whose substitutions are analysed as commands already.
The check only adds blocks.

### Consequences

- The three commands of issue #127 are blocked in both quote styles.
- Text that reaches no consumer keeps its verdict, as do patterns of other
  commands (`find src -name '*.ts' | xargs grep -l "\/api\/v1"`).
- Printed text piped to `xargs` or `read` is checked even when the command only
  prints it, so `echo "\/etc\/hosts" | xargs echo` is blocked.
- Commands between the text and the consumer are assumed to pass it on, so
  `echo '\/api' | rg -l -f - src | xargs wc -l` is blocked although `rg` replaces
  the text.

### Known limits

- Text that travels through a file, a process substitution or a function is not
  followed (`echo "\/etc\/hosts" | tee l.txt; xargs cat < l.txt`,
  `done < <(echo ...)`, `echo ... | f`).
- Only `echo`, `printf` and the consumer's here-string are sources, so
  `cat <<< "\/etc\/hosts" | xargs cat` and the words of a `for` list are not.
- A variable run as a command or a script is not read (`$CMD`, `sh "$CMD"`,
  `. $CMD`, `source <(echo "$CMD")`), and neither are `+=`, arrays and
  `${CMD:-x}`.
- A redirect or here-string before the command is not followed
  (`<<< "\/etc\/hosts" xargs cat`, `2>/dev/null xargs cat <<< "\/etc\/hosts"`).
- `busybox`, `parallel` and a consumer inside the `-c` string of the piped shell
  (`| sh -c 'xargs cat'`) are not recognised.

## Consequences

- `echo "done / see notes"`, `echo "done / see /etc/hosts"`,
  `notify-cli send agent-1 "done / see notes"` and
  `gh pr create --body "Closes #9 / see notes"` are allowed.
- `echo "a / b"; ls 2>/dev/null`, `echo "a / b" && ls | head`,
  `if true; then echo "a / b"; fi`, `which bash && echo "a / b"` and
  `echo "a / b" >&2` are allowed. Loops and groups without an output capture
  are allowed too, while expansions still disqualify them.
- `bash -c "cat /etc/passwd"`, `ssh host "cat /etc/passwd"`,
  `watch "cat /etc/passwd"`, `sudo bash -c "cat /etc/passwd"`,
  `npx concurrently "cat /etc/passwd"`, `unknown-runner "cat /etc/passwd"`,
  `echo "cat /etc/passwd" | bash`, `echo "cat /etc/passwd" > run.sh`,
  `{ echo "cat /etc/passwd"; } > run.sh`,
  `while true; do echo "cat /etc/passwd"; done | sh`,
  `(if true; then echo "cat /etc/passwd"; fi) | sh` and `echo "x" > /etc/x`
  stay blocked. `exec > run.sh; echo "cat /etc/passwd"` is now blocked too.
- `echo "$(cat /etc/passwd) / x"` stays blocked: an expansion disqualifies both
  rules.
- `foo "a; ls / x"`, `foo "x && cat / y"`, `foo "a | cat / y"` and
  `alias echo=eval; echo "cat /etc/passwd"` stay blocked.

### Known limits

These were blocked before and are now allowed:

- `printf -v cmd "cat /etc/passwd"; $cmd`: `-v` stores the text in a variable.
- `enable -n echo; echo "cat /etc/passwd"`, with a different `echo` on `PATH`.
- A string whose first word is not a known command but runs what follows it
  (for example `ncdu`), when its only path outside the boundary is a lone `/`.
- K1: files or commands named like braces can fake a construct, as in
  `{ echo "cat /etc/passwd"; ls > }; ls > {; } > r.sh`.
- N1: a shell after a leading redirect is not seen as running, as in
  `2>/dev/null bash r.sh; echo "cat /etc/passwd"`. The text itself does not
  reach that shell.

### Remaining false positives

New allowances are withheld when compound commands cannot be matched with
certainty, including unbalanced keywords and `case` patterns. Existing allowed
decisions are preserved by the fallback.

- N3: `exec 2>&1; echo "a / b"` and `ls > f; exec node x; echo "a / b"` are
  blocked, because any redirect on the line counts for `exec`.
- `echo >&2 "see /etc/hosts"`, with the redirect before the text, stays blocked.
- A line with a quoted operator keeps the verdict of main, for example
  `find . -name x -exec ls {} \;; echo "a / b" >&2`.

Prose passed as a quoted argument to a command outside rules 1 and 2's text
case is still blocked when it contains an absolute path
(`notify-cli send agent-1 "done / see /etc/hosts"`), and quoted prose handed
to a string executor (`git tag -a v1 -m "a / b"` beyond the existing git
message exemption, or `xargs -I{} echo {}` with prose) keeps the verdict of
main. These are accepted: the nested analysis costs false positives, while
removing it for unknown commands would let any program that executes its
string argument read outside the boundary.
