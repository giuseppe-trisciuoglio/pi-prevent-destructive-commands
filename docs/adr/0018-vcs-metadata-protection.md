# ADR 0018: VCS metadata directories are read-only inside the working directory

- Status: accepted
- Date: 2026-12-05
- Author: Giuseppe Trisciuoglio
- Issue: [#79](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/79), [#181](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/181), [#188](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/188), [#189](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/189), [#231](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/231), [#232](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/232)

## Context

The workdir guard confines operations to the working directory but allows
destructive operations inside it. `rm -rf .git` (and `.hg`, `.svn`) was
therefore allowed, although it destroys the whole repository history. Git and
the other tools must keep reading these directories, so the protection is about
non-read access only. It follows the same family as the installed-skills
handling (readable, not writable; see
[ADR 0002](0002-workdir-guard.md)) and the temp-root rule
([ADR 0010](0010-temp-root-read-access.md)).

## Decision

- **Exact segment match.** A path segment exactly equal to `.git`, `.hg` or
  `.svn` (`VCS_METADATA_DIRECTORIES` in `src/config.ts`) at any depth below the
  working directory is protected: `.git/config`, `packages/sub/.git`,
  `vendor/x/.hg/store`. `.gitignore`, `.gitattributes`, `.github`, `foo.git`
  and `my.git/` do not match.
- **Case-insensitive names.** Segments are compared case-insensitively, also in
  the glob matcher (`.GIT`, `.Git/hooks`, `.G*`, `.[Gg]it`), because macOS and
  Windows file systems treat `.GIT` as `.git`. Git does the same with
  `core.protectHFS` and `core.protectNTFS`. The match stays exact per segment:
  `.GITHUB`, `.Gitkeep` and `foo.GIT` are allowed.
- **Read allowed, everything else blocked.** In `src/rules/path-utils.ts`,
  `isOutsideCwd` blocks every access other than `"read"` (so `"write"` and
  `"redirect"`: deletion, move, copy target, redirect, `chmod`, `truncate`,
  `dd of=`, the `write`/`edit`/`apply_patch` tools). Both gates share this layer:
  the destructive checker through `checkPathSensitive` (`rm`, `rmdir`, `unlink`,
  `shred`, `find -delete`) and the workdir guard through `checkPathInsideWorkdir`.
- **Working directory only.** The check applies to paths inside the boundary
  directory and runs before the temp-directory exception, so a project that
  lives under a temp directory is protected, while `rm -rf /tmp/clone/.git`
  (outside the working directory) keeps its current treatment. Segments of the
  working directory itself are ignored.
- **Globs and brace lists.** For a glob, the resolved prefix is checked
  literally and every segment after it is matched as a shell glob against the
  protected names. Wildcards at the start of a segment do not match dot-files
  (bash default), so `rm -rf *`, `*.log`, `dist/*` and `.cache*` stay allowed,
  while `.g*`, `.gi?`, `.*`, `.[a-z]*`, `.git/*` and `*/.git` are blocked. Brace
  lists are expanded first (`{.git,dist}`, `.{git,cache}`).
- **Repository-root rule, deletions only.** `rm`, `rmdir`, `unlink` and `shred`
  also block a target that is an existing directory directly containing `.git`,
  `.hg` or `.svn` (`rm -rf .`, `rm -rf ../<cwd-name>`, `rm -rf packages/sub`
  when `packages/sub/.git` exists). Only the target itself is checked with
  `existsSync`; there is no recursive walk, so `rm -rf packages` is allowed when
  only `packages/sub` is a repository. A glob or a brace list without a glob is
  expanded for the repository-root rule (`rm -rf packages/*`, `rm -rf
  packages/s*`, `rm -rf {packages/sub,dist}`, `unlink packages/*`), without a
  dot-file rule change: `*` still does not match `.git` itself, and
  `rm -rf dist/*`, `rm -rf {dist,build}`, `rm -rf packages/plain/*` stay allowed.
  Intermediate directories of the expansion are not checked, so
  `rm -rf packages/*/node_modules` is allowed. `cp x .`, `mv a/b .`,
  `chmod -R u+w .`, `touch .` and `tar -C .` are not deletions and stay allowed.
- **What a glob match counts.** Only directories can be repository roots, so
  plain files are ignored. Wildcard segments match case-sensitively, as the shell
  does by default; the VCS names themselves stay case-insensitive. Nothing is
  expanded outside the working directory, except on the way down to it from an
  ancestor.
- **Symlinks matched by a glob.** `rm` and `unlink` remove a matched link, not
  its target, so `rm -rf node_modules/*` after `npm link` is allowed. A link in
  an intermediate segment is followed (`links/*/sub`). A trailing slash
  (`links/*/`) is treated as following the link, so a link to a repository is
  blocked. This is a cautious choice; the behaviour of `rm` for this form was not
  tested. A literal operand (`rm -rf node_modules/mylib`) is unchanged.
- **Expansion bound.** One expansion budget per deletion command and per
  possible current directory (`rm`, `rmdir`, `unlink`, `shred` and
  unrestricted `find ... -delete`): at most 100000 directory entries read
  (`MAX_GLOB_ENTRIES`) and 4096 matching directories examined
  (`MAX_GLOB_DIRECTORIES`) in total, so a command with many wide operands
  stays bounded. The walk of one expansion is a generator (`globWalk` in
  `src/rules/path-utils.ts`) that yields after each directory entry read and
  each directory examined and stays suspended between turns, so a resumed
  walk continues exactly where it stopped, at any depth, with nothing read
  twice and nothing skipped. One loop (`scanDeleteExpansions` in
  `src/rules/path-sensitive.ts`, used by `checkPathSensitive` for the
  deletion commands and by `checkFindDelete` for `find`) gives each
  unfinished generator a share of the remaining budget, then goes on with
  the unfinished ones and all that is left, until the budget or the
  generators end; every open directory is closed in a `finally` block, also
  when the loop stops early (`return()` on the generators). A brace word
  without a glob, such as `dist` in `{dist,build}`, is not an expansion, uses
  no share and is only checked literally. Repository roots found within the
  budget are blocked, so `rm -rf wide/*/* packages/*`, `rm -rf many/* mixed/*`,
  `rm -rf node_modules/* {dist,build,coverage,.cache}` (repository in the last
  `node_modules` entry) and `rm -rf big/*/* dist/*` (repository in the last
  entry of a two-level glob) stay blocked whatever the operand order, as
  long as the expansions together fit in the budget. When the budget runs out
  the rest is not examined and the command keeps today's verdict (allowed
  unless another rule blocks it): blocking it would stop ordinary clean-ups
  of large folders. An empty alternative of a brace list (`{dist,build,}`) is
  not read as the current directory; `./{dist,build,}` still expands `./` and
  is blocked in a repository root.
