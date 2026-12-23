/**
 * Standalone test for the data-store guards (redis-cli, psql, mysql, sqlite3).
 *   npx tsx test/data-store-guard-test.ts
 */

import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCommand } from "../src/checker";
import { classifySql } from "../src/rules/data-store";
import { check, finishTest, makeProject } from "./helpers";

const NO_NETWORK_GUARD = { gitGuardsEnabled: true, networkGuardEnabled: false };

const project = makeProject();
writeFileSync(join(project, "schema.sql"), "CREATE TABLE t (id int);\nSELECT 1;\n");
writeFileSync(join(project, "wipe.sql"), "SELECT 1;\nTRUNCATE t;\n");
writeFileSync(join(project, "drop.sql"), "DROP TABLE t;\n");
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
	"redis-cli 2>&1 FLUSHALL",
	"redis-cli > log FLUSHALL",
	"redis-cli >$(printf o) FLUSHALL",
	"redis-cli 2> >(tee o) FLUSHALL",
	"redis-cli FLUSHALL 2>&1",
	"redis-cli FLUSHDB 2>/dev/null",
	"redis-cli 2>/dev/null -p 6379 FLUSHALL",
	"redis-cli -p 2>/dev/null 6379 FLUSHALL",
	"redis-cli &>o FLUSHALL",
	"redis-cli &>>o FLUSHALL",
	"redis-cli 1>&3 FLUSHALL",
	"redis-cli 0<in FLUSHALL",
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
	"redis-cli 2>&1 GET k",
	"redis-cli 2>/dev/null GET k",
	"redis-cli > FLUSHALL",
	"redis-cli &>o GET k",
	"redis-cli 1>&3 GET k",
	"redis-cli 0<in GET k",
];
for (const command of redisAllowed) check(`allows: ${JSON.stringify(command)}`, blocked(command), false);

// ─── SQL clients ─────────────────────────────────────────────────────────────

