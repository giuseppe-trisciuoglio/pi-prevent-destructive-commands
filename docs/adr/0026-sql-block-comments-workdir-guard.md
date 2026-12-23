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
3. for `mysql` and `mariadb`, the words `system`, `source`, `tee`, `pager`, `edit` or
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

The client is recognised both where it is run as a command (directly or behind
`sudo`, `env` and the other wrappers) and where it is the command started by one
of the container launchers shared with the destructive-statement guard
([#104](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/104)):
`docker [container] exec` / `run`, `docker compose exec` / `run`,
`docker-compose exec` / `run`, `podman [container] exec` / `run` and
`kubectl exec`, with the launcher's own options, operands and nested known
launchers skipped. A client name that is only an argument of another program
(`echo psql …`) is not covered.

Earlier revisions removed the comment text. Two reviews found clients that read
a `/*` differently from the guard, which hid executed SQL from the scan.

## Consequences

- `psql -c "/* x */ SELECT 1"`, `mysql -e "SELECT 1 /* note */"`,
  `mariadb -e "SELECT 1 /* note */"` and `sqlite3 app.db "/* c */ SELECT 1"` are
  allowed by the workdir guard. Destructive SQL inside an executable comment
  (`/*! … */`, `/*M! … */`) is blocked by the data-store guard.
- The same forms are allowed when the client runs inside a container or a pod:
  `docker exec db psql -c '/* x */ SELECT 1'`,
  `docker compose exec db psql -c '/* x */ SELECT 1'`,
  `podman exec db psql -c '/* x */ SELECT 1'` and
  `kubectl exec db -- psql -c '/* x */ SELECT 1'`.
- Paths stay blocked wherever they are written, e.g.
  `psql -c "/* c */ COPY t TO '/etc/x'"`,
  `psql -c "COPY t FROM/* c */'/etc/passwd'"` and
  `sqlite3 app.db ".read /etc/x.sql"`, also behind the container commands
  (`docker exec db psql -c "COPY t FROM/* c */'/etc/passwd'"` is blocked).
- `psql -c "/* x */ DROP TABLE t"` stays blocked by the data-store guard, also
  behind these commands.
- SQL files are unchanged: their content is not path-scanned. The body of a
  heredoc fed to a SQL client is scanned, so a block comment inside it does not
  exempt it (`psql <<EOF` with `/* … */` in the body is blocked, also when the
  client runs behind `docker exec -i db psql`).

### Accepted cost

A comment that mentions an outside path (`/* see /etc/x */`) stays blocked, as
does SQL that combines a block comment with one of the directive forms.

### Known limitations

SQL that runs a shell on the server with a closed `/* */` in the command is
allowed: `sys_exec`, untrusted procedural languages, or `PROGRAM` supplied by a
psql variable. It can only be written on purpose and needs high privileges, and
equivalent forms that build the path are allowed without this change.

`ssh` joins its arguments into one string that the remote shell reads again, so
a client behind `ssh` — directly, behind `sudo` or `timeout`, or with
`docker exec` after it — keeps the generic analysis, like on `main`.

Harmless forms keep the verdict they already had on `main` and stay blocked:

- a client started through `--entrypoint`
  (`docker run --rm --entrypoint psql postgres -c …`), a launcher outside the
  list (`nerdctl exec`, `oc exec`), a client behind a wrapper the guard does not
  follow (`watch -n 5 docker exec …`, `find . -exec docker exec …`), or a client
  written with a path (`docker exec db /usr/bin/psql -c …`);
- a client not listed in `SQL_CLIENTS` (kept blocked like the same command run directly);
- an operand that is not statically known (`kubectl exec pod/$POD -- psql -c …`);
- SQL holding the word `program`, which keeps the comment markers even inside a
  comment.

Clients started through a nested shell string (`docker exec db sh -c "psql …"`)
keep the generic analysis, and so does a client started by a launcher outside
the list.
