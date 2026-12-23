# ADR 0016: Track `cd` as a set of candidate directories

- Status: accepted
- Date: 2026-12-03
- Author: Giuseppe Trisciuoglio
- Issue: [#67](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/67)
- Amends: [ADR 0002](0002-workdir-guard.md)

## Context

The workdir guard and the destructive-command checker followed `cd` to resolve
later relative paths, but treated every `cd` token as a directory change that
always succeeds. Combined with a few tokenizer shortcuts, this let a command
leave the working directory:

- `echo cd a/b && rm -rf ../../x/y`: `cd` is an argument, yet the tracked cwd moved to `a/b`.
- `cd nope/a; rm -rf ../../x/y`: the `cd` fails (or runs in a pipeline, in the background, or is skipped by `||`) and the next command runs from the old directory.
- `cd .'.'`, `ls .'.'`: the word `..` was split into two `.` tokens.
- `cd<newline>rm -rf Documents/x`: the newline was whitespace, so the bare `cd` (home) took `rm` as its target.
- `eval 'cd ..'`, `alias up='cd ..'`: command strings without a `/` were not analysed.
- `CDPATH=/ cd etc`, `rm -rf {..,}/x`, ``cd `pwd`/..``, `make -C..`, `cd +1`, `popd`.

## Decision

`src/cwd-tracking.ts` holds the tracking shared by both analyzers.

- **Command position.** `cd` and `pushd` change directory only as a command
  name: first word of a command, or after shell keywords (`then`, `do`, `{`,
  `!`, `if`, `while`, ...), `builtin`/`command`/`eval`/`exec`, wrappers
  (`sudo`, `env`, `time`, ...) and variable assignments. Elsewhere `cd` is an
  ordinary argument.
- **Candidate directories.** The tracker keeps a set of directories the shell
  may be in; a path is accepted only when it is inside the boundary from every
  candidate. A `cd` replaces the candidates only for the `&&` chain that
  follows it, and only when it is reached unconditionally (not after `||` or
  `|`). When the chain ends (`;`, newline, `||`, `&`) the directories it
  started from become candidates again. `cd dir || exit [n]` / `|| return [n]`
  is certain for the rest of the line. A pipeline belongs to its chain. `( … )`
  restores the candidates on exit.
- **Maximum number of candidates.** The candidates are kept without duplicates
  in a set and capped at 4096 (`MAX_CANDIDATE_DIRECTORIES` in
  `src/cwd-tracking.ts`); `unionCandidates` reports when a union would go past
  it and the state is then marked unresolved, so later `cd` do no more work.
  Beyond the cap the directory is handled like one a `cd` cannot resolve
  statically: the workdir guard blocks the command and the destructive checker
  treats the candidates as unknown (`null`). Up to the cap the verdicts are the
  ones without a cap. Issue #219.
- **`pushd`/`popd`.** `pushd dir` is tracked like `cd dir`. After `popd` every
  directory visited so far is a candidate. `pushd` without a directory,
  `cd`/`pushd` with `+N`/`-N` or with more than one operand are blocked.
- **Tokenizer.** An unquoted newline becomes a `;` token (unless the line ends
  with an operator); backslash-newline is removed. The tokenizer records which
  tokens are glued to the previous one, and the guard checks the joined shell
  word (`.'.'` is `..`) for `cd` targets and paths. When the joined word is
  checked, its fragments are not checked separately (`sr'c'/a.ts` is allowed).
- **Command strings.** A quoted argument that runs `cd`/`pushd` is analysed as
  a command line even without a `/`.
- **`CDPATH`.** A command that assigns `CDPATH` is blocked. When `CDPATH` is
  set in pi's environment, `cd name` is blocked with a hint to write `./name`.
- **Brace expansion.** Comma lists are expanded (up to 64 words) and each
  result is checked, in `isOutsideCwd` and in the guard's bash path check.
- **Backticks and `-C`.** A `cd` target containing a backtick, and a top-level
  unquoted or double-quoted path containing one, are blocked. The value
  attached to `-C` (`make -C..`, `tar -C/`) is checked as a path; a purely
  numeric value (`grep -C3`) is not.

## Consequences

- The commands listed in Context are blocked by the workdir guard; the `rm`
  variants are also blocked by the destructive-command checker.
- `cd sub; cmd ../x` and `cd sub<newline>cmd ../x` are now blocked, because the
  `cd` may fail. The block reason says to chain with `&&`; `cd sub || exit 1`
  also works. Commands whose later paths stay inside from both directories
  (`cd sub; ls`) are unaffected.
- `pushd sub && cat ../x` is now allowed (it was resolved from the old cwd).
- Text that starts with `cd` in a quoted argument (`echo "cd .. first"`) is
  analysed as a command and may be blocked. Git messages are still skipped.
- Not covered: symlinks inside the working directory that point outside it,
  sequence braces (`{1..3}`, which cannot produce `..` or `/`), and backticks
  inside a quoted string that contains whitespace (analysed as before).
- A chain of `cd` joined by `;`, a newline or `||` keeps every directory it may
  have been in, doubling with each `cd`. Up to 4096 of them are followed with
  the verdicts this ADR describes; beyond that the workdir guard blocks the
  command and the destructive checker treats the directory as unknown. A
  command with 50 `cd` is analysed in a few tens of milliseconds.

## Verification

`npm run test:workdir-guard` and `npm run test:smoke` contain the cases above,
including the 50 `cd` timings and the limit of 4096.
