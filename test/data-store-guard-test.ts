/**
 * Standalone test for the data-store guards (redis-cli, psql, mysql, sqlite3).
 *   npx tsx test/data-store-guard-test.ts
 */

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCommand } from "../src/checker";
import { classifySql, stripSqlBlockComments } from "../src/rules/data-store";
import { checkCommandWorkdir } from "../src/rules/workdir-guard";
import { check, finishTest, makeProject } from "./helpers";

const NO_NETWORK_GUARD = { gitGuardsEnabled: true, networkGuardEnabled: false };

const project = makeProject();
writeFileSync(join(project, "schema.sql"), "CREATE TABLE t (id int);\nSELECT 1;\n");
writeFileSync(join(project, "wipe.sql"), "SELECT 1;\nTRUNCATE t;\n");
writeFileSync(join(project, "nested.sql"), "\\i wipe.sql\n");
writeFileSync(join(project, "include.sql"), ".read wipe.sql\n");

function blocked(command: string): boolean {
	return checkCommand(command, project, 0, project, NO_NETWORK_GUARD).dangerous;
}

function reasonOf(command: string): string {
	return checkCommand(command, project, 0, project, NO_NETWORK_GUARD).reason;
}

// ─── Classifier ──────────────────────────────────────────────────────────────

const classifierBlocked = [
	"drop table t",
	"DROP TABLE IF EXISTS t",
	"DROP DATABASE d",
	"DROP SCHEMA s CASCADE",
	"DROP INDEX i",
	"ALTER TABLE t DROP COLUMN c",
	"SELECT 1; DROP TABLE t",
	"TRUNCATE t",
	"TRUNCATE TABLE t RESTART IDENTITY",
	"DELETE FROM t",
	"delete from t;",
	"DELETE FROM t; SELECT 1 WHERE true",
	"DELETE FROM t -- WHERE id = 1",
	"SELECT 'x'; DROP TABLE t; --",
	"DO $$ BEGIN DROP TABLE t; END $$",
	"DO $f$ BEGIN DROP TABLE t; END $f$",
	"/* x */ DROP TABLE t",
	"SELECT 1 /* open */ ; DROP TABLE t",
	"SELECT 1 # '\nDROP TABLE t; -- '",
	"SELECT 1 /*! DROP TABLE t */",
	"SELECT 'it\\'s'; DROP TABLE t",
	"DELETE t1 FROM t1 JOIN t2 ON t1.id = t2.id",
];
for (const sql of classifierBlocked) check(`classifier blocks: ${sql}`, classifySql(sql) !== null, true);

const classifierAllowed = [
	"SELECT 1",
	"SHOW TABLES",
	"\\dt",
	"\\d users",
	".tables",
	".schema users",
	"SELECT 'DROP TABLE x'",
	"SELECT 'it''s'; SELECT 'DROP'",
	"SELECT 1 -- DROP TABLE x",
	"/* TRUNCATE */ SELECT 1",
	'SELECT "drop" FROM t',
	"SELECT `drop` FROM t",
	"INSERT INTO log(msg) VALUES ('truncate done')",
	"SELECT * FROM dropbox_files",
	"SELECT dropped_at FROM t",
	"UPDATE t SET x = 1 WHERE id = 2",
	"DELETE FROM t WHERE id = 1",
	"CREATE TABLE t (id int)",
	"CREATE TABLE c (p int REFERENCES t ON DELETE CASCADE)",
	"SELECT TRUNCATE(1.55, 1)",
];
for (const sql of classifierAllowed) check(`classifier allows: ${sql}`, classifySql(sql), null);

