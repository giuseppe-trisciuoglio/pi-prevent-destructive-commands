/**
 * Standalone test for heredoc handling in the checker.
 * Does not depend on pi: can be run with:
 *   npx tsx test/heredoc-test.ts
 */

import { checkCommand } from "../src/checker";
import { type CheckCase, runCheckCases } from "./helpers";

const CWD = "/home/user/projects/demo";

const cases: CheckCase[] = [
	// ─── Heredoc bodies are data, not command lines ───────────────────────────
	{
		command: `cat > docs/nota.md <<'EOF'
# Nota
Questo documento descrive la struttura del **progetto** e i dettagli del [setup](../setup.md).
Vedi anche l'uso del *glob* e del /Users/giuseppe/backup.
EOF`,
		expectBlocked: false,
		note: "Italian prose with 'del' + markdown glob / absolute path inside a quoted heredoc",
	},
	{
		command: `cat > file.md <<EOF
La copia del /Users/giuseppe/backup non è permessa, né del ~/.ssh/config.
EOF`,
		expectBlocked: false,
		note: "unquoted delimiter, prose only, data sink (cat)",
	},
	{
		command: `tee /tmp/x.txt <<'JSON'
{"key": "value del [array] e del *star*"}
JSON`,
		expectBlocked: false,
		note: "other data sinks are skipped too",
	},
	{
		command: `cat <<'EOF'
EOF`,
		expectBlocked: false,
		note: "empty body",
	},
	{
		command: `cat <<- 'EOF'
	testo del **file** con tab
	EOF`,
		expectBlocked: false,
		note: "<<- terminator with leading tabs",
	},
	{
		command: `echo start; cat > a.txt <<'EOF'
del /etc/passwd nel testo
EOF
echo done`,
		expectBlocked: false,
		note: "heredoc starting on a later line of a multi-line command",
	},
	{
		command: `cat <<A <<B
prosa del **primo** corpo
A
ancora prosa del /Users/assoluto
B`,
		expectBlocked: false,
		note: "two heredocs on one line, both bodies consumed in order",
	},
	{
		command: `sh -c 'cat > f <<EOF
testo del **file** dentro bash -c
EOF'`,
		expectBlocked: false,
		note: "heredoc nested inside a shell -c string",
	},

	// ─── Heredoc bodies that ARE executed stay analyzed ───────────────────────
	{
		command: `bash <<'EOF'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "body fed to a shell is executed",
	},
	{
		command: `cat <<'EOF' | bash
rm ~/.ssh/id_rsa
EOF`,
		expectBlocked: true,
		note: "body piped into a shell through the command line",
	},
	{
		command: `python3 <<'PY'
rm /etc/passwd
PY`,
		expectBlocked: true,
		note: "interpreter reading from stdin: body analyzed at token level",
	},
	{
		command: `bash -c 'bash <<EOF
rm -rf ~
EOF'`,
		expectBlocked: true,
		note: "executor heredoc nested inside bash -c",
	},
	{
		command: `ssh prod <<'EOF'
rm -rf /var/log
EOF`,
		expectBlocked: true,
		note: "body executed on a remote host",
	},
	{
		command: `bash <<'EOF'
cat > inner.txt <<INNER
prosa innocua del **testo**
INNER
rm /etc/hosts
EOF`,
		expectBlocked: true,
		note: "inner data heredoc skipped, surrounding lines still analyzed",
	},
	{
		command: `bash <<'EOF'
echo del testo innocuo
EOF`,
		expectBlocked: false,
		note: "prose under an executor is fine unless a path-like word follows",
	},
	{
		command: `python3 - <<'PY'
from pathlib import Path
root = Path.cwd() / 'notes.md'
print(root)
PY`,
		expectBlocked: false,
		note: "the / operator of a pathlib expression is code, not a path",
	},
	{
		command: `python3 - <<'PY'
# find the edge
print(1)
PY`,
		expectBlocked: false,
		note: "a comment word is not a shell command",
	},
	{
		command: `node - <<'EOF'
const a = 10 / 4;
console.log(a)
EOF`,
		expectBlocked: false,
		note: "the / operator of a division is code, not a path",
	},
	{
		command: `python3 - <<'PY'
Path.cwd() / 'notes.md'
PY
ssh prod`,
		expectBlocked: true,
		note: "a shell executor on the command line keeps the shell analysis of the body",
	},
	{
		command: `python3 - <<PY
print($(rm -rf /etc))
PY`,
		expectBlocked: true,
		note: "an unquoted delimiter with a shell expansion keeps the shell analysis",
	},
	{
		command: `python3 - <<PY
from pathlib import Path
root = Path.cwd() / 'notes.md'
PY`,
		expectBlocked: false,
		note: "an unquoted delimiter without expansions still gets the literal scan",
	},

	...[
		["python3", 's = "git push --force origin feature/x"'],
		["python3", 's = "curl https://api.example.com/v1/users"'],
		["python3", "msgs = [{'role': 'system'}]\ncmd = 'curl https://api.example.com/v1/users'"],
		["python3", "print('file system')\ndoc = 'git push --force origin feature/x'"],
		["node", "re.exec(s)\nconst d = 'git push --force origin feature/x'"],
		["python3", "subprocess.run(['npm', 'test'])\ndoc = 'git push --force origin feature/x'"],
	].map(([interpreter, body]) => ({
		command: `${interpreter} - <<'EOF'\n${body}\nEOF`,
		expectBlocked: false,
		note: `a string that only holds text is not a command: ${body}`,
	})),

	...[
		["python3", "r = client.get(f'/api/users/{uid}')"],
		["python3", "assert paths == ['../lib/a.js']"],
		["node", "const routes = ['/api/users'];"],
	].map(([interpreter, body]) => ({
		command: `${interpreter} - <<'EOF'\n${body}\nEOF`,
		expectBlocked: false,
		note: `the literal scan can only allow a body: ${body}`,
	})),

	// ─── Conservative bail-out keeps the legacy whole-string analysis ────────
	{
		command: `cat <<EOF
del /etc/passwd
(no terminator)`,
		expectBlocked: true,
		note: "missing terminator: extraction bails, whole string analyzed as before",
	},
	{
		command: `cat <<$DELIM
del /etc/passwd
$DELIM`,
		expectBlocked: true,
		note: "variable delimiter: not statically knowable, bail out",
	},
	{
		command: `cat <<< del /etc/passwd`,
		expectBlocked: true,
		note: "here-string: untouched by extraction (legacy token behavior)",
	},
];

runCheckCases(cases, (command) => checkCommand(command, CWD), (command) => command.split("\n")[0]);