- **`find ... -delete` start paths.** When the expression contains no test that
  restricts the matches by name or path (`-name`, `-iname`, `-path`, `-ipath`,
  `-wholename`, `-regex`, `-iregex`), the repository-root rule applies to every
  start path: `find . -delete`, `find . -type f -delete`,
  `find . -mindepth 1 -delete` and `find packages/sub -delete` are blocked in a
  repository root. Start paths are expanded like deletion operands, globs and
  brace lists included, so `find packages/* -delete`, `find packages/s* -delete`
  and `find packages/{sub,plain} -delete` are blocked too while
  `find dist/* -delete` stays allowed. A filtered deletion stays allowed
  (`find . -name "*.log" -delete`); the residual risk of a match inside `.git`
  is accepted and documented here. The simple scan treats a test anywhere in the
  expression as restricting, so `find . -delete -name a` and
  `find . -name a -o -delete` keep their previous verdict although `find` would
  evaluate them as unrestricted deletions; the segment rule is applied to the
  start paths regardless (`find .git -delete` and
  `find packages/sub/.git -type f -delete` are blocked).
- **Write targets without a slash.** The workdir guard only analysed tokens that
  look like paths; a bare write operand (`mv .git x`, `chmod -R 000 .git`) is now
  checked as a path too. `dd of=<path>` is checked on the value after `of=`
  (previously the whole `of=...` word was resolved as a relative file name),
  with `"redirect"` access so that `of=/dev/null` stays a valid discard sink.
