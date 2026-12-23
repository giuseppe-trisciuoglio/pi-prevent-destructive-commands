# ADR 0019: Data-store guards for redis-cli and SQL clients

- Status: accepted
- Date: 2026-12-05
- Author: Giuseppe Trisciuoglio
- Issue: [#73](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/73)

## Context

`redis-cli`, `psql`, `mysql`/`mariadb` and `sqlite3` were known only as heredoc executors
(`HEREDOC_EXECUTOR_COMMANDS`): their arguments were never inspected. An agent could
wipe a Redis instance (`redis-cli FLUSHALL`) or drop and truncate database objects
(`psql -c "DROP TABLE t"`, `mysql -e "TRUNCATE t"`, `mariadb -e "TRUNCATE t"`, `sqlite3 app.db "DROP TABLE t"`)
without being blocked. These effects are as irreversible as the remote deletions
covered by [ADR 0009](0009-effect-based-remote-deletion.md), so the same effect-based
approach applies: inspect what can be inspected, read payload files, and block what
cannot be inspected statically.

## Decision

A new handler, `src/rules/data-store.ts`, is wired into `src/checker.ts` for the
command tokens `redis-cli`, `psql`, `mysql`/`mariadb` and `sqlite3`, so it also applies behind
wrappers (`sudo -u postgres psql`), nested shells and `&&` chains. Only the client's
own arguments count (up to the first shell operator, except the `&` of `2>&1`).
Command and statement tables live in `src/config.ts` (`SQL_CLIENTS`,
`SQL_STATEMENT_CLASSES`, `REDIS_DESTRUCTIVE_COMMANDS`). The `mysql` and `mariadb`
names share one entry in `SQL_CLIENTS`, so they follow the same rules; names that
only start with `mariadb` (`mariadb-dump`, `mariadb-admin`) are not entries and
keep their previous verdict.

### When a client word counts ([#227](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/227))

The word `psql`, `mysql`, `mariadb` or `sqlite3` may also name a container, service,
image, host or package. One rule for all four names: the word is ignored for inline
SQL, input redirects and heredocs only when the command line shows that it is an
argument (`isArgumentWord`). That is the case when:

- its command only takes operands (`cat`, `ls`, `grep`, `systemctl`, …), or it is an
  operand of a listed package command (`npm install`, `brew services`) or of
  `node --require`;
- it is given to `echo`/`printf` at the top level and the line has no pipe into another
  command, output redirect, group or substitution;
- it follows a `docker`, `podman` or `kubectl` subcommand that runs no command
  (`compose up`, `logs`);
- a known launcher or wrapper starts another command: the word is a container, host or
  option value, or an argument of a started command from this same list.

Everything else counts as a client, as before: unknown commands and options, a
variable or substitution before the word, the value of `--entrypoint`, a command
behind `ssh` that the remote shell joins again, and a started shell whose text names
a client (`docker exec -i mariadb sh -c 'mariadb app' < drop.sql`).

A heredoc is read as SQL when a client is in the same pipeline, or when a client on
the line reads something that may be the written text (a file, a pipe, an include,
`--defaults-file`, `PSQLRC`, `xargs`). An input redirect counts wherever it stands in
the client's simple command, also before a wrapper or launcher
(`<x.sql sudo -u postgres psql`). It also counts on a shell that reads a script, a
script path ending in `.sh` or a quoted text naming a client (`sh run.sh < x.sql`,
`bash -c 'mysql app < x.sql'`), when the line also holds a client name as a word. With
a group, loop, `if`, substitution or `exec` on the line, any client counts.

### redis-cli

The Redis command is the first word that is not an option or an option value, but
which options take a value is not known. A word right after an option may be its
value or the command, so the scan reads it both ways: every word is a possible
command until one appears that does not directly follow an option. `FLUSHALL` or
`FLUSHDB` (any case) as a possible command blocks. `redis-cli SET flushall 1` stays
allowed (the command is `SET`); `redis-cli -a flushall GET k` is a documented false
positive of the conservative reading. An unresolvable command word (`redis-cli $CMD`)
is blocked.

### SQL clients: the five SQL sources

1. **Inline** (`psql -c/--command`, `mysql`/`mariadb` `-e/--execute/--init-command`, `sqlite3 db SQL...`,
   `sqlite3 -cmd`, here-strings `<<<`): the text is classified. Variables and
   substitutions (`isUnresolvable`) cannot be inspected and block. Short clusters
   (`-Atc SQL`, `-cSQL`), `--opt=value`, the tokenizer's `--opt=` + quoted value split
   and getopt long-option abbreviations (`--comm`) are understood; every `-c`/`-e` counts.
2. **SQL file** (`psql -f/--file`, `< file`, `sqlite3 db ".read f"`, `\i f`, `source f`,
   `sqlite3 -init`): read with `readPayloadFile` relative to each candidate cwd and
   classified, following includes up to three levels. A missing, unreadable, oversized
   or non-static file (`-f -`, `-f $FILE`) blocks.
3. **Heredoc that a client can receive** (see above): the body is static text. It is handed to the
   classifier through a new optional callback of `analyzeHeredocCommand`, in addition
   to the unchanged shell analysis of the body. A heredoc that cannot be parsed while
   feeding a SQL client blocks.
4. **Pipe** (`cat x.sql | psql`, `pg_dump a | psql b`, when the client is the command of its segment): the content is not statically
   visible, so it blocks with a reason telling the agent to pass the SQL with
   `-c`/`-e`/`-f`. A pipe is ignored when another SQL source exists (the client then
   ignores stdin) or the invocation is informational (`psql --version`).
5. **No SQL** (`psql -l`, `mysql --help`, `psql -h localhost -U app mydb`, `sqlite3 app.db`):
   allowed.

### SQL classifier

`classifySql` is a tokenizer-level classifier, not a SQL parser. It first neutralises
what is not code: line comments (`-- ` followed by whitespace or end of text), block
comments, single-quoted strings (`''` escapes), double-quoted and backtick-quoted
identifiers. PostgreSQL dollar-quote delimiters are removed but their content is kept
as code, because `DO $$ BEGIN DROP TABLE t; END $$` executes it. The text is neutralised
twice, once with PostgreSQL/SQLite lexing and once with MySQL lexing (`#` comments,
backslash escapes, executable `/*! ... */` and MariaDB `/*M! ... */` comments, non-nesting block comments), and
blocks when either reading finds a destructive statement. This keeps dialect
differences from hiding a statement. It then splits on `;` and matches, case-insensitively
and on word boundaries, the statement classes:

- `DROP` anywhere in a statement.
- `TRUNCATE` as a keyword (not the `TRUNCATE(x, n)` function).
- unrestricted `DELETE`: a statement that starts with `DELETE` or contains `DELETE FROM`
  and has no `WHERE` keyword in the same statement. `ON DELETE CASCADE` and
  `GRANT DELETE` are not deletions. `DELETE FROM t WHERE id = 1` is allowed.

## Consequences

- `redis-cli FLUSHALL`/`FLUSHDB` and `DROP`/`TRUNCATE`/unrestricted `DELETE` through the
  SQL clients (`psql`, `mysql`/`mariadb` and `sqlite3`) are blocked; read-only statements (`SELECT`, `SHOW`, `\dt`, `.tables`)
  stay allowed.
- Agents must pass SQL with `-c`/`-e`/`-f` or on the command line instead of piping it.
- Conservative false positives: `$tag$` dollar quotes and `$VAR` in inline SQL, the
  dual lexing (a statement that is a comment in one dialect only), and a Redis password
  named like a flush command.
- Known strict case: `mariadb -e "SELECT 1 # drop"` is blocked, like `mysql`, because
  the PostgreSQL reading does not treat `#` as a comment.
- A container or image named like a client, started without a command
  (`docker run -i mariadb < drop.sql`), is allowed: the image's entrypoint is not known.
- `docker exec mariadb $CMD -e "DROP TABLE t"` reads `mariadb` as the container and is
  allowed, as the same line with `db` is.
- A heredoc written to a file and fed to a client named only inside a quoted string
  (`bash -c 'mysql app' < x.sql`) is not read as SQL, as before. The same holds for a
  script that is neither run by a shell nor named `*.sh`.
- The classifier is intentionally small; it adds no dependency.

### Known limitations

- SQL inside application code and migration tools is not inspected.
- Shell escapes in client meta-commands (`psql -c '\! cmd'`, `sqlite3 db ".shell cmd"`)
  are not detected.
- The pipe rule applies when the client is the command word of its pipeline segment
  (also behind `sudo`/`env`/prefix assignments) and when it is the command started by a
  known launcher that is itself the command of the segment (`docker exec` / `run`,
  `docker container exec` / `run`, `docker compose exec` / `run`, `docker-compose exec` / `run`,
  `podman exec` / `run`, `podman container exec` / `run`, `kubectl exec`, `ssh <host>`):
  the launcher's own options, operands and `--` are skipped to find the started command (a quoted
  option value or a command substitution, with text attached to it, counts as one word:
  `-u $(id -u):$(id -g)`, `$(basename $PWD)_db_1`). Podman's `exec --latest` / `-l` replaces
  the container operand, while an explicit `--latest=false` retains it. In a short-option
  cluster, the search for `-l` stops at the first option that takes a value, so attached values
  such as `-ulocal`, `-ePGl=x` and `-w/sql` do not select the latest container. A started
  wrapper (`env`, `sudo`, `nice`, `nohup`, `timeout`, `ionice` or `time`) or another known launcher is followed through at most five nested transitions, so
  `cat x.sql | docker exec -i db psql`, `... | docker exec -i db env PGPASSWORD=x psql`,
  `... | ssh host sudo -u postgres psql` and `... | ssh host docker exec -i db psql` are blocked.
  A client that is only an argument of the started command (`docker exec -i db grep psql`,
  `ssh host sudo grep mysql /etc/hosts`), a client inside a nested shell string
  (`docker exec db sh -c "psql"`) and launchers outside the list are not covered by it; inline
  SQL and files on such command lines are still inspected.
- The launcher table (`SQL_CLIENT_LAUNCHERS` in `src/config.ts`) states which options take
  a value and which are boolean. An option it does not know is read both ways, so it can
  block a command whose client name is only an argument. For `kubectl exec` with `--` only
  the word after it is the command. Wrapper traversal uses the known wrapper option arities
  and stops at an unknown option instead of guessing whether its next word is a value.
- Other clients and helper binaries are not covered: `mysqladmin drop`, `mariadb-admin`,
  `mariadb-dump`, `dropdb`, `pgcli`, `mongosh`.
- Redis commands other than `FLUSHALL`/`FLUSHDB`, and Redis commands arriving on stdin,
  are not inspected.
- Always-true predicates (`DELETE FROM t WHERE 1=1`) count as restricted, and
  `UPDATE` without `WHERE` is not a statement class.
- Variables inside an unquoted heredoc body (`<<EOF ... $VERB TABLE t`) are not
  expanded or flagged; the body text is classified as written.
