# ADR 0005: Classify command operands before applying path rules

- Status: accepted
- Date: 2026-10-27
- Author: Giuseppe Trisciuoglio
- Issue: [#33](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/33)
- Related: [#34](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/34), [#113](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/113), [#130](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/130)
- Amends: [ADR 0002](0002-workdir-guard.md)

## Context

The workdir boundary guard historically treated any token containing a slash as
a possible filesystem path. This is useful for ordinary commands, but it does
not distinguish the role of a command operand. A slash-delimited `sed` address
is an expression interpreted by `sed`, not a path that the command reads.

The same distinction matters for security. A `sed` input file and a script
file supplied with `-f` or `--file` are real filesystem reads, while a `sed`
script can also write files or execute commands. Those operations must not be
hidden by classifying the whole script as harmless text.

The destructive-command checker and the workdir guard also contained three
larger blocks of duplicated token-analysis logic. Keeping separate copies made
future operand-classification changes harder to apply consistently.

## Decision

The shared command-analysis module owns the token cursor, scoped working
directory state, heredoc orchestration, nested-command helpers, and command
operand classification. Both analyzers import these primitives while keeping
their command-specific decisions in their own modules.

For `sed`, operands are classified before the generic path check:

- an inline, fully parsed script is a script and is not treated as a
  filesystem path; it covers the read-only slash-delimited addresses and,
  since [#113](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/113),
  substitutions (`s`) and transliterations (`y`) with any delimiter,
  including escaped delimiters and bracket expressions;
- file names written inside a fully parsed script are checked against the
  workdir boundary: the `w` flag of `s` and the `w`/`W` commands as write
  targets, the `r`/`R` commands as reads;
- an inline expression supplied with `-e` or `--expression` is handled the
  same way when it has the supported form, including the attached value
  written as `--expression='…'`;
- an input file remains a path and is checked against the workdir boundary;
- a script file supplied with `-f` or `--file` remains a path and is checked
  against the workdir boundary;
- an inline script that uses the `e` command or the `e` flag, that does not
  parse completely, or that contains a shell expansion (`$NAME`, `$1`, `$*`,
  `$@` and the other special parameters, `${…}`, `$(…)`, backticks, in
  unquoted or double-quoted form; a `$` used as an address or regex anchor is
  not one) is not exempted and gets the result it had before substitutions
  were recognized: only read-only addresses are exempt, and a `/`-leading
  `-e` script of any other kind is blocked;
- sed joins several scripts, so when one `-e` chunk does not parse on its own,
  or a `-f` script file is present, no chunk is exempted by the new parser;
- the same applies to shapes where the parser and sed could disagree: `[` as
  a delimiter, `\c` escapes, `[.…]` and `[=…]` inside brackets, a newline
  inside a bracket expression, a script followed by an adjacent quoted part,
  an `-e` written after an operand, and a `/`-leading operand after `-i ''`
  (GNU sed reads it as a file);
- an empty script is still the script, so the next operand is a file.

The recognition is deliberately conservative. It covers scripts whose
commands only select and print, substitute or transliterate with a delimited
body, or name a file whose path can be checked. A more complex or unfamiliar
script remains subject to the existing conservative path decision.

## Amendment: substitutions with other delimiters (2026-12)

A substitution such as `sed 's|../../../../x|y|g' file.txt` was not
recognized: its text, starting with `s` followed by the delimiter, went
through the generic path check and was reported as an outside path. The
parser now accepts `s` and `y` with any valid delimiter and returns the file
names the script uses, which the workdir guard checks with write or read
access. A script using `e`, failing to parse, or holding a shell expansion is
not exempt and keeps the analysis above. The variable marking used for this is
separate from the one used for `grep`, `rg`, `ag`, `awk` and `perl` operands,
which are analyzed as before. See issue #113.

Sed options are read as follows. In a short-option cluster, `e` or `f` takes
a value only when it follows flags that take none (`n`, `E`, `r`, `s`, `u`,
`z`, `a`, `H`, `l`); the rest of the token is that value, otherwise the next
operand is. An option that merely contains the letter `e` (`-i.save`,
`--in-place`, `--quiet`, `--regexp-extended`) does not turn the next file into
a script. An abbreviated `--expression=` supplies a script that is not parsed,
so the operands are files and no chunk gets the new exemption; an abbreviated
`--file=` counts as a script file. After `-i ''`, a lone operand is not
exempted.

`/dev/stdin`, `/dev/stdout` and `/dev/stderr` named by `r`, `R`, `w`, `W` or
the `w` flag are standard streams and are not checked as paths. Other `/dev`
targets are still checked.

Known limits:

- D2: in a parsed script, a literal file name such as `$x` in a single-quoted
  `w` command (`sed 's/a/b/w $x' f`) is blocked as an unresolvable variable.
- D4: shell brace expansion can build a `w` target that is not checked. This
  predates the change.

## Amendment: sed behind wrappers, xargs, loops and find -exec (2026-12)

Command analysis reached a `sed` script only when `sed` was the first word of
an unguarded simple command. The classification now runs whenever `sed` runs as
a command: after `do`, `then`, `else`, `{`, `(`, after wrappers with their
options and arguments (`sudo -u bob`, `env X=1`, `timeout 5`), after `xargs`
with its options, and between `-exec`, `-execdir`, `-ok` or `-okdir` and its
terminator (`;`, `\;` or `+`). `gsed` is an alias of `sed`. In a `find -exec`
delegate, `{}` is a file operand already checked by the find rules; with
`xargs`, the input files come from standard input and their handling is
unchanged. The command position after wrappers, `xargs` and `find -exec` is
resolved by the same table and function used for attached short options (see
[ADR 0030](0030-attached-short-options.md)).

The BSD and GNU readings of `-i SUFFIX` differ: BSD sed takes the next word as
the backup suffix, GNU sed does not. `-i ''` and `-i .bak` (a word starting
with a dot and containing no slash) are accepted only when a script and at
least one file follow, with `xargs` (files from standard input) and `{}` in
`find -exec` (files from the search) supplying that file even when it is not
in the argument list. Every remaining operand that is not the script is
checked as a file, so a single operand such as `sed -i .bak /etc/passwd` stays
blocked while `grep -rl x src | xargs sed -i '' 's#../../../../lib#@/lib#g'`
and the same with `-i .bak` are allowed. A script starting with `/` is
recognised after an empty suffix when a script and a file follow, allowing
`sed -i '' '/^import/d' f` while keeping `sed -i '' /etc/p` blocked.

The script parser now accepts labels (`:a`, ended by `;` or a newline as GNU
sed does, and containing no blank or slash), the branch commands `b`, `t` and
`T` with a label (ended by `;`, a newline or `}`, so `b}` ends a label), and a
comment (`#` at the start of a command, to the end of the line). BSD sed reads
a label up to the newline, so sed versions disagree on where a label ends
when text follows it after a blank; such a script does not parse and keeps its
previous verdict, so `sed ':a w /etc/x' f` stays blocked, as do the same forms
with `b`, `t` and `T`. A semicolon still separates the command:
`sed ':a;w /etc/x' f` remains blocked because GNU sed reads the `w` command,
while `sed ':a;s|../../../../x|y|;ta' f` is allowed. In doubt the present
verdict stays.

Known limits L1 to L5 and changed verdicts M3:

- L1: a label followed by a backslash-newline is read differently by BSD sed;
  the parser rejects it and keeps the previous verdict.
- L2: a path that also reads as a script after `-i ''` (for example
  `sed -i '' /home/bob/x f`) is checked as a path, not exempted as a script.
- L3: a file named `sed` used as an argument of `sudo -e` can be read as the
  command word.
- L4: a command substitution in a sed comment is not covered by the comment
  parsing and remains conservatively analyzed.
- L5: a `w`/`r` path without a blank in a script that does not parse is left
  to the previous generic analysis.
- M3: attached options behind `xargs -L 1`, `xargs -I %` and `sudo --user`
  are now checked; their verdicts can change from allowed on 1.7.0 to blocked
  when the attached value names an outside path.

## Amendment: shell variable sed file targets (2026-12)

An inline `sed` script containing a shell expansion is still not exempted,
but the script parser now also checks the file names it writes or reads. A
`w`, `W`, `r` or `R` command, or the `w` flag of `s`, whose target names a
shell variable (`$NAME`, `$1`, `${…}`) is blocked as not verifiable, also
when the script follows a redirect or runs behind wrappers.

To find the target, the script word is read again from the command text, and
each shell expansion is replaced by one opaque character before parsing. A
literal `$` (single quotes, `$'…'` or escaped) stays the last-line address. A
variable can stand where sed expects a line number or an `s` flag, so
`sed "${LINE}r $FILE" f` is blocked and `sed -n "${row},${end}p" f` stays
allowed, whatever the variables are called. An expansion that could be a whole
command (`sed "$RULE" f`) keeps its previous verdict, as does a target made
only by a command substitution. A variable used
elsewhere in the script keeps its previous verdict, so `sed -n "/$X/p" f`,
`sed "/$X/d" f` and `sed "s|$X|y|;w out" f` stay allowed while
`sed "s/a/$B/" f` stays blocked. A literal dollar from single quotes
(`sed 'w $X' f`) or escaped inside double quotes (`sed "w \$X" f`) is not a
shell variable and keeps its previous verdict. Scripts that follow a
redirect still receive no new exemption, so their existing verdicts do not
change. See issue #128.

The extra reading that replaces quoted texts with a placeholder would join a
`sed` file name to the next command across `$'\n'`
(`sed '1r in.txt'$'\n'"s|a|$X|" f`). When that reading reports an unverifiable
`sed` script, it is repeated with those newlines kept. Only `\n` is recognized:
the same command written with `$'\x0a'` or `$'\012'` is blocked although its
target is literal.

Known limits around `$'\n'`, tracked in
[#192](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/192).
The text taken out of a substitution loses the `$` of `$'\n'`:

- A literal `w` or `r` file, then `$'\n'` and a later variable, is blocked
  inside `$(...)`, backticks and `<(...)`
  (`v=$(sed '1r a'$'\n'"s|a|$X|" f)`). Two `-e` options or a real newline
  inside the quotes stay allowed.
- The same `sed` line outside a substitution can be blocked when a heredoc
  follows on the same line
  (`sed '1r a'$'\n'"s|a|$X|" f; python3 <<'PY'` with `print(10 / 4)` in the
  body).
- In a double-quoted substitution, a variable target after `$'\n'` is still not
  checked (`echo "$(sed "s|a|$X|"$'\n'"1w $X" f)"` is allowed).

Known limits, where a variable target stays allowed:

- Scripts the parser does not read completely: `sed "s/a/b/e;w $X" f`,
  `sed "l 5;w $X" f`, `sed "F;w $X" f`, `a`/`i`/`c` text followed by a line
  with `w $X`, a variable right after a command (`sed "p${SEP}w $X" f`) or as
  the delimiter of `s`.
- Options with a separate value: `sed -l 5 "w $X" f`,
  `sed --line-length 5 "w $X" f`.
- A variable expanded by an outer shell: `bash -c "sed 'w $X' f"`.
- A command substitution as the target: `sed "r $(cat name)" f`.
- Redirects other than `>`, `>>`, `<`, `2>` and `2>>` after `sed`, or any
  redirect before it: `sed 2>&1 "w $X" f`, `>out sed "w $X" f`.

## Consequences

- Common commands that search an HTML or source file with a slash-delimited
  `sed` address work without disabling the workdir guard.
- `sed` input files and script files cannot escape the workdir boundary.
- Scripts with file-writing or command-execution effects remain blocked.
- The destructive-command checker and the workdir guard share one token-walking
  implementation, removing the duplicate blocks reported by jscpd.
- The shared cursor exposes whether the current token starts a command, which
  prevents operand classification from being applied to an unrelated token
  that merely contains the name `sed`.