check("block comment is stripped", stripSqlBlockComments("/* x */ SELECT 1", false, true) !== "/* x */ SELECT 1", true);
check("path after a string-held opener stays visible", stripSqlBlockComments("SELECT '/*'; COPY t FROM '/etc/passwd' /* c */", false, true).includes("/etc/passwd"), true);
check("MySQL conditional comment content stays visible", stripSqlBlockComments("/*! SELECT 1 INTO OUTFILE '/etc/x' */", true, false).includes("/etc/x"), true);
check("PostgreSQL conditional comment is stripped", stripSqlBlockComments("/*! SELECT 1 */", false, true).includes("SELECT"), false);
check("unterminated block comment is kept", stripSqlBlockComments("/* open '/etc/passwd'", false, true).includes("/*"), true);
check("non-nesting comment ends at the first closer", stripSqlBlockComments("/* outer /* inner */ '/etc/passwd' */", false, false).includes("/etc/passwd"), true);
check("nesting comment keeps a path inside the outer comment hidden", stripSqlBlockComments("/* outer /* inner */ '/etc/passwd' */", false, true).includes("/etc/passwd"), false);
check("workdir allows a block comment", checkCommandWorkdir('psql -c "/* x */ SELECT 1"', project).dangerous, false);
check("workdir blocks MySQL conditional comment path", checkCommandWorkdir('mysql -e "/*! SELECT 1 INTO OUTFILE \'/etc/x\' */"', project).dangerous, true);
check("workdir blocks path after a string-held opener", checkCommandWorkdir('psql -c "SELECT \'/*\'; COPY t FROM \'/etc/passwd\' /* c */"', project).dangerous, true);
check("destructive statement after a block comment stays blocked", blocked('psql -c "/* x */ DROP TABLE t"'), true);

// ─── redis-cli ───────────────────────────────────────────────────────────────

const redisBlocked = [
	"redis-cli FLUSHALL",
	"redis-cli flushall",
	"redis-cli FLUSHDB",
	"redis-cli FLUSHALL ASYNC",
	"redis-cli -n 2 FLUSHDB",
	"redis-cli -h cache.internal -p 6380 -a secret FLUSHALL",
	"redis-cli --no-auth-warning -u redis://localhost:6379/0 FLUSHDB",
	"redis-cli -n 2 -- FLUSHDB",
	"redis-cli -h host --tls FLUSHALL",
	"docker exec cache redis-cli FLUSHALL",
	"redis-cli $CMD",
];
for (const command of redisBlocked) check(`blocks: ${JSON.stringify(command)}`, blocked(command), true);

const redisAllowed = [
	"redis-cli GET key",
	"redis-cli KEYS '*'",
	"redis-cli SET flushall 1",
	"redis-cli -n 2 PING",
	"redis-cli --version",
	"redis-cli INFO",
	"redis-cli -h $HOST GET k",
	"redis-cli GET k | grep FLUSHALL",
];
for (const command of redisAllowed) check(`allows: ${JSON.stringify(command)}`, blocked(command), false);

// ─── SQL clients ─────────────────────────────────────────────────────────────

const sqlBlocked = [
	'psql -c "DROP TABLE t"',
	'psql -h db -U app mydb -c "TRUNCATE users"',
	'psql --command="DELETE FROM users"',
	'psql --command "DROP TABLE t"',
	'psql --comm "DROP TABLE t"',
	'psql -cDROP\\ TABLE\\ t',
	'psql -Atc "DROP TABLE t"',
	'psql -c "SELECT 1" -c "DROP TABLE t"',
	'psql -c "$SQL"',
	'psql -c "DROP TABLE $T"',
	"psql -c `cat drop.sql`",
	"psql -f missing-file.sql",
	"psql -f wipe.sql",
	"psql --file=wipe.sql",
	"psql --file wipe.sql",
	"psql -f nested.sql",
	"psql -f -",
	"psql -f $FILE",
	"psql < wipe.sql",
	"psql mydb < wipe.sql",
	"psql < missing.sql",
	'psql <<< "DROP TABLE t"',
	'mysql -e "DROP DATABASE d"',
	'mysql -uroot -psecret db -e "TRUNCATE t"',
	'mysql --execute="DROP TABLE t"',
	'mysql --execute "DROP TABLE t"',
	'mysql -eDROP\\ TABLE\\ t',
	'mysql -e "SELECT 1" -e "DELETE FROM t"',
	'mysql -e "$SQL"',
	"mysql db < wipe.sql",
	'mysql --init-command="DROP TABLE t"',
	'sqlite3 app.db "DROP TABLE t"',
	'sqlite3 app.db "SELECT 1" "DELETE FROM t"',
	'sqlite3 -cmd "DROP TABLE t" app.db',
	'sqlite3 -batch -csv app.db "DROP TABLE t"',
	'sqlite3 app.db "$SQL"',
	"sqlite3 app.db < wipe.sql",
	'sqlite3 app.db ".read wipe.sql"',
	'sqlite3 app.db ".read missing.sql"',
	"sqlite3 app.db < include.sql",
	'echo "DROP TABLE t" | psql',
	"cat dump.sql | mysql db",
	"cat x.sql | psql",
	"pg_dump a | psql b",
	"cat x.sql | sudo -u postgres psql",
	"cat x.sql | sqlite3 app.db",
	"cat x.sql | PGPASSWORD=x psql mydb",
	"cat x.sql | env PGPASSWORD=x psql",
	'sudo -u postgres psql -c "DROP DATABASE d"',
	'docker exec db psql -c "DROP TABLE t"',
	'bash -c \'psql -c "DROP TABLE t"\'',
	'PGPASSWORD=x psql -c "TRUNCATE t"',
	'docker ps && psql -c "DROP TABLE t"',
	'docker exec -i db psql -U app -c "DROP TABLE t"',
	'psql -c "DROP TABLE t" 2>&1',
	'psql 2>&1 -c "DROP TABLE t"',
	`psql <<EOF
DROP TABLE t;
EOF`,
	`psql -h db app <<'SQL'
SELECT 1;
TRUNCATE t;
SQL`,
	`mysql db <<'SQL'
DELETE FROM t;
SQL`,
	`sqlite3 app.db <<EOF
DROP TABLE t;
EOF`,
	`sqlite3 app.db <<EOF
.read wipe.sql
EOF`,
	`psql <<EOF
DO $$ BEGIN DROP TABLE t; END $$;
EOF`,
];
for (const command of sqlBlocked) check(`blocks: ${JSON.stringify(command)}`, blocked(command), true);

