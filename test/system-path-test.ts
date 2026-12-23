import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { checkCommand } from "../src/checker";
import { checkCommandWorkdir } from "../src/rules/workdir-guard";
import type { CheckResult } from "../src/rules/types";
import { check, finishTest } from "./helpers";

const CWD = "/home/user/projects/demo";

function verdict(command: string): CheckResult {
	const result = checkCommand(command, CWD);
	return result.dangerous ? result : checkCommandWorkdir(command, CWD);
}

const blocked = [
	'xargs psql -c "/* x */ SELECT 1"',
	'nix-shell --run "! /usr/bin/rm -rf / x"',
	"echo x > /usr/local/bin/node",
	"cat a.sh > /usr/local/bin/python3",
	"curl -s http://localhost/k > /usr/local/bin/kubectl",
	"cat > /usr/local/bin/npm <<'EOF'\nx\nEOF",
	"make 2> /bin/ls",
	"echo x > /bin/bash",
	'echo x >> "/usr/local/bin/git"',
	"echo x >| /usr/local/bin/node",
	"echo x &> /usr/local/bin/node",
	"echo x >& /usr/local/bin/node",
	"wc -c < /usr/local/bin/node",
	'bash -c "echo x > /bin/bash"',
	"echo x | tee /usr/local/bin/node",
	"tee ';' /usr/local/bin/node",
	"echo $(date) /usr/local/bin/node > /usr/local/bin/node",
	"flock /usr/local/bin/node cat a",
	"sudo -e /usr/local/bin/node",
	"/usr/bin/time curl https://example.com",
	"/usr/bin/env ssh prod.example.com",
	"/usr/bin/env FOO=1 curl https://example.com",
	"/usr/bin/time rsync -a a u@h:/x",
	"/usr/bin/sudo reboot",
	"/usr/bin/sudo shutdown -h now",
	"/usr/bin/sudo systemctl reboot",
	"/usr/bin/time cp -t/etc a",
	"/usr/bin/sudo tar -czf/etc/x.tgz src",
	"/usr/bin/sudo dd if=/etc/x of=out",
	"/usr/bin/flock l curl https://example.com",
	"/usr/bin/find . -exec cp -t/etc {} +",
	"/usr/bin/xargs -n1 cp -t/etc a",
	"echo 'DROP TABLE x' | /usr/bin/env psql",
	"/usr/bin/time /usr/bin/curl https://example.com",
	"/usr/local/bin/kubectl delete ns prod",
	"/opt/homebrew/bin/kubectl delete pod x",
	"/usr/local/bin/npm unpublish pkg --force",
	"/usr/local/bin/pnpm unpublish x",
	"/opt/homebrew/bin/npx -c 'git push'",
	"/usr/bin/su -c 'git push'",
	"/usr/bin/su root --command='git push'",
	"/bin/bash <<< 'git reset --hard'",
	"/usr/bin/psql app <<'EOF'\nDROP TABLE users;\nEOF",
	"for x in 1; do /usr/bin/kubectl delete pod $x; done",
	"sudo /usr/bin/kubectl delete pod x",
	"/usr/local/bin/terraform destroy",
	"/usr/local/bin/docker compose down -v",
	"/usr/bin/crontab -r",
	"/usr/local/bin/redis-cli FLUSHALL",
	"/usr/bin/sed -i s/a/b/ .git/config",
	"sudo /usr/bin/sed -i s/a/b/ .git/config",
	"/usr/bin/perl -pi -e s/a/b/ .git/config",
	"/usr/bin/rsync -a a .git/",
	"/usr/bin/tar xf x.tar -C .git",
	"/bin/chmod 000 .git",
	"/bin/cp a .git/config",
	"/bin/mv .git x",
	"/usr/bin/touch .git/x",
	"doas reboot",
	"doas -u bob shutdown -h now",
	"setsid reboot",
	"command reboot",
	"stdbuf -oL shutdown now",
	"stdbuf -oL sudo reboot",
	"flock l reboot",
	"watch reboot",
	"flock l curl https://example.com",
	"flock -w 5 l ssh prod.example.com",
	"flock /tmp/a.lock rsync -a a u@h:/x",
	"flock l scp a u@h:/x",
	"flock --wait 5 l cp -t/etc a",
	"watch -q 3 cp -t/etc a",
	"watch --equexit 3 cp -t/etc a",
	"watch -s dir cp -t/etc a",
	"/usr/bin/p4 delete //depot/x.c",
	"sudo -u bob /usr/bin/p4 obliterate -y //depot/x.c",
	"/usr/bin/env python3 -c 'import shutil; shutil.rmtree(\"..\")'",
	"/usr/bin/sudo python3 -c 'import shutil; shutil.rmtree(\"..\")'",
	"/usr/bin/sudo -u root python3 -c 'import shutil; shutil.rmtree(\"..\")'",
	"/usr/bin/nice -n 5 python3 -c 'import shutil; shutil.rmtree(\"..\")'",
	"sudo -u root /usr/bin/python3 -c 'import shutil; shutil.rmtree(\"..\")'",
	"/usr/bin/flock l -c 'git push'",
	"/usr/bin/flock l -c 'rm -rf ..'",
	"/usr/bin/env -S 'git push'",
	"sudo -u root flock l -c 'git push'",
	"/usr/bin/timeout \"$N\" curl https://example.com",
	"2>/dev/null /usr/bin/env python3 -c 'import shutil; shutil.rmtree(\"..\")'",
	"/usr/bin/env node -e 'execSync(\"git reset --hard\")'",
	"/usr/bin/env -iS 'git reset --hard'",
	"/usr/bin/env ruby -e 'File.delete(\"/etc/x\")'",
	"/usr/bin/env python3 -c 'open(\"/etc/x\",\"w\")'",
	"/usr/bin/xargs -n 1 python3 -c 'open(\"/etc/x\",\"w\")'",
];

