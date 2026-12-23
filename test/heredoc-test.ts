/**
 * Standalone test for heredoc handling in the checker.
 * Does not depend on pi: can be run with:
 *   npx tsx test/heredoc-test.ts
 */

import { checkCommand } from "../src/checker";
import { checkCommandWorkdir } from "../src/rules/workdir-guard";
import { type CheckCase, check, finishTest, runCheckCases } from "./helpers";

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
		command: "cat > a.md <<EOF\nBuilt on $(date)\nEOF",
		expectBlocked: false,
		note: "a harmless command substitution runs in an unquoted body",
	},
	{
		command: "cat > a.md <<EOF\n$(git rev-parse HEAD)\nEOF",
		expectBlocked: false,
		note: "a harmless git substitution is allowed",
	},
	{
		command: "cat > a.md <<EOF\n`npm test`\nEOF",
		expectBlocked: false,
		note: "a harmless backtick substitution is allowed",
	},
	{
		command: "cat > a.md <<EOF\n\\$(rm -rf /etc)\nEOF",
		expectBlocked: false,
		note: "an escaped dollar substitution is literal",
	},
	{
		command: "cat > a.md <<EOF\n\\`rm -rf /etc\\`\nEOF",
		expectBlocked: false,
		note: "escaped backticks are literal",
	},
	{
		command: "cat > a.md <<EOF\n$((10 / 2))\nEOF",
		expectBlocked: false,
		note: "arithmetic expansion is not command substitution",
	},
	{
		command: "cat > a.md <<EOF\nsee /etc/hosts\nEOF",
		expectBlocked: false,
		note: "an outside path outside a substitution stays data",
	},
	{
		command: "cat > a.md <<EOF\n$HOME/x\nEOF",
		expectBlocked: false,
		note: "a plain variable stays data",
	},
	{
		command: "cat > a.md <<'EOF'\n$(rm -rf /etc)\n`rm -rf /etc`\nEOF",
		expectBlocked: false,
		note: "a quoted delimiter makes every substitution literal",
	},
	{
		command: "cat > a.md <<EOF\n$(rm -rf /etc\nEOF",
		expectBlocked: false,
		note: "an unterminated dollar substitution keeps the previous verdict",
	},
	{
		command: "cat > a.md <<EOF\n`rm -rf /etc\nEOF",
		expectBlocked: false,
		note: "an unterminated backtick substitution keeps the previous verdict",
	},
	{
		command: "gh pr create --body-file - <<EOF\nOrdinary pull request prose.\nEOF",
		expectBlocked: false,
		note: "ordinary pull request prose remains data",
	},
	{
		command: "cat > a.md <<EOF\n$(echo \"issue #5\")\nEOF",
		expectBlocked: false,
		note: "a hash inside quotes is not a comment",
	},
	{
		command: "cat > a.md <<EOF\n$(git log -1 --format=\"%h (%an)\")\nEOF",
		expectBlocked: false,
		note: "parentheses inside a quoted git format remain balanced",
	},
	{
		command: "cat > a.md <<EOF\n$(echo a#b)\nEOF",
		expectBlocked: false,
		note: "a hash within a word is not a comment",
	},
	{
		command: "cat > a.md <<EOF\n$(rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a destructive dollar substitution in data is blocked",
	},
	{
		command: "cat <<EOF\n`rm -rf /etc`\nEOF",
		expectBlocked: true,
		note: "a destructive backtick substitution is blocked without an output file",
	},
	{
		command: "cat > a.md <<EOF\n${X:-$(rm -rf /etc)}\nEOF",
		expectBlocked: true,
		note: "a substitution nested in parameter expansion is blocked",
	},
	{
		command: "cat > a.md <<EOF\n$(echo \")\"; rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a quoted parenthesis does not terminate the substitution",
	},
	{
		command: "cat > a.md <<EOF\n'$(rm -rf /etc)'\nEOF",
		expectBlocked: true,
		note: "quotes in the data body do not suppress expansion",
	},
	{
		command: "cat > a.md <<EOF\n$(# don't )\n  rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "quotes and parentheses in a comment do not end the substitution",
	},
	{
		command: "cat > a.md <<EOF\n$(case x in x) rm -rf /etc;; esac)\nEOF",
		expectBlocked: true,
		note: "a case statement consumes through the final parenthesis",
	},
	{
		command: "cat > a.md <<EOF\n$(echo \"$(echo \")\")\"; rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a nested substitution has independent double quotes",
	},
	{
		command: "cat > a.md <<EOF\n$(echo \"${X:-\")\"}\"; rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a braced expansion has independent double quotes",
	},
	{
		command: "cat > a.md <<OUTER\n$(cat <<INNER\n)\nINNER\nrm -rf /etc)\nOUTER",
		expectBlocked: true,
		note: "a nested heredoc consumes through the final parenthesis",
	},
	{
		command: "cat <<A <<B\nplain text\nA\n$(rm -rf /etc)\nB",
		expectBlocked: true,
		note: "a substitution in the second heredoc is blocked",
	},
	{
		command: "psql <<EOF\nSELECT 1; $(rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a substitution in a SQL heredoc remains checked",
	},
	{
		command: "python3 - <<EOF\nprint($(rm -rf /etc))\nEOF",
		expectBlocked: true,
		note: "a substitution in an interpreter heredoc remains checked",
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
		expectBlocked: false,
		note: "interpreter reading from stdin without the dash flag gets the literal scan",
	},
	{
		command: `python3 <<'EOF' | bash
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "a shell in the same pipeline receives the body",
	},
	{
		command: `python3 <<'EOF' > r.sh; bash r.sh
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "interpreter output written to a file and run by another executor",
	},
	{
		command: `python3 - <<'EOF' > r.sh; bash r.sh
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "interpreter output written to a file and run by another executor with the dash flag",
	},
	{
		command: `python3 - <<'EOF' && sed -n 1p a.txt
print(10 / 4)
EOF`,
		expectBlocked: false,
		note: "an executor in another pipeline cannot receive the body",
	},
	...["python3", "python3 -"].flatMap((interpreter) => [
		{
			command: `cat > r.sh <<'A'; ${interpreter} <<'B'; bash r.sh
rm -rf /etc
A
print(1)
B`,
			expectBlocked: true,
			note: `another heredoc receiver keeps the shell verdict on the same line: ${interpreter}`,
		},
		{
			command: `cat > r.sh <<'A'
rm -rf /etc
A
${interpreter} <<'B'
print(1)
B
bash r.sh`,
			expectBlocked: true,
			note: `another heredoc receiver keeps the shell verdict on separate lines: ${interpreter}`,
		},
		{
			command: `${interpreter} <<'A'; ${interpreter} <<'B'
print(1 / 2)
A
print(1 / 2)
B`,
			expectBlocked: false,
			note: `two matching interpreter heredocs get the literal scan: ${interpreter}`,
		},
	]),
	{
		command: `tee r.sh <<'EOF' | python3; bash r.sh
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "tee receiving a heredoc next to an interpreter keeps the shell verdict",
	},
	{
		command: `cat <<'EOF' | tee r.sh | python3 -; bash r.sh
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "cat receiving a heredoc through tee to an interpreter keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | tee r.sh; bash r.sh
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "interpreter output through a pipe counts as captured for a later executor",
	},
	...[
		"python3 -m json.tool",
		"sed -n 1,5p",
		"sed 's/1/2/'",
		"jq .",
		"awk '{print}'",
	].map((filter) => ({
		command: `python3 <<'EOF' | ${filter}\nprint(1 / 2)\nEOF`,
		expectBlocked: false,
		note: `a data filter after the pipe keeps the literal scan: ${filter}`,
	})),
	{
		command: `python3 <<'EOF' | python3 -m json.tool --sort-keys
print(1 / 2)
EOF`,
		expectBlocked: false,
		note: "json.tool with its own options keeps the literal scan",
	},
	{
		command: `python3 <<'EOF' | python3 -B -m json.tool
print(1 / 2)
EOF`,
		expectBlocked: false,
		note: "an interpreter option before the json.tool module keeps the literal scan",
	},
	{
		command: `node <<'EOF' | sed -n 1,5p
10 / 4
EOF`,
		expectBlocked: false,
		note: "a read-only sed filter keeps the Node literal scan",
	},
	{
		command: `python3 <<'EOF' | python3
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an interpreter reading the pipe as a program keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 -
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an interpreter reading the pipe as a program with the dash flag keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | xargs rm
print(1 / 2)
EOF`,
		expectBlocked: true,
		note: "xargs after the pipe keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | awk -f prog.awk
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an awk program read from a file keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | jq --args .
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "a jq filter whose arguments are data keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | sed -n 'w r.sh'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "a sed script that writes a file keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | sed 's/a/b/e'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "the s///e flag keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | awk '{system($0)}'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an awk program that runs commands keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | awk '{print | "sh"}'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an awk program that pipes into a shell keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | awk '{print $0 | "bash"}'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an awk program that pipes a line into bash keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | awk '{while (getline) print}'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an awk program with getline keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | awk '{print > "r.sh"}'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an awk program with output redirection keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | awk 'BEGIN {@x = 1; print}'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an awk program with an @ directive keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 -c 'exec(input())'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an interpreter with inline code that reads the pipe keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 -c 'import os,sys; os.system(sys.stdin.read())'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an interpreter with inline code that runs the pipe keeps the shell verdict",
	},
	{
		command: `node <<'EOF' | node -e 'eval(require("fs").readFileSync(0, "utf8"))'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "node -e reading the pipe keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 run.py
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an interpreter script operand keeps the shell verdict",
	},
	{
		command: `node <<'EOF' | node run.js
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "a node script operand keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 -m code
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an unknown module keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 -m pdb
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "a module that reads its input as commands keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 -i x.py
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an interactive interpreter keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 /dev/stdin
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "a script operand from stdin keeps the shell verdict",
	},
	{
		command: `node <<'EOF' | node /dev/stdin
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "a node script operand from stdin keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 -m timeit
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "another module keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 -m json.tool --bogus
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "an unknown json.tool option keeps the shell verdict",
	},
	{
		command: `python3 <<'EOF' | python3 -m json.tool f.json
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "a json.tool file operand keeps the shell verdict",
	},
	{
		command: `tee r.sh <<'EOF' | python3
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "tee receiving a heredoc piped to an interpreter keeps the shell verdict",
	},
	...["| bash", "> r.sh; bash r.sh"].map((rest) => ({
		command: `(node <<'EOF'\nconsole.log(\`\ngit reset --hard\n\`)\nEOF\n) ${rest}`,
		expectBlocked: true,
		note: `subshell output is captured: ${rest}`,
	})),
	...["bash r.sh", "./r.sh", "chmod +x r.sh && ./r.sh"].map((run) => ({
		command: `node <<'EOF'\nfs.writeFileSync('r.sh', \`\nrm -rf dist\ngit clean -fdx\n\`);\nEOF\n${run}`,
		expectBlocked: true,
		note: `a script written by the program and then run: ${run}`,
	})),
	{
		command: `(cd sub && node <<'EOF'
console.log(\`
git reset --hard
\`)
EOF
)`,
		expectBlocked: false,
		note: "subshell output that is not captured is only printed",
	},
	{
		command: `node <<'EOF'
fs.writeFileSync('notes.md', \`
git clean -fdx
\`);
EOF
bash build.sh`,
		expectBlocked: false,
		note: "a later script that the program does not name",
	},
	...["2>&1 | tail -5", ">&2"].map((rest) => ({
		command: `python3 <<'EOF' ${rest}\nprint(1 / 2)\nEOF`,
		expectBlocked: false,
		note: `descriptor duplication keeps the literal scan: ${rest}`,
	})),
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
	{
		command: `cat > t/f.mjs <<'EOF'
rm -rf /etc
EOF
echo node`,
		expectBlocked: false,
		note: "an executor name used only as an echo argument does not execute the data body",
	},
	{
		command: `cat > t/f.mjs <<'EOF' && node t/f.mjs
rm -rf /etc
EOF`,
		expectBlocked: false,
		note: "a matching Node interpreter uses the program scan instead of shell analysis",
	},
	{
		command: `cat > notes.md <<'EOF'
rm -rf /etc
EOF
bash build.sh`,
		expectBlocked: false,
		note: "a markdown body is not code for a later shell script",
	},
	{
		command: `tee notes.md <<'EOF'
rm -rf /etc
EOF
printf bash`,
		expectBlocked: false,
		note: "tee is a plain data receiver and printf arguments are harmless",
	},
	{
		command: `cat > notes.md <<'EOF'; grep python notes.txt
rm -rf /etc
EOF`,
		expectBlocked: false,
		note: "a harmless grep argument can follow the receiver with a semicolon",
	},
	{
		command: `cat > notes.md <<'EOF' || rg node notes.txt
rm -rf /etc
EOF`,
		expectBlocked: false,
		note: "a harmless rg argument can follow the receiver with an OR separator",
	},
	...["bash run.sh", "bash ./run.sh", "bash < run.sh"].map((executor) => ({
		command: `cat > run.sh <<'EOF'
rm -rf /etc
EOF
${executor}`,
		expectBlocked: true,
		note: `a shell script written by the heredoc stays shell-analyzed: ${executor}`,
	})),
	...["bash x.md", "bash ./X.MD"].map((executor) => ({
		command: `cat > X.md <<'EOF'
rm -rf /etc
EOF
${executor}`,
		expectBlocked: true,
		note: `written and executed paths compare case-insensitively: ${executor}`,
	})),
	{
		command: `cat > n.md <<'EOF'
rm -rf /etc
EOF
bash ${CWD}/n.md`,
		expectBlocked: true,
		note: "an absolute shell script path matches the written file by base name",
	},
	{
		command: `cat > config.sh <<'EOF'
rm -rf /etc
EOF
bash build.sh`,
		expectBlocked: true,
		note: "a shell-extension body stays shell-analyzed even when another script runs",
	},
	{
		command: `cat > f.mjs <<'EOF'
rm -rf /etc
EOF
bash build.sh`,
		expectBlocked: true,
		note: "a code-extension body is not data for a different shell executor",
	},
	{
		command: `cat > f.mjs <<'EOF'
rm -rf /etc
EOF
python3 other.py`,
		expectBlocked: true,
		note: "a JavaScript body is not data for a Python executor",
	},
	{
		command: `cat > f.mjs <<'EOF'
rm -rf /etc
EOF
echo f.mjs; echo node`,
		expectBlocked: true,
		note: "an unrelated later mention of the written file keeps the legacy analysis",
	},
	{
		command: `cat > notes.md <<'EOF'
rm -rf /etc
EOF
sudo bash build.sh`,
		expectBlocked: true,
		note: "a wrapped executor keeps the legacy analysis",
	},
	{
		command: `cat > notes.md <<EOF
print($(rm -rf /etc))
EOF
echo node`,
		expectBlocked: true,
		note: "an expanding unquoted body keeps the legacy analysis",
	},
	{
		command: `while read l; do eval "$l"; done <<'EOF'
rm -rf /etc
EOF`,
		expectBlocked: true,
		note: "control flow keeps the legacy analysis",
	},
	{
		command: `(cat <<'EOF'
rm -rf /etc
EOF
) | bash`,
		expectBlocked: true,
		note: "grouping and a pipeline keep the legacy analysis",
	},
	{
		command: "cat > a.md <<EOF\nv$(cut -d. -f1 <<< \"$V\")\n\n# Host $(rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a here-string does not swallow a heading that follows",
	},
	{
		command: "cat > a.md <<EOF\n$(echo $((1<<3)))\n# Host $(rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a shift does not swallow a heading that follows",
	},
	{
		command: "cat > a.md <<EOF\n$(echo in case)\n# Host $(rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "the word case as an argument does not swallow what follows",
	},
	{
		command: "cat > a.md <<EOF\n$(echo \"$(git log -1 --format=\"%h # %s\")\"; rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a hash inside nested double quotes is not a comment",
	},
	{
		command: "cat > a.md <<EOF\n$(echo $(date)#x; rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a hash glued to a substitution is not a comment",
	},
	{
		command: "cat > a.md <<EOF\n$(echo a\\ #b; rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a hash after an escaped space is not a comment",
	},
	{
		command: "cat > a.md <<EOF\n$(echo $'it\\'s # '; rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "an ANSI-C quote keeps its escaped apostrophe",
	},
	{
		command: "cat > a.md <<EOF\n$(echo ${V:- # }; rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a hash inside a parameter expansion is not a comment",
	},
	{
		command: "cat > a.md <<EOF\n$(echo \"${V:-don't}\"; rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "an apostrophe in a double-quoted expansion is literal",
	},
	{
		command: "cat > a.md <<EOF\n$((echo a); rm -rf /etc)\nEOF",
		expectBlocked: true,
		note: "a subshell opening a substitution is not arithmetic",
	},
	{
		command: "cat > a.md <<EOF\n`# don't\nrm -rf /etc`\nEOF",
		expectBlocked: true,
		note: "a comment in backticks is removed",
	},
	{
		command: "cat > a.md <<EOF\nv$(cut -d. -f1 <<< \"$V\")\n\nEdit /etc/app.conf (optional)\nEOF",
		expectBlocked: false,
		note: "prose after a here-string stays data",
	},
	{
		command: "cat > a.md <<EOF\n$(echo $((1 << 4)))\nsee /etc/hosts (y)\nEOF",
		expectBlocked: false,
		note: "prose after a shift stays data",
	},
	{
		command: "cat > a.md <<EOF\n$(case \"$E\" in prod) echo p;; *) echo d;; esac)\n\nEdit /etc/app.conf (optional)\nEOF",
		expectBlocked: false,
		note: "prose after a case statement stays data",
	},
	{
		command: "cat > a.md <<EOF\n$(cat <<'X'\nhello (x)\nX\n)\nsee /etc/hosts (y)\nEOF",
		expectBlocked: false,
		note: "prose after a nested heredoc stays data",
	},
	{
		command: "python3 - <<EOF\nx = \"$(docker system prune -af)\"\nEOF",
		expectBlocked: true,
		note: "a quoted substitution is checked in python3 input",
	},
	{
		command: "psql <<EOF\nx = \"$(docker system prune -af)\"\nEOF",
		expectBlocked: true,
		note: "a quoted substitution is checked in psql input",
	},
	{
		command: "bash <<EOF\nx = \"$(docker system prune -af)\"\nEOF",
		expectBlocked: true,
		note: "a quoted substitution is checked in bash input",
	},
];

