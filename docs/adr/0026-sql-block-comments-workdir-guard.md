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

When the workdir guard scans the inline SQL argument of a client listed in
`SQL_CLIENTS`, it first strips terminated block comments with a new exported
helper in `src/rules/data-store.ts`, reusing that module's SQL lexing
(`skipQuoted`, one shared block-comment scanner). The token indices of the inline SQL come
from the same command-line parser the destructive-statement guard uses
(`parseSqlInputs`), so every option form (`-c`/`--command`, `-e`/`--execute`,
sqlite3 positional SQL, `-cmd`, here-strings, clusters and abbreviations)
behaves identically in both guards.

The stripper only replaces terminated block comments with a space:

- String literals and quoted identifiers are copied verbatim, so a `/*` inside
  them does not open a comment and cannot hide a path that follows it.
- Only PostgreSQL block comments nest; MySQL and SQLite comments end at the
  first closing marker.
- For MySQL, conditional comments (`/*! … */`, `/*!50000 … */`) are unwrapped
  instead of stripped, because MySQL executes their content: paths inside them
  stay visible to the scan.
- An unterminated `/*` is not stripped: the rest of the text stays visible, so
  the guard keeps blocking it exactly as before.
- A `$tag$…$tag$` dollar-quoted body (PostgreSQL) is copied verbatim, so a
  comment opener inside it does not hide a path after it.
- Expandable operands (shell substitution inside a double-quoted or unquoted
  SQL argument) keep the generic analysis; only literal inline SQL is scanned
  after stripping.

Stripped and unstripped SQL are analysed with the ordinary nested command
check, so absolute and escaping relative paths keep the same meaning as
before. The destructive-statement classification is untouched.

## Consequences

- `psql -c "/* x */ SELECT 1"`, `mysql -e "SELECT 1 /* note */"` and
  `sqlite3 app.db "/* c */ SELECT 1"` are allowed by the workdir guard.
- `psql -c "COPY t FROM '/etc/passwd'"`, `psql -c "/* c */ COPY t TO '/etc/x'"`,
  `sqlite3 app.db ".read /etc/x.sql"`,
  `mysql -e "/*! SELECT 1 INTO OUTFILE '/etc/x' */"` and
  `psql -c "SELECT '/*'; COPY t FROM '/etc/passwd' /* c */"` stay blocked.
- `psql -c "/* x */ DROP TABLE t"` stays blocked by the data-store guard.
- SQL files and heredocs are unchanged: their content is not path-scanned.

### Known limitations

- Clients reached only through an opaque wrapper that the workdir guard does
  not descend into (for example `docker exec db psql -c …`) keep the generic
  analysis, as before.
- Line comments are not stripped: a path mentioned after `--` or `#` stays
  blocked, as before.