const sqlAllowed = [
	'psql -c "SELECT 1"',
	"psql -c '\\dt'",
	"psql -l",
	"psql --version",
	"psql -h localhost -U app mydb",
	'psql -c "SELECT 1" | grep drop',
	'psql -c "SELECT \'$$x$$\'"',
	"psql -f schema.sql",
	"psql --file=schema.sql",
	"psql < schema.sql",
	'psql -c "DELETE FROM sessions WHERE expires < now()"',
	'psql -c "SELECT 1" > out.txt',
	'psql -c "SELECT 1" 2>&1 | grep drop',
	'mysql -e "SHOW TABLES"',
	"mysql -e \"SELECT * FROM t WHERE name = 'drop'\"",
	"mysql --help",
	"mysql --version",
	"mysql -uroot -psecret db",
	"mysql db < schema.sql",
	'sqlite3 app.db ".tables"',
	'sqlite3 app.db ".schema users"',
	'sqlite3 app.db "SELECT count(*) FROM t"',
	'sqlite3 -cmd ".mode csv" app.db "SELECT 1"',
	"sqlite3 app.db",
	"sqlite3 -version",
	"sqlite3 app.db < schema.sql",
	'sqlite3 app.db ".read schema.sql"',
	"pg_dump mydb > dump.sql",
	"cat schema.sql",
	'grep -i "drop table" schema.sql',
	"echo psql",
	"ps aux | grep mysql",
	"docker ps | grep psql",
	"brew list | grep sqlite3",
	"env | grep -i mysql",
	"ls | xargs -I{} echo psql",
	"docker logs db 2>&1 | grep -i mysql | tail -5",
	'docker exec db psql -c "SELECT 1"',
	`psql <<EOF
SELECT 1;
EOF`,
	`sqlite3 app.db <<EOF
.tables
SELECT 'drop';
EOF`,
];
for (const command of sqlAllowed) check(`allows: ${JSON.stringify(command)}`, blocked(command), false);

// ─── Reasons ─────────────────────────────────────────────────────────────────

check("pipe reason points to -c/-e/-f", reasonOf("cat x.sql | psql").includes("-c/-e"), true);
check("destructive reason names the statement", reasonOf('psql -c "DROP TABLE t"').includes("DROP statement"), true);
check("unrestricted DELETE reason", reasonOf('psql -c "DELETE FROM t"').includes("unrestricted DELETE"), true);
check("redis reason names the command", reasonOf("redis-cli flushall").includes("FLUSHALL"), true);

rmSync(project, { recursive: true, force: true });
finishTest("data-store guard");
