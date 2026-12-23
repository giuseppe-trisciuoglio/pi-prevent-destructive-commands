# ADR 0026: SQL block comments in the workdir guard

- Status: accepted
- Date: 2026-12-22
- Author: Giuseppe Trisciuoglio
- Issue: [#99](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/99)

## Context

An inline SQL statement containing a block comment was blocked by the workdir
guard: the path-fragment scan read `/*` as a glob expanding from `/`
(`psql -c "/* x */ SELECT 1"`). At the same time SQL can read and write files
(`COPY … FROM '/etc/passwd'`, sqlite3 `.read /etc/x.sql`), so paths elsewhere in
the SQL text must stay checked. The destructive-statement classification of
[#73](0019-data-store-guards.md) already lexes SQL comments and must not change.

## Decision

**The text of a comment is never removed.** Inside the inline SQL only the
markers `/*` and `*/` are replaced with a space, and everything between them is
still scanned. No SQL lexing is involved, so strings, quoted identifiers, line
comments, nesting and dollar quotes need no special case.

The markers are not replaced when `/*` may be a real glob:

1. any backslash in the text (the tokenizer keeps it inside double quotes
   since #115);
2. for `sqlite3`, a line whose first non-blank character is `.`, or the word
   `edit` (`edit()` runs a shell command);
3. for `mysql`, the words `system`, `source`, `tee`, `pager`, `edit` or
   `delimiter`, case-insensitive;
4. for `psql`, the word `PROGRAM`, case-insensitive: `COPY … TO/FROM PROGRAM`
   runs its string in a shell;
5. a text without whitespace (an unquoted shell glob is a single word);
6. a last `/*` with no `*/` after it.

When the text with replaced markers is blocked, the original text is analysed as
if nothing had been replaced. The replacement can therefore only allow more, so
a `/*` in a file pattern (`GLOB 'src/*/index.ts'`) is not newly blocked. As a
separate check, a single-quoted absolute SQL string immediately after `*/` is
resolved against the workdir even when it was glued to the preceding word in the
original text. Only an outside path blocks; relative strings and absolute paths
inside the workdir or a system temp directory keep their verdict.

The inline SQL is found by the parser of the destructive-statement guard
(`parseSqlInputs`). A SQL argument with a shell expansion, or written as several
glued shell words, keeps the generic analysis. The destructive-statement
classification is untouched.

Earlier revisions removed the comment text. Two reviews found clients that read
a `/*` differently from the guard, which hid executed SQL from the scan.

## Consequences

- `psql -c "/* x */ SELECT 1"`, `mysql -e "SELECT 1 /* note */"` and
  `sqlite3 app.db "/* c */ SELECT 1"` are allowed by the workdir guard.
- Paths stay blocked wherever they are written, e.g.
  `psql -c "/* c */ COPY t TO '/etc/x'"`,
  `psql -c "COPY t FROM/* c */'/etc/passwd'"` and
  `sqlite3 app.db ".read /etc/x.sql"`.
- `psql -c "/* x */ DROP TABLE t"` stays blocked by the data-store guard.
- SQL files and heredocs are unchanged: their content is not path-scanned.

### Accepted cost

A comment that mentions an outside path (`/* see /etc/x */`) stays blocked, as
does SQL that combines a block comment with one of the directive forms.

### Known limitations

SQL that runs a shell on the server with a closed `/* */` in the command is
allowed: `sys_exec`, untrusted procedural languages, or `PROGRAM` supplied by a
psql variable. It can only be written on purpose and needs high privileges, and
equivalent forms that build the path are allowed without this change.

Clients reached only through an opaque wrapper that the workdir guard does not
descend into (for example `docker exec db psql -c …`) keep the generic analysis.
