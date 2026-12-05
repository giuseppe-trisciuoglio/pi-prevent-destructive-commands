/**
 * Standalone smoke test for tokenizer + checker.
 * Does not depend on pi: can be run with:
 *   npx tsx test/smoke-test.ts
 *   npx jiti test/smoke-test.ts
 */

import { tokenize } from "../src/tokenizer";
import { checkTokens } from "../src/checker";
import { type CheckCase, runCheckCases } from "./helpers";

const CWD = "/home/user/projects/demo";

const cases: CheckCase[] = [
	// ─── Destructive Git ──────────────────────────────────────────────────────
	{ command: "git reset --hard", expectBlocked: true },
	{ command: "git reset --hard HEAD~3", expectBlocked: true },
	{ command: "git clean -fd", expectBlocked: true },
	{ command: "git clean -n", expectBlocked: false, note: "dry-run allowed" },
	{ command: "git push --force origin main", expectBlocked: true },
	{ command: "git push -f origin main", expectBlocked: true },
	{ command: "git push --force-with-lease", expectBlocked: true },
	{ command: "git push origin main", expectBlocked: true, note: "push guard active by default" },
	{ command: "git push --delete origin feature", expectBlocked: true },
	{ command: "git branch -D old-feature", expectBlocked: true },
	{ command: "git branch -d old-feature", expectBlocked: false, note: "-d is safe" },
	{ command: "git tag -d v1.0", expectBlocked: true },
	{ command: "git checkout -f .", expectBlocked: true },
	{ command: "git rebase main", expectBlocked: true },
	{ command: "git filter-branch --HEAD", expectBlocked: true },
	{ command: "git reflog expire --expire=now --all", expectBlocked: true },
	{ command: "git update-ref -d refs/heads/x", expectBlocked: true },

	// ─── Git add/commit (flag enabled) ────────────────────────────────────────
	{ command: "git add .", expectBlocked: true },
	{ command: "git commit -m 'wip'", expectBlocked: true },

	// ─── Git global flags before subcommand (-C, -c, --git-dir, ...) ───────────
	{ command: "git -C /tmp/repo reset --hard", expectBlocked: true, note: "global flag -C" },
	{ command: "git -C /tmp/repo commit -m x", expectBlocked: true, note: "global flag -C" },
	{ command: "git -C /tmp/repo push --force origin main", expectBlocked: true, note: "global flag -C" },
	{ command: "git --git-dir=/tmp/x reset --hard", expectBlocked: true, note: "global flag with =" },
	{ command: "git --git-dir /tmp/x --work-tree /tmp/y push --force", expectBlocked: true, note: "separated global flags" },
	{ command: "git --no-pager -C /tmp/x log", expectBlocked: false, note: "global flags, safe subcommand" },
	{ command: "git -c core.editor=vim status", expectBlocked: false, note: "global flag -c with safe subcommand" },

	// ─── rm / path-sensitive ──────────────────────────────────────────────────
	{ command: "rm ./dist/build.js", expectBlocked: false, note: "inside cwd" },
	{ command: "rm dist/old.log", expectBlocked: false, note: "inside cwd" },
	{ command: "rm /etc/passwd", expectBlocked: true, note: "outside cwd" },
	{ command: "rm ~/.ssh/id_rsa", expectBlocked: true, note: "outside cwd" },
	{ command: "rm ../../secret.txt", expectBlocked: true, note: "outside cwd" },
	{ command: "rm -rf /", expectBlocked: true, note: "outside cwd" },
	{ command: "rmdir /tmp/old", expectBlocked: false, note: "system temp is the one allowed exception" },
	{ command: "rm -rf /tmp", expectBlocked: true, note: "the temp root itself is never a valid target" },
	{ command: "rm -rf /tmp/", expectBlocked: true, note: "the temp root itself is never a valid target" },
	{ command: "shred ./secrets.txt", expectBlocked: false, note: "inside cwd" },

	// ─── cd tracking ────────────────────────────────────────────────────────
	{
		command: "cd /; rm etc/passwd",
		expectBlocked: true,
		note: "cd shifts effective cwd to /, so etc/passwd resolves to /etc/passwd (outside real cwd)",
	},
	{
		command: "cd /etc && rm -rf secrets",
		expectBlocked: true,
		note: "cd shifts effective cwd to /etc, target resolves outside real cwd",
	},
	{
		command: "cd ..; rm secret.txt",
		expectBlocked: true,
		note: "cd .. moves effective cwd to the parent of the real cwd",
	},
	{
		command: "cd ./dist && rm build.js",
		expectBlocked: false,
		note: "cd into a subdirectory of cwd: target still resolves inside the real cwd",
	},
	{
		command: "cd \"$SOME_VAR\" && rm x",
		expectBlocked: true,
		note: "cd target is a variable: effective cwd becomes unresolvable, so subsequent rm is blocked conservatively",
	},

	{ command: "echo cd a/b && rm -rf ../../x/y", expectBlocked: true, note: "cd as an argument does not shift the cwd" },
	{ command: "cd nope/a; rm -rf ../../x/y", expectBlocked: true, note: "an unchained cd may have failed" },
	{ command: "cd a/b || true; rm -rf ../../x/y", expectBlocked: true, note: "cd guarded by || true may have failed" },
	{ command: "cd a && true; rm -rf ../../x/y", expectBlocked: true, note: "certainty ends with the && chain" },
	{ command: "cd .'.' && rm -rf other/x", expectBlocked: true, note: "quote-concatenated cd target" },
	{ command: "cd\nrm -rf Documents/x", expectBlocked: true, note: "bare cd on its own line goes home" },
	{ command: "rm -rf {..,}/x", expectBlocked: true, note: "brace expansion to .." },
	{ command: "rm -rf src/{a,b}", expectBlocked: false, note: "brace expansion inside cwd" },
	{ command: "cd a && cd b && rm ../../x/y", expectBlocked: false, note: "chained cds stay inside cwd" },
	{ command: "cd dist || exit 1; rm ../x/y", expectBlocked: false, note: "cd || exit is certain" },
	{ command: "cd dist; rm build.js", expectBlocked: false, note: "unchained cd, target inside from both directories" },

	// ─── Docker ───────────────────────────────────────────────────────────────
	{ command: "docker rm abc", expectBlocked: true },
	{ command: "docker rmi img:latest", expectBlocked: true },
	{ command: "docker container rm abc", expectBlocked: true },
	{ command: "docker volume prune", expectBlocked: true },
	{ command: "docker system prune -af", expectBlocked: true },
	{ command: "docker compose down -v", expectBlocked: true },
	{ command: "docker compose down", expectBlocked: false },
	{ command: "docker ps", expectBlocked: false },
	{ command: "docker-compose down -v", expectBlocked: true, note: "legacy binary" },
	{ command: "docker-compose rm", expectBlocked: true },
	{ command: "docker-compose rm -f", expectBlocked: true },
	{ command: "sudo docker-compose down -v", expectBlocked: true, note: "wrapper" },
	{ command: 'bash -c "docker-compose rm -f"', expectBlocked: true, note: "nested shell" },
	{ command: "cd . && docker-compose down -v", expectBlocked: true },
	{ command: "docker-compose down", expectBlocked: false },
	{ command: "docker-compose up -d", expectBlocked: false },
	{ command: "docker-compose ps", expectBlocked: false },
	{ command: "docker-compose logs", expectBlocked: false },
	{ command: "cat docker-compose.yml", expectBlocked: false, note: "file argument, not the binary" },

	// ─── AWS ──────────────────────────────────────────────────────────────────
	{ command: "aws s3 rm s3://bucket/key", expectBlocked: true },
	{ command: "aws ec2 terminate-instances --instance-ids i-1", expectBlocked: true },
	{ command: "aws rds delete-db-instance --db-instance-id x", expectBlocked: true },
	{ command: "aws cloudformation delete-stack --stack-name x", expectBlocked: true },
	{ command: "aws s3 ls", expectBlocked: false },

	// ─── Wrappers + shell + find + xargs ──────────────────────────────────────
	{ command: "sudo rm /etc/hosts", expectBlocked: true },
	{ command: "sudo git reset --hard", expectBlocked: true },
	{ command: "env -i rm /etc/passwd", expectBlocked: true },
	{ command: "timeout 10 rm /etc/shadow", expectBlocked: true },
	{ command: 'bash -c "rm /etc/passwd"', expectBlocked: true },
	{ command: "sh -c 'git push --force'", expectBlocked: true },
	{ command: "find / -exec rm {} \\;", expectBlocked: true },
	{ command: "find . -exec rm {} \\;", expectBlocked: true, note: "{} is unresolvable (outside cwd)" },
	{ command: "find . -name x -delete", expectBlocked: false, note: "-delete inside cwd, like rm ./x" },
	{ command: "find . -name \"*.log\" -delete", expectBlocked: false, note: "-delete inside cwd" },
	{ command: "find dist -type f -delete", expectBlocked: false, note: "-delete inside cwd" },
	{ command: "find . -name \"*.log\" -print", expectBlocked: false, note: "no -delete: unchanged" },
	{ command: "find /etc -delete", expectBlocked: true, note: "start path outside cwd" },
	{ command: "find .. -delete", expectBlocked: true, note: "start path outside cwd" },
	{ command: "find ~ -delete", expectBlocked: true, note: "start path outside cwd" },
	{ command: "find /tmp -delete", expectBlocked: true, note: "system temp root itself" },
	{ command: "find /tmp -maxdepth 1 -delete", expectBlocked: true, note: "system temp root itself" },
	{ command: "find /tmp -name x", expectBlocked: false, note: "read-only find of temp root" },
	{ command: "find /tmp/mydir -delete", expectBlocked: false, note: "like rm -rf /tmp/mydir" },
	{ command: "find ~/.agents/skills -delete", expectBlocked: true, note: "installed-skills root" },
	{ command: "find -name \"*.log\" -delete", expectBlocked: false, note: "default start path . inside cwd" },
	{ command: "cd \"$DIR\" && find -delete", expectBlocked: true, note: "unresolvable cwd, default start path" },
	{ command: "cd \"$DIR\" && find . -delete", expectBlocked: true, note: "unresolvable cwd" },
	{ command: "cd src && find -delete", expectBlocked: false, note: "known in-cwd directory" },
	{ command: "cd .. && find -delete", expectBlocked: true, note: "cd leaves cwd" },
	{ command: "find . -name a -o -name b -delete", expectBlocked: false, note: "-delete inside expression" },
	{ command: "find . \\( -name a -o -name b \\) -delete -print", expectBlocked: true, note: "pre-existing: a group is read as a start path and fails closed, with or without -delete" },
	{ command: "find /etc -print -delete", expectBlocked: true, note: "-delete after -print" },
	{ command: "find /tmp -type f -delete -exec echo {} \\;", expectBlocked: true, note: "-delete with -exec" },
	{ command: "find . -delete -exec rm /etc/x \\;", expectBlocked: true, note: "-exec delegate still checked" },
	{ command: "sudo find /tmp -delete", expectBlocked: true, note: "wrapper" },
	{ command: "bash -c 'find /etc -delete'", expectBlocked: true, note: "nested shell" },
	{ command: "bash -c 'find /tmp -delete'", expectBlocked: true, note: "nested shell, temp root" },
	{ command: "find /tmp -exec true \\; -delete", expectBlocked: true, note: "find -delete review follow-up" },
	{ command: "find /tmp -exec true ';' -delete", expectBlocked: true, note: "find -delete review follow-up" },
	{ command: "find /tmp -type f -exec true \\; -delete", expectBlocked: true, note: "find -delete review follow-up" },
	{ command: "find /tmp -ok true \\; -delete", expectBlocked: true, note: "find -delete review follow-up" },
	{ command: "find ~/.agents/skills -exec true \\; -delete", expectBlocked: true, note: "find -delete review follow-up" },
	{ command: "find /tmp -exec true + -delete", expectBlocked: true, note: "find -delete review follow-up" },
	{ command: "find /tmp -name x -exec grep -delete {} \\;", expectBlocked: false, note: "find -delete review follow-up" },
	{ command: "find /tmp -name x ; ls -delete", expectBlocked: false, note: "find -delete review follow-up" },
	{ command: "cd /tmp && find -mindepth 1 -delete", expectBlocked: true, note: "find -delete review follow-up" },
	{ command: "cd /tmp && find -type f -delete", expectBlocked: true, note: "find -delete review follow-up" },
	{ command: "find -name \"*.log\" -delete", expectBlocked: false, note: "find -delete review follow-up" },
	{ command: "cd src && find -type f -delete", expectBlocked: false, note: "find -delete review follow-up" },
	{ command: "find -L dist -delete", expectBlocked: false, note: "find -delete review follow-up" },
	{ command: "find -L /tmp -delete", expectBlocked: true, note: "find -delete review follow-up" },
	{ command: "find . -name x | grep -delete", expectBlocked: false, note: "-delete belongs to grep" },
	{ command: "find /tmp -name x | grep -delete", expectBlocked: false, note: "-delete belongs to grep" },
	{
		command: "echo foo | xargs rm",
		expectBlocked: true,
		note: "rm has no explicit target: real args arrive via stdin and can't be verified, so blocked conservatively",
	},
	{
		command: "find . -name '*.log' | xargs rm",
		expectBlocked: true,
		note: "same as above: xargs delegate has no explicit target",
	},
	{
		command: "cat ids.txt | xargs rm ./known-file.txt",
		expectBlocked: false,
		note: "explicit target given, resolvable and inside cwd -- still verified normally",
	},
	{
		command: "cat ids.txt | xargs rm /etc/passwd",
		expectBlocked: true,
		note: "explicit target given but outside cwd",
	},
	{ command: 'watch "rm /etc/passwd"', expectBlocked: true },

	// ─── System commands (crontab) ────────────────────────────────────────────
	{ command: "crontab -r", expectBlocked: true },
	{ command: "crontab -r -u bob", expectBlocked: true },
	{ command: "crontab -u bob -r", expectBlocked: true },
	{ command: "crontab -ri", expectBlocked: true },
	{ command: "crontab -ir", expectBlocked: true },
	{ command: "crontab -ru bob", expectBlocked: true },
	{ command: "sudo crontab -r", expectBlocked: true, note: "wrapper" },
	{ command: 'bash -c "crontab -r"', expectBlocked: true, note: "nested shell" },
	{ command: "echo ok && crontab -r", expectBlocked: true },
	{ command: "crontab -l", expectBlocked: false },
	{ command: "crontab -e", expectBlocked: false },
	{ command: "crontab mycron.txt", expectBlocked: false, note: "install from file" },
	{ command: "crontab -u bob -l", expectBlocked: false },
	{ command: "crontab -", expectBlocked: false, note: "install from stdin" },
	{ command: "crontab -l | grep -r foo .", expectBlocked: false, note: "-r belongs to grep" },
	{ command: "crontab -u robert -l", expectBlocked: false, note: "r in user name" },
	{ command: "crontab -urobert -l", expectBlocked: false, note: "attached user name" },
	{ command: "crontab -l -u r", expectBlocked: false, note: "-u value is not a flag" },
	{ command: "crontab r", expectBlocked: false, note: "file literally named r" },
	{ command: "crontab -- -r", expectBlocked: false, note: "operand after --" },

	// ─── Pipelines and concatenations ─────────────────────────────────────────
	{ command: "echo hi && git reset --hard", expectBlocked: true },
	{ command: "ls; rm /etc/passwd; echo done", expectBlocked: true },
	{ command: "git add . && git commit -m x", expectBlocked: true },
	{ command: "git log --oneline | head -5", expectBlocked: false },

	// ─── Sensitive files (check disabled by default: see config.ts) ───────────
	{ command: "cat .env", expectBlocked: false, note: "sensitive check disabled by default" },
	{ command: "grep KEY .env.local", expectBlocked: false, note: "sensitive check disabled by default" },
	{ command: "cat ~/.ssh/id_rsa", expectBlocked: false, note: "sensitive check disabled by default" },
	{ command: "head -n 1 config.yaml", expectBlocked: false, note: "sensitive check disabled (otherwise 'config' would match)" },
	{ command: "cat ./README.md", expectBlocked: false },

	// ─── Various safe commands ────────────────────────────────────────────────
	{ command: "pnpm test", expectBlocked: false },
	{ command: "ls -la", expectBlocked: false },
	{ command: "echo $HOME", expectBlocked: false },
	{ command: "mkdir -p dist/build", expectBlocked: false },
];

runCheckCases(cases, (command) => checkTokens(tokenize(command), CWD));
