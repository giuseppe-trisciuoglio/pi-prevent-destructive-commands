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

The guard does not mirror every SQL dialect. **Block comments are stripped only
when the inline SQL is unambiguous; otherwise the text is scanned unchanged.**

The text is ambiguous, and nothing is stripped, when it contains any of:

1. a line comment marker: `--`, or `#` for `mysql`;
2. a backslash (psql and mysql meta-commands, `E'...'` strings, MySQL escapes);
3. a `[` for `sqlite3` (bracket-quoted identifiers);
4. an executable comment: `/*!` (MySQL) or `/*M!` (MariaDB);
5. a client directive: for `sqlite3`, a line whose first non-blank character is
   `.`; for `mysql`, the words `system`, `source`, `tee`, `pager`, `edit` or
   `delimiter`, case-insensitive;
6. an unterminated comment or quote.

The rules apply to the whole text, including the inside of strings. Otherwise:

- `stripSqlBlockComments` in `src/rules/data-store.ts` replaces each block
  comment with a space. String literals, quoted identifiers and, for `psql`
  only, `$tag$` bodies are copied verbatim. Only PostgreSQL comments nest.
- The inline SQL is found by the parser of the destructive-statement guard
  (`parseSqlInputs`), so every option form behaves the same in both guards.
- A SQL argument written as several glued shell words, or containing a shell
  expansion, keeps the generic analysis. So does text with no block comment.

The destructive-statement classification is untouched.

## Consequences

- `psql -c "/* x */ SELECT 1"`, `mysql -e "SELECT 1 /* note */"` and
  `sqlite3 app.db "/* c */ SELECT 1"` are allowed by the workdir guard.
- Paths outside comments stay blocked, e.g.
  `psql -c "/* c */ COPY t TO '/etc/x'"` and `sqlite3 app.db ".read /etc/x.sql"`.
- `psql -c "/* x */ DROP TABLE t"` stays blocked by the data-store guard.
- SQL files and heredocs are unchanged: their content is not path-scanned.

### Accepted cost

SQL that combines a block comment with one of the ambiguous forms stays a false
positive, e.g. `psql -c "SELECT 1; -- note /* x */"` or a `mysql` query with a
column named `source`.

### Known limitations

Clients reached only through an opaque wrapper that the workdir guard does not
descend into (for example `docker exec db psql -c …`) keep the generic analysis.