- **Redirects do not hide deletion operands.** `checkPathSensitive` and the
  workdir guard's write-target scan skip a redirect and its target instead of
  ending the operand scan at the first shell operator, using the shared
  `argumentsAroundRedirections` helper in `src/rules/args.ts` that the git
  guards use too. Operands after a redirect are checked like the ones before
  it, so `rm -rf >/dev/null .git`, `rm -rf 2>/dev/null .git`,
  `rm -rf 2>&1 .git`, `rm -rf &>/dev/null .git`, `rm -rf 2>/dev/null /etc`
  and `rm -rf 1>/dev/null /etc` are blocked, while the redirect target itself
  is not an operand and `rm -rf dist 2>/dev/null`, `rm -rf 2>/dev/null dist`
  and `rm -rf dist >/dev/null 2>&1; ls .git` stay allowed. The whole target
  word is skipped in any order, including text before and after substitutions,
  variables, backticks and quoted pieces (`logs/$(date +%F).log`,
  `$(x)/file`, `$(x)$(y).log`, `$(x)-$(y).log`, `"$D"/$(x).log`), also when a
  leading substitution is followed by more text, after `>>`, `2>` and `&>` and
  with several redirects; descriptors and chained redirection operators (`2>>`,
  `2>&1`, `&>`, here-strings and process substitutions) are skipped with their
  targets. The source word scan is cached per token list (`WeakMap`), so long
  redirect-heavy command lines scale linearly (timing test in
  `test/vcs-metadata-test.ts`). A quoted or escaped redirect operator is an
  operand, not a redirect (`rm -rf ">" .git`, `rm -rf \> .git`), while quoted or
  escaped `;`, `|`, `&`, `(` and `)` still end the deletion operand scan as before
  (`find dist -exec rm -f dist/x \;` followed by `cat .git/HEAD`). The separate
  write-operand scan follows the `find` grouping rule below.
  Other guards that still stop
  at the first shell operator (git stash/reflog/remote/worktree subcommand
  checks, `crontab`, `systemctl`/`init`, registry and cloud CLIs, AWS, non-git
  VCS CLIs and `gh` subcommands) are unchanged and keep their previous verdicts.
- **Clobber and combined writes.** The clobber operator and the combined
  descriptor write followed by a file name are checked with write access like
  the plain redirect, so `echo x >| .git/config`,
  `echo x >& .git/hooks/pre-commit` and
  `echo x >| ~/.agents/skills/a/SKILL.md` are blocked, attached, spaced and
  quoted forms included. A following word that is a descriptor number or a
  dash stays a descriptor operation (`>&1`, `>&2`, `2>&1`, `>&-`, `1>&3`), and
  the same two writes to a workdir file or to `/dev/null` stay allowed.
- **Remaining option writes and parsed `find` actions.** The write-operand table
  covers `cp`/`mv -t` and `--target-directory`, the `patch -r`/`--reject-file`
  reject output, `tar --one-top-level=DIR` during extraction, and dashed or
  old-style `tar` clusters containing both `C` and `f`, including `-Cxf`.
  `--one-top-level` has an optional attached value, so a separate following word
  is not consumed as its directory. `patch --dry-run` adds no reject-file write.
  An escaped or quoted `;` terminating one action no longer ends the write scan:
  each later `-exec`, `-execdir`, `-ok` and `-okdir` action in the same `find`
  command is visited. Escaped or quoted parentheses, before or after an
  action, are kept as expression grouping rather than mistaken for a command boundary;
  a real subshell still ends the scan. These checks add a block only when read
  access is allowed but write access is not, leaving unresolved operands and
  existing verdicts intact.
- **Completed directory-stack pairs.** After a statically resolved `pushd` with
  exactly one plain folder and no option, a plain `popd` reached through the
  same unconditional chain restores the saved candidate directories for a
  following `&&` continuation. Thus `pushd .git && ls && popd && touch src/x`
  is allowed. Any option, stack selector or missing operand clears the saved
  entries: `pushd -n .git && popd && touch x` stays blocked because `popd`
  enters the folder that `pushd -n` merely added to the stack. If the pop is
  conditional, has operands or options, or its success is not required by the
  following command, every previously visited directory remains a candidate.
  `cd .git && ls || true; touch src/x` remains blocked: when `cd` and `ls`
  succeed, `touch` really runs in `.git`, so allowing it would open a gap.
