# ADR 0036: Detect inline program paths joined to roots outside the workdir

- Status: accepted
- Date: 2026-12-23
- Author: Kimi
- Issue: [#105](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/105)
- Related: [ADR 0012](0012-program-and-pattern-operands.md), [ADR 0027](0027-interpreter-heredoc-program-scan.md)

## Context

The workdir guard checked absolute path literals in Node and Python inline
programs and interpreter heredocs. It did not block a path built at runtime
from the home directory or the parent of the current directory. Thus
`process.env.HOME+"/.ssh/id_rsa"` and `os.environ["HOME"]+"/.ssh/id_rsa"`
could cross the same boundary that `$HOME/.ssh/id_rsa` could not.

A heredoc body containing one of these expressions already kept the legacy
shell analysis, but that analysis also missed the runtime join. The scan added
for simple interpreter bodies therefore needed to reject these joins before
choosing either the literal scan or the shell fallback.

## Decision

`joinedProgramOutsideRoot` returns the first source expression that joins a
path to a recognised root, or `null`. The block reason includes that expression.

The Node roots are:

- `process.env.HOME` and `process.env["HOME"]`, with either quote style;
- `os.homedir()` and `homedir()`;
- `path.dirname(process.cwd())`, plus the `p.dirname(process.cwd())` alias used
  in the issue reproduction.

The Python roots are:

- `os.environ["HOME"]`, `os.environ.get("HOME")` and `os.getenv("HOME")`, with
  either quote style;
- `Path.home()`;
- `os.path.dirname(os.getcwd())`;
- `Path.cwd().parent`.

A root is joined when it is:

- followed by `+` and a string whose first character is `/`;
- an argument of `path.join`, `path.resolve`, their `p` aliases, or
  `os.path.join`, with at least one other argument;
- followed by `/` after the closing brace of a Node template-literal or Python
  f-string expression;
- the left operand of the Python `/` operator, including when wrapped directly
  in `Path(...)`.

The scanner blanks comments and ordinary string contents before looking for
roots. It preserves expressions inside Node template literals and Python
f-strings, including their closing brace and following slash. Quoted property
names inside a recognised root remain visible. Root and call matching use
fixed-shape regular expressions without nested ambiguous repetition; argument
parsing tracks nested brackets and skips strings and comments. More than 64
nested interpolated strings, or more than 100,000 characters read cumulatively
by path-join argument parsing, makes the joined-root scan return `null`. The
existing literal or shell analysis then decides, so pathological input cannot
cause recursion failure or quadratic join scanning and keeps the previous
verdict.

Inline programs receive this check before their existing literal extraction.
Interpreter heredocs receive it before `simpleProgramLiterals` and before any
fallback to shell analysis. Expanding heredoc bodies retain the previous
fallback behavior. Reading, printing, or concatenating a root into prose
without joining a path remains allowed, as does `process.cwd()+"/src/a.ts"`.
A one-argument `path.join`, `path.resolve`, or `os.path.join` call is not treated
as a join under this rule.

## Consequences

The reproductions in issue #105 are blocked, including the `p.join`/`p.dirname`
form, and their reasons name the root expression. Equivalent joins in quoted
interpreter heredocs are blocked directly rather than relying on shell
fallback. Existing literal and shell checks remain in place for all other
programs.

Root-like text in comments, ordinary strings, template text, and escaped
f-string braces does not create a block. A root split across adjacent shell
quoted fragments is checked as a whole inline word as well as through the
existing fragment analysis.

This remains deliberately limited static analysis:

- roots passed through variables (`const h = process.env.HOME; h+"/x"`) are not
  tracked;
- folders returned by generic functions (`Path(git_root()) / "x"`) are not
  classified as outside roots;
- other languages and script files run by an interpreter are unchanged;
- programs behind wrappers such as `env python3 -c` and `sudo python3 -c` are
  covered separately by issue #213, not by this change;
- interpreter forms whose options or command position were not previously
  classified keep their previous verdict.

## Verification

`test/workdir-guard-test.ts` covers every root with each applicable join, in
both inline and heredoc form, and checks that the reason contains the source
expression. It covers every issue reproduction and all required allowed read
cases, single-argument calls, variable and generic-function limits, comments,
ordinary and interpolated strings, adjacent shell quotes, trailing commas, and
linear scaling. Pathological cases cover 8,000 nested template openings without
an exception and 8,000 unmatched `path.join(` openings within a one-second
limit. A differential matrix against an `origin/main` archive checks
options, redirects, substitutions, wrappers, delegation, loops, directory
changes, and heredocs without executing the commands under test.

`npm run test:workdir-guard`, `npm test`, and `npm run typecheck` verify the
focused and repository-wide behavior.