runCheckCases(cases, (command) => checkCommand(command, CWD), (command) => command.split("\n")[0]);
runCheckCases(
	[{
		command: "git commit -F - <<EOF\nOrdinary commit prose.\nEOF",
		expectBlocked: false,
		note: "ordinary commit prose remains data when the independent git commit guard is off",
	}],
	(command) => checkCommand(command, CWD, 0, CWD, { gitGuardsEnabled: false }),
	(command) => command.split("\n")[0],
);

const HINT = "the shell runs this substitution in the heredoc body; quote the delimiter (<<'EOF') to write it as text";
const guards = [
	["command guard", (command: string) => checkCommand(command, CWD)],
	["workdir guard", (command: string) => checkCommandWorkdir(command, CWD)],
] as const;
for (const [guard, run] of guards) {
	for (const filter of ["python3 -m json.tool", "sed -n 1,5p", "jq .", "awk '{print}'"]) {
		const result = run(`python3 <<'EOF' | ${filter}\nprint(1 / 2)\nEOF`);
		check(`${guard}: division after a ${filter} pipe is not an outside path`, result.dangerous, false);
	}
}
const loadingAwkStages = [
	"awk -i lib.awk '{print}'",
	"awk -ilib.awk '{print}'",
	"awk --include lib.awk '{print}'",
	"awk --include=lib.awk '{print}'",
	"sudo awk -i lib.awk '{print}'",
	"awk -l ext '{print}'",
	"awk -lext '{print}'",
	"awk --load ext '{print}'",
	"awk --load=ext '{print}'",
	"awk -e '{print}' -i lib.awk",
	"awk -e '{print}' -f prog.awk",
	"awk -D '{print}'",
	"awk --debug '{print}'",
	"awk -f prog.awk",
	"awk -E prog.awk",
	"awk '{print}' -i lib.awk",
	"awk -F, -i lib.awk '{print}'",
	"awk -'i' lib.awk '{print}'",
	"awk $OPTS '{print}'",
	"awk -v n=$N '{print n}'",
	"awk -F'|' -i lib.awk '{print}'",
	"awk -F'|' '{system($0)}'",
	"awk -F'|' '{print}' | sh",
];
const joinedScriptStages = [
	"sed 's/a/b/'e",
	"sed 's/a/b/'\"e\"",
	'sed "s/a/b/"e',
	"sed p';e'",
	"sed -ne 's/a/b/'e",
	"sed --expression 's/a/b/'e",
	"sed --expression='s/a/b/'e",
	"awk '{sys'tem'($0)}'",
	"awk '{sys''tem($0)}'",
	"awk '{print}'\"$X\"",
	"awk '{print $'\"$N\"'}'",
	'sed -n 1,5p"$X"',
	"sed $'s/a/b/\\x65'",
	"sed -n 1p $X",
];
const dataFilterStages = [
	"sed -e 's/a/b/'",
	"sed -n -e 1,5p",
	"sed -E -e 's/a/b/'",
	"sed -e 1d -e 3d",
	"sed -ne 1,5p",
	"sed -es/a/b/",
	"sed --quiet 1,5p",
	"sed --expression='s/a/b/'",
	"sed 's/a/'\"b\"'/'",
	'sed -n 1,5p "$F"',
	"awk '{ print $1 }'",
	"awk '{ print }'",
	"awk 'END { print NR }'",
	"awk '{ sum += $1 } END { print sum }'",
	"awk '{print $2; print $3}'",
	"awk '{print $1}'",
	"awk 'NR==1'",
	"awk -F, '{ print $1 }'",
	"awk -F'|' '{print $2}'",
	"awk -F '|' '{ print $2 }'",
	"awk -vx=1 '{ print x }'",
	"awk --field-separator=, '{ print $1 }'",
	"awk --assign=x=1 '{ print }'",
	"jq -cr .",
	"jq -Sc .",
	"jq -c .",
	"jq -cr .a",
	"jq -R .",
	"python3 -m json.tool --indent=2",
	"python3 -m json.tool --no-indent",
];
const continuedStages = [
	"jq . \\\n  | bash",
	"sed -n 1,5p \\\n  | bash",
	"awk '{ print $1 }' \\\n  | bash",
	"jq . \\\n  | python3",
	"sed -n 1,5p \\\n  | python3",
	"awk '{ print $1 }' \\\n  | python3",
	"jq . \\\n  > r.sh && bash r.sh",
	"sed -n 1,5p \\\n  > r.sh && bash r.sh",
	"awk '{ print $1 }' \\\n  > r.sh && bash r.sh",
	"sed -e 's/a/b/' \\\n  -e 's/c/d/e'",
	"sed -n p \\\n  -f s.sed",
	"sed s/a/b/\\\ne",
	"python3 -m json.tool \\\n  | bash",
	"awk -F'|' '{print}' \\\n  | bash",
	"jq . '\n' | bash",
	'jq . "\n" | bash',
	"jq . `\n` | bash",
	"jq . $'x\\'\n' | bash",
	"jq . ${X:-\n} | bash",
];
const unclosedStages = [
	"jq . > r.sh; X=$(date\n); bash r.sh",
	"sed -n 1,5p > r.sh; X=$(date\n); bash r.sh",
	"jq . > $(\necho r.sh); bash r.sh",
	"sed -n 1,5p | cat - <(\n  date) | bash",
	"jq . <(\necho f) | bash",
	"jq . | cat $(\necho f) | bash",
	"awk '{print}' | cat $(\necho f) | bash",
	"python3 -m json.tool | cat $(\necho f) | bash",
	"jq . $(\necho f) | bash",
	"jq .; echo $((1 +\n2)); bash r.sh",
	"sed -n p; echo $[1 +\n2]; bash r.sh",
	"jq .; A=(a\nb); bash r.sh",
	"jq .; x[1 +\n2]=3; bash r.sh",
	'jq . "$(echo "\n")" | bash',
	'sed -n p "$(echo "\n")" | bash',
	'jq . "${X:-"\n}" | bash',
	'jq . "`echo "\n"`" | bash',
	"jq . $(case x in a)\n echo f;; esac) | bash",
	"(jq .) | cat $(\necho f) | bash",
];
const hiddenOpenStages = [
	"sed -n 1,5p > r.sh; echo $(date)# \\\n; bash r.sh",
	"jq . > r.sh; echo $((1))# \\\n; bash r.sh",
	"jq . > r.sh; echo <(true)# \\\n; bash r.sh",
	"jq . > r.sh; echo a\\ # \\\n; bash r.sh",
	"jq . > r.sh; echo a\\;# \\\n; bash r.sh",
	"jq . > r.sh; echo a\\(# \\\n; bash r.sh",
	"jq . > r.sh; A=(a)# \\\n; bash r.sh",
	"sed -n p | cat - $(true)# \\\n| bash",
	"awk '{print}' | cat - $(true)# \\\n| bash",
	"python3 -m json.tool | cat - $(true)# \\\n| bash",
	"sed -n 1,5p > r.sh; X=$(echo ${Y:-)}\n); bash r.sh",
	'jq . > r.sh; X="$(echo ${Y:-)}"\n")"; bash r.sh',
	'jq . > r.sh; X="$(case y in y) echo a"\n" ;; esac)"; bash r.sh',
	"jq . > r.sh; echo $[1+$(echo ]0 | tr -d ])\n]; bash r.sh",
	"jq . > r.sh; x[1+$(echo ])\n]=2; bash r.sh",
	"jq . > r.sh; A=(${Y:-)}\n); bash r.sh",
	"jq . > r.sh; echo ${Y:-$(echo })\n); bash r.sh",
];
const processIdStages = [
	"sed -n 1,5p > r.sh; echo $$'\\' 'x\n'; bash r.sh #'",
	"jq . > r.sh; echo a$$'\\'b 'x\n'; bash r.sh #'",
	"sed -n p > r.sh; echo $X$$'\\' 'x\n'; bash r.sh #'",
	"jq . > r.sh; echo $$$'\\'\n'; bash r.sh",
	"jq . > r.sh; echo $${X:-'\n'}; bash r.sh",
	"jq . > r.sh; echo $$(\n); bash r.sh",
	"jq . > r.sh; X=$(# )\n); bash r.sh",
];
const miscountedStages = [
	"python3 -x - -m json.tool",
	"python3 -ux - -m json.tool",
	"python3 -x run.py -m json.tool",
	"python3 -x -mcode -m json.tool",
	"python3 -W $X -m json.tool",
	"sed -l 1p e",
	"sed -l 1p 's/x/y/e'",
	"sed -nl 1p e",
	"sed -l 5 -n p",
	"sed --line-length 5 p",
	"sed --line-length=5 p",
	"sed -H p",
	"awk --assign 'x=1{system($0)}' '{print}'",
	"awk --field-separator , '{ print $1 }'",
];
const countedStages = [
	"python3 -x -m json.tool",
	"jq --arg x 1 .",
	"jq --argjson x 1 .",
	"jq --slurpfile x f.json .",
	"jq --rawfile x f.txt .",
	"awk -F ';' '{ print $1 }'",
	"awk -F';' '{ print $1 }'",
	"jq . # don't",
	"jq . --arg p \"$$\"",
	"jq . --arg p $$'\\'",
	"jq . --arg p $$$'\\''",
	"jq . > $${OUT}",
	"jq .; # don't",
	"jq . | head -n $((1 + 2))",
	"jq . > ${OUT}",
	"sed -n 1p # a \\",
	"jq . # (",
	"jq '.a | length(1)'",
	'jq --arg d "$(date)" .',
	'jq --arg d "${HOME}" .',
	"sed -n 1p <(date)",
];
const closedCommands = [
	"X=$(python3 <<'EOF' | jq .\nprint(1 / 2)\nEOF\n)",
	"(cd sub && python3 <<'EOF' | jq .\nprint(1 / 2)\nEOF\n)",
	"X=$(python3 <<'EOF' | sed -n 1,5p\nprint(1 / 2)\nEOF\n)",
	"(cd sub && python3 <<'EOF' | awk '{ print $1 }'\nprint(1 / 2)\nEOF\n)",
	"echo \"$(date)\"; python3 <<'EOF' | jq .\nprint(1 / 2)\nEOF",
];
for (const command of closedCommands) {
	check(`a closed heredoc line keeps the data filter: ${command}`, guards.some(([, run]) => run(command).dangerous), false);
}
const stageVerdicts = [
	{ stages: continuedStages, blocked: true },
	{ stages: unclosedStages, blocked: true },
	{ stages: hiddenOpenStages, blocked: true },
	{ stages: processIdStages, blocked: true },
	{ stages: miscountedStages, blocked: true },
	{ stages: countedStages, blocked: false },
	{ stages: loadingAwkStages, blocked: true },
	{ stages: joinedScriptStages, blocked: true },
	{ stages: dataFilterStages, blocked: false },
];
for (const { stages, blocked } of stageVerdicts) {
	for (const stage of stages) {
		for (const body of ["print(1 / 2)", "rm -rf /etc"]) {
			const command = `python3 <<'EOF' | ${stage}\n${body}\nEOF`;
			check(`${body} into ${stage} ${blocked ? "stays blocked" : "is allowed"}`, guards.some(([, run]) => run(command).dangerous), blocked);
		}
	}
}
const hintCases: { note: string; command: string; plain: string }[] = [
	{ note: "$(...)", command: "cat > a.md <<EOF\n$(rm -rf /etc)\nEOF", plain: "rm -rf /etc" },
	{ note: "Markdown backtick", command: "cat > a.md <<EOF\nRun `rm -rf /etc` to reset.\nEOF", plain: "rm -rf /etc" },
	{ note: "nested heredoc", command: "cat > a.md <<EOF\n$(cat <<X\n$(rm -rf /etc)\nX\n)\nEOF", plain: "rm -rf /etc" },
];
const unhintedCommands = [
	"rm -rf /etc",
	"echo $(rm -rf /etc)",
	"bash <<'EOF'\nrm -rf /etc\nEOF",
	"cat <<EOF; rm -rf /etc\nbuilt on $(date)\nEOF",
];

for (const [guard, run] of guards) {
	for (const { note, command, plain } of hintCases) {
		check(`${guard}: ${note} keeps the reason and appends the hint once`, run(command).reason, `${run(plain).reason} — ${HINT}`);
	}
	for (const command of unhintedCommands) {
		const result = run(command);
		check(`${guard}: no hint for ${JSON.stringify(command)}`, [result.dangerous, result.reason.includes(HINT)], [true, false]);
	}
}
finishTest("heredoc substitution hint");