const sqlBlocked = [
	'psql -c "DROP TABLE t"',
	"/usr/bin/psql -c 'DROP TABLE x' db",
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
	'mariadb -e "DROP TABLE t"',
	'mariadb app -e "TRUNCATE t"',
	'mariadb -e "DELETE FROM t"',
	'docker exec db mariadb -e "DROP TABLE t"',
	'mariadb app < drop.sql',
	"echo 'DROP TABLE t' | mariadb app",
	'mariadb -e "DROP DATABASE d"',
	'mariadb -uroot -psecret db -e "TRUNCATE t"',
	'mariadb --execute="DROP TABLE t"',
	'mariadb --execute "DROP TABLE t"',
	'mariadb -eDROP\\ TABLE\\ t',
	'mariadb -e "SELECT 1" -e "DELETE FROM t"',
	'mariadb -e "$SQL"',
	"mariadb db < wipe.sql",
	'mariadb --init-command="DROP TABLE t"',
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
	"cat dump.sql | mariadb db",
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
	`mariadb db <<'SQL'
DELETE FROM t;
SQL`,
	`mariadb app <<'SQL'
DROP TABLE t;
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
	"cat dump.sql | docker exec -i db psql -U app",
	"cat dump.sql | docker exec -u app -i db psql",
	"cat dump.sql | docker compose exec -T db psql",
	"cat dump.sql | docker-compose exec -T db psql",
	"cat dump.sql | docker run -i --rm postgres psql",
	"cat dump.sql | podman exec -i db psql",
	"cat dump.sql | kubectl exec -i pod -- psql",
	"cat dump.sql | ssh localhost psql",
	'echo "DROP TABLE t" | docker exec -i db mysql',
	'echo "DROP TABLE t" | docker exec -i db mariadb',
	'cat dump.sql | docker exec -i -e PGPASSWORD="$PW" db psql',
	"cat dump.sql | docker exec -i -e PGPASSWORD='x' db psql",
	'cat dump.sql | docker exec -i --user="postgres" db psql',
	'cat dump.sql | docker run -i --rm -e PGPASSWORD="$PW" postgres psql -h db',
	"cat dump.sql | docker exec -i $(docker compose ps -q db) psql",
	"cat dump.sql | kubectl exec -i $(kubectl get pod -l app=db -o name) -- psql",
	"cat dump.sql | docker exec -i `docker compose ps -q db` psql",
	"cat dump.sql | docker exec -i $(docker ps -q | head -n 1) psql",
	"cat dump.sql | docker exec -iu postgres db psql",
	"cat dump.sql | docker exec -i -- db psql",
	"cat dump.sql | docker exec --unknown-option value db psql",
	"cat d | docker exec -i -u $(id -u):$(id -g) db psql",
	"cat d | docker run -i --rm -u $(id -u):$(id -g) postgres psql",
	"cat d | docker run -i --rm -v $(pwd):/w postgres psql",
	"cat d | docker exec -i $(basename $PWD)_db_1 psql",
	'cat d | docker exec -i $(basename $PWD)"_db_1" psql',
	"cat d | docker exec -i $(docker compose ps -q db) \\\n  psql",
	"cat dump.sql | docker container exec -i db psql",
	"cat dump.sql | docker exec -i db env PGPASSWORD=x psql",
	"cat dump.sql | ssh localhost sudo -u postgres psql",
	"cat dump.sql | ssh localhost docker exec -i db psql",
	"cat dump.sql | podman exec -i -l psql",
	"cat f | docker container run -i --rm postgres psql",
	"cat f | podman container exec -i db psql",
	"cat f | podman container run -i --rm postgres psql",
	"cat f | podman exec --latest psql",
	"cat f | podman container exec -i --latest psql",
	"cat f | docker --context remote container exec --user=postgres -i db env PGPASSWORD=\"$PW\" psql",
	"cat f | docker exec -i db env A=one B='two words' sudo -upostgres psql",
	"cat f | docker exec -i db timeout 5 psql",
	"cat f | ssh localhost nohup psql",
	"cat f | ssh localhost docker container exec -i db env PGPASSWORD=x psql",
	"cat f | docker exec -i db ssh localhost sudo -u postgres psql",
	"cat f | docker container exec -i db psql 2>&1",
	"cat dump.sql | podman exec -ulocal -i db psql",
	"cat dump.sql | podman exec -i -ePGl=x db psql",
	"cat dump.sql | podman exec -i -w/sql db psql",
	"cat dump.sql | docker exec -i db sudo -iu postgres psql",
	"cat dump.sql | docker exec -i db sudo -i -u postgres psql",
	"cat dump.sql | podman exec --latest=false db psql",
	"cat dump.sql | podman exec -il psql",
	"cat dump.sql | podman exec -li psql",
	"cat f | docker exec -i db sudo A=b psql",
	"cat f | docker exec -i db env -P /usr/bin psql",
	"cat f | docker exec -i db env -S A=b psql",
	"cat f | docker exec -i db nice -5 psql",
	"cat f | docker exec -i db timeout -pv 5 psql",
	"cat f | docker exec -i db ionice -c 2 -n 7 psql",
	"cat f | docker exec -i db time -o timings.txt psql",
	"cat f | docker exec -i db time -f '%E' psql",
	"psql 2>/dev/null -c \"DROP TABLE t\"",
	"psql > log -c \"DROP TABLE t\"",
	"psql 2>&1 -c \"DROP TABLE t\"",
	"psql >$(printf o) -c \"DROP TABLE t\"",
	"psql 2> >(tee o) -c \"DROP TABLE t\"",
	"psql -c 2>/dev/null \"DROP TABLE t\"",
	"psql -c \"DROP TABLE t\" 2>/dev/null",
	"psql -U 2>/dev/null root -c \"DROP TABLE t\"",
	"psql 2> >($row) -c \"DROP TABLE t\"",
	"sqlite3 2>/dev/null my.db \"DROP TABLE t\"",
	"sqlite3 2> >(tee o) my.db \"DROP TABLE t\"",
	"sqlite3 2>&1 my.db \"DELETE FROM t\"",
	"mysql 2>/dev/null -e \"DROP TABLE t\"",
	"mysql 2> >(tee o) -e \"DROP TABLE t\"",
	"mysql 2>&1 -e \"TRUNCATE TABLE t\"",
	"bash -c 'psql 2> >(tee o) -c \"DROP TABLE t\"'",
	"bash -c 'redis-cli 2>&1 FLUSHALL'",
	"psql &>o -c \"DROP TABLE t\"",
	"psql 1>&3 -c \"DROP TABLE t\"",
	"psql -c 1>&3 \"DROP TABLE t\"",
	"psql 0<in -c \"DROP TABLE t\"",
	"mysql &>o -e \"DROP TABLE t\"",
	"mysql 0<in -e \"DROP TABLE t\"",
	"sqlite3 &>o my.db \"DROP TABLE t\"",
	"sqlite3 3>o my.db \"DROP TABLE t\"",
	"psql -c \"SELECT 1\" 0<in",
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
	"psql 2> >(tee o) -c \"SELECT 1\"",
	"psql -c 2>/dev/null \"SELECT 1\"",
	"psql 2>/dev/null -c \"SELECT 1\"",
	"psql -U 2>/dev/null root -c \"SELECT 1\"",
	"psql -c \"SELECT 1\" 2> >(tee o)",
	"sqlite3 2> >(tee o) my.db \"SELECT 1\"",
	"sqlite3 2>&1 my.db \"DELETE FROM t WHERE id=1\"",
	"psql &>o -c \"SELECT 1\"",
	"psql 1>&3 -c \"SELECT 1\"",
	"mysql &>o -e \"SELECT 1\"",
	"sqlite3 3>o my.db \"SELECT 1\"",
	'mysql -e "SHOW TABLES"',
	"mysql -e \"SELECT * FROM t WHERE name = 'drop'\"",
	"mysql --help",
	"mysql --version",
	"mysql -uroot -psecret db",
	"mysql db < schema.sql",
	'mariadb -e "SHOW TABLES"',
	"mariadb -e \"SELECT * FROM t WHERE name = 'drop'\"",
	"mariadb --help",
	"mariadb --version",
	"mariadb -uroot -psecret db",
	"mariadb db < schema.sql",
	'mariadb -e "/* x */ SELECT 1"',
	'mariadb -e "SELECT 1"',
	"mariadb-dump mydb > dump.sql",
	"mariadb-admin drop mydb",
	"docker exec mariadb ls",
	"docker run mariadb",
	"docker compose up mariadb",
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
	"docker logs db | grep -i mysql",
	"docker exec db ps aux | grep psql",
	"cat dump.sql | docker exec db grep psql",
	'cat dump.sql | docker exec db sh -c "psql"',
	"cat f | docker exec -i db grep psql",
	"cat f | docker exec -i db which psql",
	"docker logs db 2>&1 | docker run -i --rm alpine grep mysql",
	"cat f | docker compose exec -T app grep -i mysql",
	"cat f | podman exec -i db grep mysql",
	"cat f | ssh -q localhost grep mysql",
	"cat my.cnf | docker exec -i -u root mysql tee /tmp/my.cnf",
	"tar cf - . | docker exec -i -u root mysql tar xf - -C data",
	"cat my.cnf | docker compose exec -T -u root mysql cat",
	"cat my.cnf | docker run -i --rm --name tmp mysql cat",
	"cat my.cnf | kubectl exec -i -n prod mysql -- cat",
	"cat my.cnf | kubectl exec -i mysql-0 -c mysql -- cat",
	"cat f | docker run -i --rm -u $(id -u):$(id -g) mysql cat",
	"cat f | docker exec -i -u $(id -u):$(id -g) mysql cat",
	"cat f | docker compose exec -T -u $(id -u):$(id -g) mysql cat",
	"cat f | docker run -i --rm -v $(pwd):/w mysql cat",
	"cat f | docker run --rm -i --memory-swap 1g mysql cat",
	"cat f | podman run --rm -i --pod web mysql cat",
	"cat f | docker run --rm -i --pids-limit 100 mysql cat",
	"cat f | docker run --rm -i --cpuset-cpus 0 mysql cat",
	"cat f | docker run --rm -i --health-interval 5s mysql cat",
	"cat f | docker run --rm -i --dns-search corp mysql cat",
	"cat f | docker run --rm -i --annotation a mysql cat",
	"cat f | docker container exec -i db grep psql",
	"cat f | docker exec -i db env A=b cat",
	"cat f | ssh localhost sudo grep mysql /etc/hosts",
	"cat f | podman exec -i -l cat",
	"cat f | podman exec -i -l grep psql",
	"cat f | podman exec --latest grep psql",
	"cat f | docker container run -i --rm postgres grep psql",
	"cat f | podman container exec -i db grep psql",
	"cat f | podman container exec -i --latest grep psql",
	"cat f | docker exec -i db env A=psql cat",
	"cat f | docker exec -i db env A=b grep psql",
	"cat f | ssh localhost docker exec -i db grep psql",
	"cat f | docker exec -i db sudo --unknown psql cat",
	"cat f | docker exec -i db env --unknown psql cat",
	"cat f | docker exec -i db sudo -iu psql cat",
	"cat f | podman exec --latest=false db grep psql",
	"cat f | docker exec -i db ionice -p psql cat",
	"cat f | docker exec -i db time -o psql cat",
	`psql <<EOF
SELECT 1;
EOF`,
	`sqlite3 app.db <<EOF
.tables
SELECT 'drop';
EOF`,
];
for (const command of sqlAllowed) check(`allows: ${JSON.stringify(command)}`, blocked(command), false);

for (const [command, expected] of [
	...sqlBlocked.filter((command) => /\bmysql\b/.test(command)).map((command) => [command, true] as const),
	...sqlAllowed.filter((command) => /\bmysql\b/.test(command)).map((command) => [command, false] as const),
]) {
	const replaced = command.replace(/\bmysql\b/g, "mariadb");
	check(`mariadb parity: ${JSON.stringify(replaced)}`, blocked(replaced), expected);
}

const body = "<<'SQL'\nDROP TABLE t;\nSQL";
const piped = (receiver: string) => `cat <<'SQL' | ${receiver}\nDROP TABLE t;\nSQL`;

const argumentOnly = [
	`cat > m.sql ${body}\ndocker compose up -d @`,
	`cat > m.sql ${body}\ndocker compose restart @`,
	`cat > m.sql ${body}\ndocker logs @`,
	`cat > m.sql ${body}\n@ --version`,
	`cat > m.sql ${body}\nbrew services restart @`,
	`cat > m.sql ${body}\nnpm install @`,
	`cat > m.sql ${body}\ngrep -c DROP m.sql && echo @`,
	"docker exec -i @ cat < drop.sql",
	'docker exec @ echo -e "DROP TABLE t"',
	"docker run --rm -i @ cat < drop.sql",
	"docker compose up @ < drop.sql",
	"docker compose exec -T @ cat < drop.sql",
	"docker exec -i @ sh -c 'cat > /tmp/m.sql' < drop.sql",
	"kubectl exec -i @ -- cat < drop.sql",
	"cat @ < drop.sql",
	"ls @ < drop.sql",
	"npm install @ < drop.sql",
	"systemctl status @ < drop.sql",
	"node --require @ app.js < drop.sql",
	'echo @ -e "DROP TABLE t"',
	"printf '%s\\n' @ -e \"DROP TABLE t\"",
	piped("grep @"),
	piped("docker exec -i @ cat"),
	piped("docker compose exec -T @ cat"),
	piped("ssh @ cat"),
	`docker run --rm -i @ cat ${body}`,
	`node --require @ app.js ${body}`,
];
const runsAsClient = [
	'docker exec @ @ -e "DROP TABLE t"',
	"docker exec -i @ @ app < drop.sql",
	"docker exec -i @ sh -c '@ app' < drop.sql",
	"docker exec -i $C @ app < drop.sql",
	"kubectl exec -i @ -- @ app < drop.sql",
	`docker run --rm -i @ @ -h db ${body}`,
	'docker run --entrypoint @ img -e "DROP TABLE t"',
	'sudo -u @ @ -e "DROP TABLE t"',
	'$SUDO @ -e "DROP TABLE t"',
	'stdbuf -o0 @ -e "DROP TABLE t"',
	'docker exec --unknown x @ echo -e "DROP TABLE t"',
	'ssh @ cat x ";" @ -e "DROP TABLE t"',
	'echo @ -e "DROP TABLE t" | sh',
	'echo @ -e "DROP TABLE t" > x.sh && sh x.sh',
	"sh -c \"$(echo @ -e 'DROP TABLE t')\"",
	'echo a | xargs @ -e "DROP TABLE t"',
	'if true; then @ -e "DROP TABLE t"; fi',
	piped("@ app"),
	piped("docker exec -i @ @ app"),
	piped("tee log | @ app"),
	piped("$DB; @ --version"),
	piped("docker exec -i db sh -c '@ app'; @ --version"),
	`cat > m.sql ${body}\n@ app < m.sql`,
	`cat > m.sql ${body}\ncat m.sql | @ app`,
	`cat > schema.sql ${body}\n@ app < schema.sql`,
	`cat > schema.sql ${body}\n@ app -e "source schema.sql"`,
	`{ @ app; } ${body}`,
	`(cd . && @ app) ${body}`,
];
for (const name of ["mariadb", "mysql", "psql"]) {
	const forClient = (command: string) => {
		const named = command.replaceAll("@", name);
		return name === "psql" ? named.replaceAll('-e "DROP', '-c "DROP').replaceAll("-e 'DROP", "-c 'DROP").replaceAll('-e "source schema.sql', '-c "\\i schema.sql').replaceAll("psql -h db", "psql -d db") : named;
	};
	for (const command of argumentOnly.map(forClient)) check(`client word as argument: ${JSON.stringify(command)}`, blocked(command), false);
	for (const command of runsAsClient.map(forClient)) check(`client word as command: ${JSON.stringify(command)}`, blocked(command), true);
}

const restore = (reader: string) => `cat > schema.sql ${body}\n${reader}`;
const inputReaders = [
	"<schema.sql Q",
	"0<schema.sql Q",
	"<schema.sql sudo -u postgres Q",
	"sudo <schema.sql Q",
	"env <schema.sql Q",
	"A=b <schema.sql Q",
	"<schema.sql docker exec -i db Q",
	"docker exec -i db <schema.sql Q",
	"<schema.sql kubectl exec -i pod -- Q",
	"2>/dev/null <schema.sql Q",
	"<$F Q",
	"Q < <(cat schema.sql)",
	"exec <schema.sql; Q",
	"<<<'source schema.sql' Q",
	"<schema.sql bash -c 'Q'; @ --version",
	"bash -c 'Q < schema.sql'; @ --version",
	"sh run.sh < schema.sql && @ --version",
];
const inputElsewhere = [
	"<schema.sql wc -l; docker compose up -d @",
	"<schema.sql docker exec -i @ cat",
	"wc -l < schema.sql && docker logs @",
	"<schema.sql grep -c DROP; @ --version",
	"<schema.sql docker run --rm -i @ cat",
];
for (const [client, name] of [["mariadb app", "mariadb"], ["mysql app", "mysql"], ["psql -d app", "psql"], ["sqlite3 app.db", "sqlite3"]] as const) {
	const forClient = (reader: string) => restore(reader.replace("Q", () => client).replaceAll("@", name));
	for (const command of inputReaders.map(forClient)) check(`input redirect to client: ${JSON.stringify(command)}`, blocked(command), true);
	for (const command of inputElsewhere.map(forClient)) check(`input redirect elsewhere: ${JSON.stringify(command)}`, blocked(command), false);
}

for (const name of ["mariadb", "mysql"]) {
	for (const sql of ["/*M!100100 DROP TABLE t */", "/*M! DROP TABLE t */", "/*M!100100 TRUNCATE TABLE t */", "/*M!100100 DELETE FROM t */"]) {
		for (const command of [`${name} -e "${sql}"`, `docker exec db ${name} app -e "${sql}"`, `${name} app <<< "${sql}"`, `${name} app <<'SQL'\n${sql};\nSQL`]) {
			check(`executable comment: ${JSON.stringify(command)}`, blocked(command), true);
		}
	}
	for (const sql of ["/*M!100100 SELECT 1 */", "/* M! drop table t */ SELECT 1"]) {
		check(`harmless comment: ${name} ${sql}`, blocked(`${name} -e "${sql}"`), false);
	}
}

// ─── Reasons ─────────────────────────────────────────────────────────────────

check("pipe reason points to -c/-e/-f", reasonOf("cat x.sql | psql").includes("-c/-e"), true);
check("destructive reason names the statement", reasonOf('psql -c "DROP TABLE t"').includes("DROP statement"), true);
check("unrestricted DELETE reason", reasonOf('psql -c "DELETE FROM t"').includes("unrestricted DELETE"), true);
check("redis reason names the command", reasonOf("redis-cli flushall").includes("FLUSHALL"), true);

rmSync(project, { recursive: true, force: true });
finishTest("data-store guard");
