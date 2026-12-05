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
	{ command: "git stash drop", expectBlocked: true },
	{ command: "git stash drop stash@{0}", expectBlocked: true },
	{ command: "git stash clear", expectBlocked: true },
	{ command: "git -C repo stash drop", expectBlocked: true },
	{ command: "git restore .", expectBlocked: true },
	{ command: "git restore file.ts", expectBlocked: true },
	{ command: "git restore --worktree .", expectBlocked: true },
	{ command: "git restore -W .", expectBlocked: true },
	{ command: "git restore --staged --worktree .", expectBlocked: true },
	{ command: "git restore -SW .", expectBlocked: true },
	{ command: "git restore --source=HEAD~1 file.ts", expectBlocked: true },
	{ command: "git restore -s HEAD .", expectBlocked: true },
	{ command: "git --no-pager restore .", expectBlocked: true },
	{ command: "git checkout -- src/x.ts", expectBlocked: true },
	{ command: "git checkout HEAD -- src/x.ts", expectBlocked: true },
	{ command: "git checkout main -- .", expectBlocked: true },
	{ command: "git checkout .", expectBlocked: true },
	{ command: "git reflog delete HEAD@{1}", expectBlocked: true },
	{ command: "git prune", expectBlocked: true },
	{ command: "sudo git prune", expectBlocked: true },
	{ command: "bash -c \"git stash clear\"", expectBlocked: true },
	{ command: "git push --mirror", expectBlocked: true },
	{ command: "git push --prune origin", expectBlocked: true },
	{ command: "git push origin --mirror", expectBlocked: true },
	{ command: "git remote rm origin", expectBlocked: true },
	{ command: "git remote remove origin", expectBlocked: true },
	{ command: "git stash", expectBlocked: false },
	{ command: "git stash list", expectBlocked: false },
	{ command: "git stash show", expectBlocked: false },
	{ command: "git stash apply", expectBlocked: false },
	{ command: "git stash pop", expectBlocked: false },
	{ command: "git restore --staged .", expectBlocked: false },
	{ command: "git restore -S file.ts", expectBlocked: false },
	{ command: "git restore --source=HEAD --staged .", expectBlocked: false },
	{ command: "git checkout main", expectBlocked: false },
	{ command: "git checkout -b feature", expectBlocked: false },
	{ command: "git checkout feature --", expectBlocked: false },
	{ command: "git switch x", expectBlocked: false },
	{ command: "git reflog", expectBlocked: false },
	{ command: "git reflog show", expectBlocked: false },
	{ command: "git worktree prune", expectBlocked: false },
	{ command: "git remote prune origin", expectBlocked: false },
	{ command: "git fetch --prune", expectBlocked: false },
	{ command: "git remote -v", expectBlocked: false },
	{ command: "git remote add o url", expectBlocked: false },
	{ command: "git remote set-url o url", expectBlocked: false },
	{ command: "git remote show origin", expectBlocked: false },
	{ command: "git checkout main && npm test -- --watch", expectBlocked: false },
	{ command: "git stash list | grep drop", expectBlocked: false },
	{ command: "git remote -v && rm x", expectBlocked: false },
	{ command: "git restore --staged . && ls .", expectBlocked: false },
	{ command: "git restore -sSTAGING file.ts", expectBlocked: true },
	{ command: "git restore -sMASTER .", expectBlocked: true },
	{ command: "git restore -s HEAD .", expectBlocked: true },
	{ command: "git restore -SW .", expectBlocked: true },
	{ command: "git restore -WS .", expectBlocked: true },
	{ command: "git restore -s -S file.ts", expectBlocked: true },
	{ command: "git restore -SsWIP file.ts", expectBlocked: false },
	{ command: "git restore -S -sSTAGING file.ts", expectBlocked: false },
	{ command: "git restore -s HEAD --staged .", expectBlocked: false },
	{ command: "git restore --source HEAD --staged .", expectBlocked: false },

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
	{ command: "find . -name x -delete", expectBlocked: false, note: "-delete not handled (inside cwd)" },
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
