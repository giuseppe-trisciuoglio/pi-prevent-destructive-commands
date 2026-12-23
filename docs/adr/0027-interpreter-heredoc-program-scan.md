# ADR 0027: Scan interpreter heredoc bodies as program literals

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issues: [#109](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/109), [#114](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/114), [#132](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/132), [#134](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/134), [#147](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/147), [#161](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/161)
- Related: [ADR 0012](0012-program-and-pattern-operands.md), [ADR 0016](0016-cd-tracking.md), issue #12, issue #61

## Context

A heredoc fed to an interpreter is executed as code, and the heredoc analysis
handed that body to the shell-token checker. Interpreter syntax was then read
as shell words: the `/` operator of `Path.cwd() / 'notes.md'` or of a division
became the root path, and a Python comment containing the word "find" became a
`find` command. The logs recorded about 68 such false blocks across 25
sessions, while the equivalent `python3 -c` invocations already passed, because
inline program text has had a string-literal scan since
[ADR 0012](0012-program-and-pattern-operands.md).

## Decision

The literal scan is used only for a simple Python or Node program body. In doubt
the body keeps the shell analysis. Ruby and Perl bodies always keep it: the issue
reports only Python and Node, and the scan does not know enough of their quoting
forms.

A body is simple when all of these hold:

- The heredoc is the program of a Python or Node interpreter with no script
  operand: `python3 <<EOF`, `python3 -u <<EOF`, `python3 - <<EOF`,
  `python3 -u - arg <<EOF`, `node <<EOF` and
  `node --input-type=module <<EOF`, also behind wrappers (`sudo`, `env X=1`,
  `timeout 5`, `uv run`, `poetry run`). Options are read with the tables of
  `src/rules/program-operands.ts`; an unknown option that could take a value
  keeps the present verdict. With `-c`, `-e`, `-m` or a script file
  (`python3 a.py <<EOF`), the body is data for the program and keeps the
  present verdict.
- Every heredoc on the command line is received directly by such an interpreter
  of the same language. When any other command receives a heredoc
  (`cat > r.sh <<A`, `tee r.sh <<EOF | python3`), the whole line keeps the
  previous verdict.
- Another executor on the line disables the scan only when it can receive the
  body: it is in the same pipeline, it is the receiver of the heredoc, or the
  output of the interpreter goes to a file, a substitution or a pipe, also a
  pipe or file redirect after a subshell (`(cd sub && node <<EOF ...) | bash`).
  `2>&1` and `>&2` are descriptor duplications, not captured output, so
  `python3 <<EOF 2>&1 | tail -5` is allowed; other descriptors count as
  captured. An unrelated executor (`python3 - <<EOF && sed -n 1p a.txt`) does
  not disable it.
- A command in the same pipeline after the interpreter that cannot run its
  stdin as code does not disable the scan (#147):
  - `python3 -m json.tool` with its own options (`--sort-keys`, `--compact`,
    `--json-lines`, `--no-ensure-ascii`, `--no-infer-ascii`, `--tab`,
    `--indent N`, `--indent=N`, `--no-indent`; interpreter flags such as `-B`
    and `-u`, attached `-mjson.tool`). Any other `-m` module (`python3 -m pdb`),
    `-c`, `node -e`, a script operand (`python3 run.py`,
    `python3 /dev/stdin`) and `-i` keep the previous verdict, because a program
    in the arguments does not mean the input is not run.
  - `sed` whose script touches no file, with the script as operand or with
    `-e`, `--expression` and the valueless options (`-n`, `-E`, `-r`, `-s`,
    `-u`, `-z`, `--quiet`, ...). The `e` command, the `s///e` flag, `-f`, `-i`,
    `w`, `r` and any other option keep the previous verdict. So do `-l` and
    `--line-length`: GNU sed reads a value after `-l`, BSD sed does not.
  - `awk` with an inline program and only the options `-F`, `-v`,
    `--field-separator=` and `--assign=`. The long forms with a separate value
    keep the previous verdict, because macOS awk ignores them and reads the next
    word as the program. Every other option keeps the previous
    verdict, because `-f`, `-E`, `-i`, `-l`, `-D` and the like load or run other
    code. The program must have no `system`, no `getline`, no pipes, no output
    redirections and no `@` directives.
  - `jq` with its filter operand, or, when the filter cannot be told
    statically, when none of its operands names an executor command.
- A `sed` script and an `awk` program are read as the whole shell word, joined
  quoted parts included (`sed 's/a/b/'e` is `s/a/b/e`). A word that depends on
  an expansion, a glob or ANSI-C quoting keeps the previous verdict, as does an
  unquoted expansion anywhere else among the arguments, which could add
  options.
- An option is accepted only when the number of values it takes is certain.
- These filters apply only when the command line with the heredoc is proven
  closed, because otherwise the command can go on after the body and that part
  is not checked. The line is open, and the previous verdict stays, when:
  - it ends with an unquoted backslash or inside quotes;
  - a parenthesis or a square bracket opened after the `<<` is not closed in
    nesting order (`$(`, `<(`, `$((`, `A=(`), or a parenthesis there comes with
    the word `case`. Those opened before the `<<` do not count, so
    `X=$(python3 <<'EOF' | jq .` stays allowed;
  - a `${`, `$[` or backtick, or a `$(` inside double quotes, is not closed on
    the line, or holds quotes, parentheses or backslashes; `${` and `$[` also
    may not hold brackets, braces or `$`, and a quoted `$(` may not hold `${`,
    `$[` or `case`.

  A `#` starts a comment only at the start of the line or after an unescaped
  space, tab, `;`, `&` or `|`.
- An `awk` program is not taken as a file name by the next condition, so
  `awk '{ print $1 }'` is allowed with `print(...)` in the body.
- No later shell, interpreter or path command names a file that the program
  text mentions (`bash r.sh`, `./r.sh`, `source r.sh`, `bash < r.sh`), and no
  later shell runs a variable or glob path.
- Captured output is not followed by a command run by its path.
- The command line has no `exec` command and no quoted or escaped operator.
- With an unquoted delimiter, the body has no `$`, backtick or backslash, which
  the shell would expand before the interpreter reads it.
- It has no process-running construct: a word containing `subprocess`, `system`,
  `popen`, `spawn`, `exec` and its variants, `child_process`, `pty`, `fork`,
  `eval`.
- No literal changes directory (`cd`, `pushd`).
- It has no string made only of slashes (`'/'`), which the scan drops.
- It has no reference to the home, parent or a system directory: `HOME`,
  `USERPROFILE`, `OLDPWD`, `homedir`, `.home(`, `expanduser`, `pw_dir`,
  `.parent`, `pardir`, `dirname(os.getcwd` or `dirname(process.cwd`, `.anchor`,
  `os.sep`, `getsitepackages`, `getusersitepackages`, `sysconfig`,
  `sys.prefix`, `sys.base_prefix`.
- It has no string starting with `/` after a `+`, triple quoted included.
- It has no option string with an outside path after `=` (`'--out=/etc/x'`).
- It has no literal holding both a URL and an outside path word.
- It has no `` $` `` command (`zx`).
- In Node, it has no `//` or `/*` comment followed by a quote character, and no
  template literal nested in another one.
- The literal scan finds no unterminated literal.

The body conditions are textual, so strings and comments count too. Inside a
program string literal, a lone `/` between two words is text when the literal
does not start with a known command (reusing the rule of
[ADR 0028](0028-quoted-prose-workdir-guard.md)), so `'%d / %m'` and
`'rows / cols'` are allowed while `'ls / x'` stays blocked. A literal starting
with `mv`, `cp`, `ln`, `dd`, `tee`, `truncate`, `scp`, `umount`, `mkfs`, `srm`
or `trash` keeps the shell analysis.

The literal scan can only allow a body. For a simple body the workdir guard
checks each literal with `checkProgramLiteral`, the scan used for `python -c`
and `node -e`; when that reports a problem, the verdict is the one of the shell
analysis, so a body allowed without this change is never blocked. An outside
path that the shell analysis misses, such as `open(f'/etc/{name}')`, is missed
here too. The destructive-command checker analyzes nothing for a simple body: a
string is not read as a command. `os.system("rm -rf /etc")` stays blocked by
the workdir guard through the shell analysis.

A data body written to a file has a separate, narrow exception for executor
names elsewhere in the command (#114). It applies only to one heredoc received
by `cat` with one static `>` or `>>` output, or by `tee` with one static file
operand. The command line may contain only simple commands joined by newline,
`;`, `&&` or `||`; an expanding unquoted body is excluded. Executor names must
be plain arguments of `echo`, `printf`, `grep` or `rg`, or direct Node,
Python/Python 3 or shell invocations running a static script operand or input
redirect. An unrecognised option or command shape keeps the legacy analysis.

The written file must have a data extension (`.md`, `.txt`, `.json`, `.yml`,
`.yaml`, `.toml`, `.csv`, `.html` or `.css`), or a Node/Python extension when
the only executors are echo-like arguments or the matching interpreter. If that
interpreter runs the file just written, the body receives the literal scan and
shell fallback described above. A shell may run only a different static script.
Written and executed paths are compared by base name, ignoring case, so an
absolute path, `pushd` or `..` cannot hide the written file. A written Node or
Python file receives the program scan whenever its matching interpreter runs
on the line, whatever script is named; this also covers a module imported by
another script. `<<-` with a quoted or unquoted delimiter is accepted like
`<<`.

The data-heredoc line is read twice. The reading without redirect support runs
first; only when it refuses the line is the second reading tried, and when that
also refuses, the previous verdict stands. When the second reading accepts a
line that runs the written script, the direct-join check (ADR 0036) applies to
it, so such a line can be blocked although the previous verdict allowed it. The second reading accepts
descriptor duplication `2>&1`, discard to `/dev/null` (`2>/dev/null`,
`2>>/dev/null`) on any command, and `>`/`>>` to a static file on commands
naming a shell or interpreter and on a `tee` receiving the heredoc, before,
between or after their operands. Redirects of other commands and quoted or
escaped `>` stay ordinary words. It refuses a redirect to the written file,
another stderr file, `>&2`, a dynamic or quote-glued path, a `2>` glued to the
word before it, and a redirected output that goes to a `Makefile`, `justfile`
or `package.json` or that a later command names (`bash f.sh`, `time ./f.sh`,
`npx tsx f.ts`, `git apply f.patch`; a glob counts as naming it, and a
`.js`-like file also by its name without extension), unless that command only
reads text and redirects nowhere but `/dev/null`. A file run without being
named (`run-parts` on its folder, an import from another script) is not
detected. Another mention
of the written file, `cd`, `mv`, `cp`, `ln`, `chmod`, a pipe, grouping, control
flow, a function, substitution, backtick, `eval`, `source`, `.`, `exec`, alias,
background execution, a dynamic or quote-glued path, or multiple heredocs keeps
the previous verdict. SQL analysis is unchanged.

Node resolves a relative module specifier from the folder of the script file,
not from the working directory (#161). When the written file is the script that
runs on the same line, the literal scan now also reports the string literals of
relative module specifiers in a JavaScript body: static `import … from`, a bare
`import`, dynamic `import()`, `export … from` and a bare `require()` call whose
specifier starts with `./` or `../`, and so do a spread `...require(…)` or
`[...require(…)]`, `export default require(…)` and `export default await
import(…)`. The scan walks the program skipping strings, comments, template
text and regular expressions, so specifier-shaped text inside them is not
reported, and a word after `.`, `?.` or `#` — across any JavaScript white space
and line end, the scan reading identifiers by `\p{ID_Continue}` with `$`, U+200C
and U+200D — is never `import`, `require` or a clause `from`, in every scan; a
`//` comment ends at the same four JavaScript line ends (LF, CR, U+2028,
U+2029). A first line starting with `#!` (also after a BOM) ends at any of
those line ends and is not program text: the scan skips it, and its own readable
string literals are checked from the working directory. When that first line is
unreadable (an unmatched quote), its literals are ignored and the body is still
scanned. The clause
scan of `import`/`export` stops at the first word or character that cannot
belong to a clause (`default`, `await`, a `.`, …); after its closing brace only
a `from` clause continues, and any other word returns the scan to the normal
reading, so `export {}` followed by `import(…)`, a bare import or `require(…)`
works without a semicolon. A call through an object (`db.import('…')`,
`loader.require('…')`) is never read as a specifier. A specifier is accepted
only as a plain single- or double-quoted string without escapes; backtick or
runtime-built specifiers keep the previous verdict, and an `import`/`require`
shape that cannot be read with certainty relaxes nothing. The word `require` is
harmless — the `require()` specifiers are resolved from the written folder —
only as a call `require(` not preceded by `function` (also `function*`,
`async function`), a member access `require.something`, after `typeof`, a
property read `obj.require` not followed by an assignment, or the declaration
`const/let/var require =` with the exact single-argument form
`[module.|Module.]createRequire(import.meta.url)` or `createRequire(__filename)`
whose closing parenthesis is not followed by `(` or `.`. Every other use keeps
the present rule, read or rebind alike — the scan does not follow data flow: an
assignment (`=`, `??=`, `||=`, `&&=`, `+=`, …), a parameter (`(require) =>`,
`function f(require)`, `catch (require)`), a destructuring binding (`const {
require } = …`, `[require] = …`), an object key (`{ require: make() }`), a
renamed import (`import { x as require }`, `import require from`, `import * as
require`), a chained `createRequire(import.meta.url)(…)`, and also a plain read
of the global (`if (require !== undefined)`, the `{ require }` shorthand,
`const req = require`, `module.exports = require`, `!!require`, or a declaration
that is not the first of its list). `import` and `export` specifiers are
unaffected by all of these. A declaration with a type annotation (`const
require: NodeRequire = createRequire(import.meta.url)`) and a split declaration
(`let require; require = createRequire(import.meta.url)`) are known strict
cases that keep the present rule, and so is `globalThis['require'] = …`, which
the scan cannot read. In doubt the present rule stays.
The specifiers stop being ordinary literals and are resolved from the folder of
the written file, the resolved path still being checked against the working
directory as a read, so `cat > tmp/work/probe.mjs <<'EOF'\nimport { launch }
from '../../tools/play.mjs';\nEOF\nnode tmp/work/probe.mjs` is allowed while the
same script with `'../../../other/x.mjs'` stays blocked. A path given to an `fs`
function is not a specifier: `fs.readFileSync('../../tools/x')` in the same body
is still resolved from the working directory and stays blocked, and so does any
other literal. When the script is written to a dynamic target (`cat > "$F"`),
when the interpreter runs another file, or when any other refusing form applies,
the verdict is the one of the line without this change. Node resolves the
specifier from the real path of the script, so when a folder between the
working directory and the written file — the written file itself included — is
a symbolic link on disk, or when its state cannot be read for a reason other
than "it does not exist", the present rule stays and the specifiers are
resolved from the working directory. A folder that does not exist yet (created
by `mkdir -p` on the same line) is not a link, and the working directory itself
may be reached through a link, so only what is below it is examined. A
consequence of the new base folder is that a
specifier resolving inside the project's own VCS metadata directory (importing
`.git/config.mjs` from the written script) is now allowed as a read, like
`cat .git/config`; on the previous behaviour it was blocked only because of the
wrong base folder. Python bodies keep the previous rule: their `import` paths
are resolved from the working directory, and their bodies are unaffected.

Direct home and parent joins in inline programs and interpreter heredocs are
covered by [ADR 0036](0036-inline-program-outside-roots.md). Other paths built
at runtime remain out of scope.

## Consequences

Both reproductions of the issue (`Path.cwd() / 'notes.md'` and `# find the
edge`) are allowed by `checkCommand` and `checkCommandWorkdir`, and so are the
three pipelines of #147 (`python3 <<'EOF' | python3 -m json.tool`,
`python3 <<'EOF' | sed -n 1,5p`, `python3 <<'EOF' | jq .`) whose division
`print(1 / 2)` the workdir guard read as the root path. Because the literal
scan replaces the shell analysis under a data filter, an invalid Python or
Node body such as `rm -rf /etc` is now allowed there too, like the plain
`python3 <<'PY'` body: it is not valid code, so the interpreter prints an
error and pipes nothing.

The accepted cost: a Ruby or Perl body, and a Python or Node body that matches
any condition above, keeps the false positives of the shell analysis. `s.split('/')`
stays blocked, and so does a Node script that calls `re.exec(s)` and divides.
When another command receives a heredoc, the whole line keeps the previous
verdict: `cat > r.sh <<A; python3 <<B; bash r.sh` and
`python3 <<EOF | tee r.sh; bash r.sh` stay blocked, because the shell script
body written next to a Python program would not be scanned.
Data-file commands outside the allowlist also keep those false positives; for
example, interpreter options and quote-glued static-looking paths are not
accepted. The exception can only allow a command: every fallback uses the same
shell analysis as before.

The lists are textual. A process started by a third-party helper with a command
that matches no condition, or through a name built at runtime, is not
recognised. A JavaScript regex literal can still hide code from the scan.

Known limits:

- N9: a folder returned by any other function, as in
  `shutil.rmtree(Path(git_root()) / 'x')` or
  `Path(os.environ['VIRTUAL_ENV']) / 'x'`, is allowed. A text rule cannot tell
  it from `Path.cwd() / 'notes.md'`. The direct home and parent forms are
  handled by [ADR 0036](0036-inline-program-outside-roots.md).
- N10: HTML-style comments (`<!--`) in Node can hide code from the scan.
- A literal starting with another command missing from the known list (`fd`,
  `rclone`, ...) and holding a lone `/` is read as text.
- A script name built at runtime (`'r' + '.sh'`) is not matched with the
  command that runs it.
- A written file run indirectly (`Makefile`, `package.json`) is not recognised.
- The symbolic-link rule reads the folders that exist when the command is analysed, so a written path that crosses a link with `..` (`cat > link/../real/p.mjs`) normalises the link away before the walk.
- A link created on the same line, for example by unpacking an archive, does not exist on disk yet when the folders are examined.
- `Object.defineProperty(globalThis, 'require', …)` and `Reflect.defineProperty(…)` give require another base unnoticed.
- A shadowed `__filename` (variable or parameter) makes the exact `createRequire(__filename)` form resolve from another base.
- A local shadowing of `module` or of `createRequire` itself before the exact declaration is not seen.
- A trailing expression after the exact `createRequire(import.meta.url)` that is neither a call nor a member access (`? :`, `&&`) is not noticed.
- Parenthesised or destructuring assignment of the global (`(globalThis.require) = …`, `[globalThis.require] = …`, `({ x: globalThis.require } = …)`) is not seen.
- A unicode-escaped declaration (`const \u0072equire = …`) is invisible to the scan, while its later `require()` calls are read as specifiers.
- `eval("globalThis.require = …")` and `new Function(…)` rebind require unnoticed.
- A computed key (`globalThis[\`require\`] = …`) is the same accepted limit as `globalThis['require'] = …`.
- Known strict cases that keep the main verdict: `export class A { static { require(…) } }` with a direct call, `export { default as x } from …`, `export { default } from …`, `export * as default from …`, and U+0085 between `.` and the keyword (not valid JavaScript source).
- `env '-Sbash -s' python3 <<EOF`, `alias python3=bash` and
  `x=$(node <<EOF ...); $x` run the body or its output unnoticed. Main already
  allows all three with `-`.

- A glob can copy the data into an executed file (`cat *.md > r.sh; bash r.sh`).
- Script text can source the written file, and `trap` or `make -f` can read it
  as code without a recognised interpreter operand.
- A comment can hide the heredoc from the static analysis.
- A `package.json` script run by npm can execute the written file indirectly.
- Another shell script can read the data file as code. Main already allows an
  equivalent form for every limit in this list.

Data filters that keep the previous verdict although they are harmless (#147):

- `awk` programs holding `>` or `|`, also as a comparison, an OR or a regular
  expression (`NR>1`, `$1=="a" || $2=="b"`, `/foo|bar/`).
- `awk -e`, `awk -F"$sep"` with the separator attached to a variable, and `awk`
  or `sed` run by path (`/usr/bin/awk`).
- The value of `awk -v` or `--assign` is still matched as a file name, so
  `awk -v x=1` is blocked when the body holds `x` or `1`.
- `sed --regexp-extended` and other long options not listed above, and the `a`,
  `i` and `c` commands (`sed '1i header'`).
- `jq --color-output`, `jq --monochrome-output` and other options not listed
  above, before the filter `.`.
- `awk -F '&'`, `awk -F $'\t'` and `awk` or `sed` programs written on several
  lines.
- `python3 -Bm json.tool` and `python3 -m json.tool -`.
- `sed -l` and `awk --assign x=1` or `--field-separator ,` with a separate
  value.
- An unquoted expansion among the arguments (`sed -n 1p $FILE`).
- `|& jq .` and `<<-'EOF' | jq .`.

One harmful case is allowed: a variable that holds an option, as in
`sed -e 's/a/b/' "$FILE"` with `FILE=-fs.sed`, loads a script. A quoted
variable after the script is read as a file name.

A command line that ends with a backslash after a command which main already
accepts, such as `| cat \` followed by `| bash`, is still not checked.

A Python or Node body with `-c`, `-e`, `-m` or a script operand keeps the shell
analysis for its stdin data. The existing `python3 <<'PY'` body
`rm /etc/passwd` is now allowed because it is not valid Python and runs
nothing; the literal scan only allows it.

## Verification

`npm run test:heredoc` and `npm run test:workdir-guard` cover the reproductions,
the outside-path blocks, the fallbacks and the existing `python3 <<'PY'`
expectation. `npm run test:workdir-guard` also covers `2>&1`, `2>/dev/null`,
`>`/`>>` redirects to another static file, redirects before and between the
operands, `<<-` with quoted delimiters and tab-indented terminators, and the
kept verdicts for stderr to a file, `>&2`, a pipe, redirects to the written file
and an output redirect run later (`bash f.sh`, `./f.sh`, `node f.sh`,
`bash < f.sh`, wrappers, `make -f`, `git apply`), and that unrelated redirects,
quoted `>` and text readings of the output stay allowed. They cover the relative
module specifiers of #161: `import`, `require`, `await import`, `export … from`
and multiline `import` forms resolved from the folder of the written script,
also with `2>&1`, `2>/dev/null` and a `>` output redirect on the runner, with
`tee`, an unquoted delimiter and absolute or dot-slash written and running
paths, and the kept blocks for specifiers that leave the project, `fs` paths, a
specifier inside a string or a comment, `myrequire`, `obj.require`, a
backtick-imported or runtime-built specifier, a dynamic written path (`"$F"`),
a top-level `../` specifier and a Python heredoc. With real folders and links
created by the tests it covers the symbolic-link rule: a linked script folder,
a written file that already is a link, a folder that does not exist yet, and
the matching real-folder controls, each against a specifier that resolves
outside the working directory under the present rule. They cover the literal
checks of the specifier scan on its uncertain path and the postfix `++`/`--`
before an import. They cover the `require`-meaning rule: `const`, `let`,
`function`, `class`, `async function` and `function*` declarations, destructurings
(`const { require }`, `const { rootRequire: require }`, `const { a, require }`,
`[require] =`), parameters and catch clauses (`(require) =>`, `(a, require) =>`,
`function run({ require })`, `function f(require: NodeRequire)`, `for (const
require of`, `try {} catch (require)`), assignments and object keys
(`globalThis.require ??=`, `globalThis.require ||=`, `require ??=`,
`global.require =`, `Object.assign(globalThis, { require: make() })`), renamed
imports (`import { x as require }`, `import require from`, `import * as
require`), a chained `createRequire(import.meta.url)(…)`, passing require to
`register(require)`, the strict typed and split declarations, and a body
holding both the exact `createRequire` form and another meaning, with the exact
`import.meta.url`/`__filename` forms (`Module.createRequire`, spaces, trailing
comma, multi-declaration) keeping the resolution, everyday CommonJS uses
(`require.main`, `require.resolve`, `typeof require`, `delete require.cache`,
`module.exports = require(…)`, property assignments of other names), a shadowed
require with a bare specifier and with an import specifier, a private `#import`
method, and the spread, array-spread, `export default require` and
`export default await import` forms. They cover the methods named like the
keywords (`db.import`, `loader.require`, `db?.import`, `import.meta.require`,
`export default await jiti.import`, an object literal `{ from: … }`). They
cover the export-clause-without-semicolon forms (`export {}` and `export { a }`
followed by `require(…)`, `import(…)`, a bare import, `import x from`, `export {
a as b, c }\nfrom`, `export * from`, `export default 1`, `export const a = 1`,
and the kept blocks for `fs.readFileSync`, a `from` variable and a `from()` call
after the clause), the Unicode identifier and white-space forms
(`loader.caférequire`, `loader.caféimport`, `éimport`, NBSP, form feed, U+2028
and U+FEFF after a dot, `requireé`), and the shebang forms (`--import` and
`--require` with a path staying blocked, a plain shebang, `--import tsx` and a
shebang comment with an apostrophe letting the scan continue). They cover a
shebang line ending at LF, CR, U+2028, U+2029 and CRLF, with an unreadable first
line and a quote in the body, `//` comments ending at those four line ends
inside and after an export clause and in a property assignment, and a BOM before
the shebang line. They
cover captured subshell output, written scripts run later,
descriptor duplication, `exec`, quoted operators and literals starting with a
file command. They cover every interpreter heredoc form with options and
wrappers, blocked literal bodies, unrelated and receiving executors, multiple
heredocs with another receiver, output written to a file or through a pipe and
run by a shell, two matching interpreter heredocs, lone slash text inside program literals,
`-c`, `-e`, `-m`, script-file and unknown-option data bodies, and data files
followed by Node on a newline, `&&` or `;`, harmless executor arguments,
unrelated shell scripts, matching interpreter literal scans, normalised and
input-redirect script paths, repeated file mentions, control flow, grouping and
pipelines. They cover the data filters after the pipe (#147): the three
pipelines of the issue through both guards, `sed 's/1/2/'`, `awk '{print}'`,
`json.tool` with its own options and Node receivers, and the kept verdicts for
`python3`, `python3 -`, `xargs rm`, `jq --args .`, `awk -f prog.awk`, a `sed`
script that writes a file, the `s///e` flag, `awk` programs with `system`,
pipes, `getline`, redirections and `@` directives, `-c`, `node -e`, interpreter
script operands, `python3 -m pdb` and other `-m` modules, `-i`,
`python3 /dev/stdin`, `node /dev/stdin`, unknown and value-taking `json.tool`
options, `awk` options that load code, scripts made of joined or dynamic parts,
and the ordinary `sed`, `awk`, `jq` and `json.tool` spellings, while `jq -f prog.jq` keeps its already allowed verdict. The full `npm test` and `npm run typecheck` verify that existing
allowed commands retain their verdict.
