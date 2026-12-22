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

The markers are not replaced, and the text is scanned unchanged, when it may
contain a client directive, where `/*` is a real glob:

1. any backslash in the text;
2. for `sqlite3`, a line whose first non-blank character is `.`;
3. for `mysql`, the words `system`, `source`, `tee`, `pager`, `edit` or
   `delimiter`, case-insensitive.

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
  `psql -c "/* c */ COPY t TO '/etc/x'"` and `sqlite3 app.db ".read /etc/x.sql"`.
- `psql -c "/* x */ DROP TABLE t"` stays blocked by the data-store guard.
- SQL files and heredocs are unchanged: their content is not path-scanned.

### Accepted cost

A comment that mentions an outside path (`/* see /etc/x */`) stays blocked, as
does SQL that combines a block comment with one of the directive forms.

### Open problems

- `src/tokenizer.ts` drops backslashes inside double quotes, so rule 1 does not
  see them: `psql -c "\! rm -rf /* */"` is allowed. It is fixed by the tokenizer
  change of #115; PR #119 must not be merged before the branch includes it.
- SQL that runs a shell command from a string is not a directive under these
  rules: `psql -c "COPY (SELECT 1) TO PROGRAM 'rm -rf /* */'"` is allowed,
  although it is blocked without this change. Not yet decided.

### Known limitations

Clients reached only through an opaque wrapper that the workdir guard does not
descend into (for example `docker exec db psql -c …`) keep the generic analysis.