- **Printed commands and here-string data.** At top level, a statically scanned
  string literal supplied directly as the first argument to Node
  `console.debug`/`error`/`info`/`log`/`warn` is data when its output is not
  captured, as is a literal `cat <<< ...` word. A template literal containing
  `${` gets no exemption; a static template does, and ordinary quotes containing
  those characters remain data. The line must have no shell, `eval`, `source`
  or other executor from the shared `LINE_EXECUTORS` list, and no `exec` with a
  redirect; the producing interpreter itself does not count as another executor.
  Actual interpreter execution such as `execSync`, command substitutions,
  nested command analysis, output pipes or captured files, and here-strings
  given to shells retain the command analysis. Thus an `exec > a.sh` followed by
  a later shell running that file, and a function whose output is evaluated by
  an `eval` on the same line, cannot use either exemption.
- **Inline Node and Python programs.** `src/rules/program-calls.ts` reads an
  inline Node or Python program once, skipping comments, and returns the string
  literals that are an argument of a write or a shell call. The workdir guard
  checks a literal of a write call (Node `fs` deleting, writing, moving,
  creating or permission-changing calls, `mkdtemp` included; Python `shutil`
  delete/move/copy calls, `os` remove/unlink/rmdir/rename/replace/mkdir/
  makedirs/truncate/chmod/symlink calls, `open` and pathlib `Path` calls with a
  writing mode, and the pathlib methods such as `unlink()`, `write_text()`,
  `mkdir()`, `rename()` and `open("w")`) with the VCS segment rule, even when the
  path has no slash. A literal passed to `exec`, `execSync`, `os.system`,
  `os.popen`, `asyncio.create_subprocess_shell` or `subprocess` with
  `shell=True` is analysed as a shell command by both guards, substitutions
  included, with the same working directory, depth limit and git/network guard
  options as a `bash -c` string. A `${...}` interpolation of a JavaScript
  template is an unknown value, written `_` in the checked text. These checks are
  added to the earlier checks of program literals, which are unchanged.