const allowed = [
	'doas echo "a / b" >&2',
	"command -v cp -t/etc a",
	"command -v curl -o/etc/x http://localhost",
	"/usr/bin/git status",
	"/usr/local/bin/node server.js",
	"stdbuf -oL grep reboot app.log",
	"tail -f app.log | stdbuf -oL grep shutdown",
	"command -v shutdown",
	"command -v reboot",
	"caffeinate -i make halt",
	"setsid npm run shutdown",
	"flock .lock grep -r reboot src",
	"doas grep shutdown f",
	"command grep reboot f",
	"stdbuf -oL sudo grep reboot f",
	"/usr/bin/time /usr/bin/curl http://localhost",
	"/usr/bin/env /usr/bin/curl -so /dev/null http://localhost",
	"/usr/bin/find . -exec /usr/bin/grep x {} +",
	"ls | /usr/bin/xargs /bin/cat",
	"/usr/bin/env python3 a.py",
	"/usr/bin/env node -e 'console.log(1)'",
	"/usr/bin/sudo python3 -c 'print(1)'",
	"/usr/bin/flock l -c 'npm test'",
	"/usr/bin/env -S 'node a.js'",
	"/usr/bin/env -S 'FOO=1 node a.js'",
	"sudo /usr/bin/env python3 a.py",
	"nice -n 5 /usr/bin/env node -e 'console.log(1)'",
	"/usr/bin/env node -e 'execSync(\"git status\")'",
	"/usr/bin/env ruby -e 'puts 1'",
	"/usr/bin/env perl -e 'print 1'",
	"/usr/bin/env awk '{print $1 / 2}' f.txt",
	"/usr/bin/env grep '/api/' src",
	"/usr/bin/env -iS 'node a.js'",
];

for (const command of blocked) check(`blocks: ${JSON.stringify(command)}`, verdict(command).dangerous, true);
for (const command of allowed) check(`allows: ${JSON.stringify(command)}`, verdict(command).dangerous, false);

const COMMAND_NAMES = [
	"aws", "awk", "bash", "cat", "chmod", "chown", "cp", "crontab", "curl", "dd", "docker", "env", "find", "flyctl", "gh", "git",
	"grep", "kubectl", "ln", "make", "mv", "mysql", "node", "npm", "npx", "perl", "psql", "python3", "redis-cli", "rm", "rsync",
	"scp", "sed", "sh", "shred", "ssh", "su", "sudo", "systemctl", "tar", "tee", "terraform", "time", "timeout", "wget", "xargs",
];

function stringLiterals(file: string): string[] {
	const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
	const literals: string[] = [];
	const visit = (node: ts.Node): void => {
		if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) literals.push(node.text);
		ts.forEachChild(node, visit);
	};
	visit(source);
	return literals;
}

function systemPathForms(command: string): string[] {
	const names = new RegExp(`(?<=^|[\\s;&|(])(?:${COMMAND_NAMES.join("|")})(?=$|[\\s;&|)])`, "g");
	const forms = [...command.matchAll(names)].map(
		(match) => `${command.slice(0, match.index)}/usr/bin/${match[0]}${command.slice(match.index + match[0].length)}`,
	);
	return forms.length > 1 ? [...forms, command.replace(names, (name) => `/usr/bin/${name}`)] : forms;
}

const testDirectory = dirname(fileURLToPath(import.meta.url));
const commands = new Set(
	readdirSync(testDirectory)
		.filter((file) => file.endsWith("-test.ts"))
		.flatMap((file) => stringLiterals(join(testDirectory, file))),
);
const weakened: string[] = [];
let forms = 0;
for (const command of commands) {
	const pathForms = systemPathForms(command);
	if (pathForms.length === 0 || !verdict(command).dangerous) continue;
	for (const form of pathForms) {
		forms++;
		if (!verdict(form).dangerous) weakened.push(form);
	}
}
check("the suites hold blocked commands to rewrite with a system path", forms > 500, true);
check("every blocked command of the suites stays blocked with a system path", weakened, []);

finishTest("system-path");