- **Heredocs.** A program read by `node` or `python3` from a heredoc, directly,
  after a shell keyword or through a script that the line writes and runs, gets
  the same checks. In an unquoted heredoc the program is the text the shell
  gives to the interpreter: `\\`, `\$`, `` \` `` and a line continuation are
  resolved, and each expansion or substitution is an unknown value, written `_`.
  So `"$HOME/.git"` is blocked and `"$OUT/a.txt"` is allowed; the earlier
  analysis of the body still applies.
- **Shell keywords.** An inline Node or Python program after `then`, `do`,
  `else`, `elif`, `if`, `while`, `until`, `{`, `!` or `time`, function bodies
  included, is classified like one at the start of a command.
- **Data heredocs.** A heredoc written by `cat` or `tee` to a file without a
  script extension (`.sh`, `.js`, `.py` and the like) is data unless a later
  command of the line can run that file: as the script operand or the input of a
  shell or an interpreter, sourced, run as a command, substituted into a shell or
  `eval`, launched by `xargs` or `find -exec`, or copied to a name that is then
  run. Reading, searching, formatting or committing it is not running it. When
  it is run, the body is analysed for what runs it: as a shell script, or as a
  Node or Python program. A body read directly by a shell or an interpreter is
  analysed whatever file its output goes to. `<<-` with a quoted delimiter is
  read like `<<`.
- **CRLF.** A quoted delimiter followed by a carriage return at the end of its
  line is accepted; the closing line carries the same carriage return, as in the
  shell, and the body is analysed without them.
- **Reason.** The block names the path and states that VCS metadata directories
  are read-only for the agent because deleting or altering them loses repository
  history.

## Consequences

- `rm -rf .git`, `echo x > .git/config`, `mv .git x`, `write` of `.git/config`
  and similar are blocked. The agent cannot edit hooks or the git config, run
  `git` plumbing through `write`, or delete a repository, even deliberately; the
  user does that in their own terminal.
- Reads and git commands (`git status`, `git log`, `git --git-dir=.git status`)
  are unaffected, as are `git init` and `git worktree add`.
- Per-project `disableWorkdirGuard` removes the workdir-guard half only. The
  destructive checker still blocks `rm`, `rmdir`, `unlink`, `shred` and
  `find -delete` on VCS paths and the repository-root rule still applies; `mv`,
  `cp`, redirects, `tee`, `chmod`, `truncate`, `dd` and the file tools are no
  longer covered while the workdir guard is off.
- Symlinks are not resolved: a link pointing to `.git` is not recognized.
- When the expansions of a command together need more than the one budget, a
  repository root in the part not examined is missed, in any operand and
  whatever the order: with more than 4096 matching folders in total,
  `rm -rf a/* b/*` can be allowed where a budget per operand blocked it.
- Negated name or path tests count as restricting, so
  `find . -not -name x -delete` and `find . ! -name x -delete` are allowed in a
  repository root although they reach `.git`.
- Quoting is not known at this stage, so a quoted or escaped glob
  (`rm -rf "packages/*"`) is expanded like an unquoted one and can be blocked
  although the shell would treat it literally.
- `cp .git/hooks/x hooks/x` stays allowed: `cp` treats only its last operand as a
  write target, and the `.git` source is a read.
- Deleting `packages` when only `packages/sub` is a repository is not detected
  (no directory walk); `rm -rf packages/*` is blocked because the expansion
  reaches `packages/sub`, but `rm -rf packages/*/node_modules`, where the
  repository root is only an intermediate expansion level, is not.
- A filtered `find` deletion (`find . -name "*.log" -delete`) that matches inside
  `.git` is not detected; only unrestricted `find ... -delete` on a repository
  root is blocked, and the restricting-test scan does not model `find`'s
  `-o`/positional semantics (see the decision above).
- `src/rules/write-operands.ts` holds one option table per command for `touch`,
  `mkdir`, in-place `sed` and `perl`, the `rsync` destination, `cp`/`mv` target
  directories, the `patch` file operand, reject file and `-d`/`--directory`, and
  `tar`/`unzip` extraction directories. The workdir guard adds a block only when
  a listed operand may be read but not written (VCS metadata, installed skills,
  temp root), on top of its other checks. An operand that cannot be resolved
  statically (`"$FILE"`, `$(...)`) therefore keeps the verdict of those checks.
- Writes by interpreters and editors outside the literal calls above stay
  uncovered, including paths built at runtime or kept in a variable, paths
  passed to an unknown call, other languages, script files run by an interpreter
  (except a script written by a heredoc and run on the same line), and programs
  behind a wrapper such as `env` or `sudo`. Known limits of the program calls:
  import and function aliases (`import shutil as sh`), optional or computed
  calls (`fs.rmSync?.()`, `fs["rmSync"]()`, `getattr(...)`), spread and
  conditional arguments, the list form of `subprocess`, calls inside a Python
  f-string, a regular expression written directly after `)` that contains `//`
  or a quote, a program piped to the interpreter (`cat <<EOF | node`), an
  inline program after a variable assignment or a redirection (`X=1 node -e ...`,
  `2>/dev/null node -e ...`; see #213), a CRLF line where the quoted delimiter is
  followed by more than the carriage return (`node <<'EOF' > out.txt`), mixed
  line endings, and a written file run by a script that only receives its name
  (`bash run.sh notes.txt`) or by an earlier function or loop. In
  JavaScript a method named like an `fs` write call on another object
  (`store.unlink(".git")`) is blocked. So do these forms: `gtar`/`bsdtar`,
  `tar -x`/`unzip` without an extraction directory after `cd .git`, operands
  that come from a `for` loop or a pipe (`echo .git/x | xargs touch`,
  `find .git | xargs sed -i ...`), and, for `cp` and the other write commands
  outside the list above, quoted paths containing a space.
- A function that prints through `cat <<<` is not linked to later execution
  unless a listed executor appears on the line. Output run through `$(f)`,
  `f > a.sh; ./a.sh`, `x=$(f); $x`, or `read`/`while` from `<(f)` is a known
  gap.
- A `pushd` in a subshell, a command substitution or a pipeline is not tracked
  reliably when the command starts inside `.git`; the saved candidate used after
  `popd` can be wrong in those contexts.
- The print exemption assumes that the console methods have their normal
  behaviour. Reassigning `console.log` or another listed method is not tracked.
- The temp root itself counts as a write target for the listed commands, so
  `mkdir -p /tmp` and `rsync -a src/ /tmp` are blocked; paths below it, and
  `rsync -a src/ /tmp/`, are not.
- Block results carry `kind: "vcs-metadata"` (see `src/rules/types.ts`) so
  callers decide on the marker, not on the reason wording.
