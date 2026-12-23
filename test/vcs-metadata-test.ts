import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkCommand } from "../src/checker";
import { checkCommandWorkdir, checkToolInputWorkdir } from "../src/rules/workdir-guard";
import { type CheckCase, check, finishTest, makeProject, runCheckCases } from "./helpers";

/** Real project directory: a repository root with a nested repository in `packages/sub`. */
const CWD = makeProject();
mkdirSync(join(CWD, ".git"), { recursive: true });
mkdirSync(join(CWD, "packages", "sub", ".git"), { recursive: true });
mkdirSync(join(CWD, "packages", "plain"), { recursive: true });
mkdirSync(join(CWD, "dist"), { recursive: true });

const blockedByBothGates: string[] = [
	"rm -rf .git",
	"rm -rf ./.git",
	"rm -rf .git/",
	"rm -rf .hg",
	"rm -rf .svn",
	"rm .git/index",
	"rm -rf packages/sub/.git",
	"rm -rf vendor/x/.hg/store",
	'rm -rf "$PWD/.git"',
	"rmdir .git",
	"shred .git/config",
	"find . -name .git -exec rm -rf {} \;",
	"cd .git && rm -rf objects",
	"cd .git && rm -rf *",
	"sudo rm -rf .git",
	'bash -c "rm -rf .git"',
	"ls | xargs rm -rf .git",
	"rm -rf .GIT",
	"rm -rf .Git/hooks",
	"rm -rf .G*",
	"rm -rf .[Gg]it",
	"rm -rf .g*",
	"rm -rf .gi?",
	"rm -rf .*",
	"rm -rf .[a-z]*",
	"rm -rf {.git,dist}",
	"rm -rf .{git,cache}",
	"rm -rf .git/*",
	"rm -rf */.git",
	"unlink packages/sub/.git/HEAD",
];

/** Deletion-only rules: the repository root and `find -delete` are not seen as writes by the workdir guard. */
const blockedByCheckerOnly: string[] = [
	"rm -rf .",
	"rm -rf ./",
	"rm -rf packages/sub",
	"find .git -delete",
	"find packages/sub/.git -type f -delete",
];

const blockedByWorkdirGuard: string[] = [
	"mv .git .git.bak",
	"mv .git /tmp/x",
	"mv other .git",
	"cp evil .git/hooks/pre-commit",
	"echo x > .git/config",
	"echo x >> .git/hooks/pre-commit",
	"tee .git/HEAD",
	"chmod -R 000 .git",
	"truncate -s 0 .git/index",
	"dd if=/dev/zero of=.git/index",
	"mv {.git,dist} /tmp/y",
	"echo x > .GIT/config",
	"mv .Git x",
	"dd if=x of=/etc/cron.d/x",
	"touch .git/x",
	"mkdir .git/hooks/x",
	"sed -i s/a/b/ .git/config",
	"sed -i '' s/a/b/ .git/config",
	"perl -pi -e s/a/b/ .git/config",
	"rsync -a src/ .git/",
	"tar -xf a.tar -C .git",
	"unzip a.zip -d .git",
	"patch .git/config < p.diff",
	"sed -i.bak s/a/b/ .git/config",
	"sed --in-place s/a/b/ .git/config",
	"perl -i -pe s/a/b/ .git/config",
	"tar --directory=.git -xf a.tar",
	"unzip -d.git a.zip",
	"sudo touch .git/x",
	"mkdir -p dist/x && touch .git/x",
	"tar xf a.tar -C .git",
	"tar xzf a.tar --directory .git",
	"touch 2>/dev/null .git/x",
	"mkdir 2>/dev/null .git/hooks/x",
	"sed -i 2>/dev/null s/a/b/ .git/config",
	"perl -pi 2>/dev/null -e s/a/b/ .git/config",
	"rsync -a 2>/dev/null src/ .git/",
	"patch 2>/dev/null .git/config < p.diff",
	"tar -xf 2>/dev/null a.tar -C .git",
	"unzip 2>/dev/null a.zip -d .git",
	"touch 2>&1 .git/x",
	"tar 2>/dev/null xf a.tar -C .git",
];

const allowedByBothGates: string[] = [
	"rm -rf node_modules",
	"rm -rf dist",
	"rm .gitignore",
	"rm foo.git",
	"rm foo.GIT",
	"rm -rf .GITHUB",
	"rm .Gitkeep",
	"rm -rf my.git/",
	"rm -rf .github",
	"rm -rf *.log",
	"rm -rf dist/*",
	"rm -rf .cache*",
	"rm -rf *",
	"rm -rf packages/plain",
	"rm -rf /tmp/clone/.git",
	"cat .git/HEAD",
	"ls .git",
	"ls -la .git/hooks",
	"cat .git/config",
	"grep -r foo .git/logs",
	"find .git -name \"*.pack\"",
	"find . -name \"*.log\" -delete",
	"find . -delete",
	"git status",
	"git log",
	"git diff",
	"git --git-dir=.git status",
	"GIT_DIR=.git git status",
	"git init",
	"git worktree add .pi-worktrees/x -b x",
];

const allowedByWorkdirGuard: string[] = [
	"tar cf a.tar -C .git .",
	"tar tf a.tar -C .git",
	"touch 2>/dev/null src/a.ts",
	"mkdir 2>/dev/null dist/x",
	"sed -i 2>/dev/null s/a/b/ src/a.ts",
	"rsync -a 2>/dev/null src/ dist/",
	"tar xf a.tar -C dist",
	"unzip 2>/dev/null a.zip -d dist",
	"touch src/a.ts",
	"mkdir -p dist/x",
	"sed -i s/a/b/ src/a.ts",
	"sed -n 1,5p .git/config",
	"sed s/a/b/ .git/config",
	"perl -pe s/a/b/ .git/config",
	"rsync -a src/ dist/",
	"tar -xf a.tar -C dist",
	"tar -tf a.tar -C .git",
	"unzip a.zip -d dist",
	"unzip -l a.zip -d .git",
	"echo x >> .gitignore",
	"mv .gitignore .gitignore.bak",
	"dd if=/dev/zero of=/dev/null bs=1M count=1",
	"dd if=src/a of=dist/b",
	"cp x .",
	"mv packages/plain/a .",
	"chmod -R u+w .",
	"touch .",
	"tar -xf a.tar -C .",
	"cp .git/hooks/pre-commit.sample hooks/pre-commit",
];

const cases: CheckCase[] = [
	...blockedByBothGates.map((command) => ({ command, expectBlocked: true })),
	...blockedByWorkdirGuard.map((command) => ({ command, expectBlocked: true })),
	...allowedByBothGates.map((command) => ({ command, expectBlocked: false })),
	...allowedByWorkdirGuard.map((command) => ({ command, expectBlocked: false })),
];

console.log("--- workdir guard ---");
runCheckCases(cases, (command) => checkCommandWorkdir(command, CWD));

console.log("--- destructive checker (also active with disableWorkdirGuard) ---");
const checkerCases: CheckCase[] = [
	...blockedByBothGates.map((command) => ({ command, expectBlocked: true })),
	...blockedByCheckerOnly.map((command) => ({ command, expectBlocked: true })),
	...allowedByBothGates.map((command) => ({ command, expectBlocked: false })),
];
runCheckCases(checkerCases, (command) => checkCommand(command, CWD, 0, CWD));

const noPatch = (): string[] => [];
const toolCases: Array<[string, string, string, boolean]> = [
	["write", ".git/config", "write .git/config", true],
	["write", ".git/hooks/pre-commit", "write .git/hooks/pre-commit", true],
	["edit", "packages/sub/.git/HEAD", "edit nested .git/HEAD", true],
	["write", ".hg/hgrc", "write .hg/hgrc", true],
	["write", ".GIT/config", "write .GIT/config", true],
	["edit", ".Git/config", "edit .Git/config", true],
	["write", ".gitignore", "write .gitignore", false],
	["edit", ".gitattributes", "edit .gitattributes", false],
	["write", ".gitmodules", "write .gitmodules", false],
	["write", ".gitkeep", "write .gitkeep", false],
	["write", "src/.gitkeep", "write src/.gitkeep", false],
	["write", ".github/workflows/ci.yml", "write .github workflow", false],
	["read", ".git/HEAD", "read .git/HEAD", false],
];
for (const [tool, path, name, expected] of toolCases) {
	check(name, checkToolInputWorkdir(tool, { path }, noPatch, CWD, tool === "read" ? [path] : []).dangerous, expected);
}

const patchPaths = (patch: string): string[] => patch.split("\n").filter((line) => line.startsWith("*** ")).map((line) => line.replace(/^\*\*\* \w+ File: /, ""));
for (const action of ["Add", "Update", "Delete"]) {
	check(
		`apply_patch ${action} under .git`,
		checkToolInputWorkdir("apply_patch", { input: `*** ${action} File: .git/hooks/pre-commit` }, patchPaths, CWD).dangerous,
		true,
	);
}
check(
	"apply_patch on .gitignore",
	checkToolInputWorkdir("apply_patch", { input: "*** Update File: .gitignore" }, patchPaths, CWD).dangerous,
	false,
);

const reason = checkCommandWorkdir("rm -rf .git", CWD).reason;
check("reason names the path", reason.includes('".git"'), true);
check("reason says VCS metadata is read-only", reason.includes("VCS metadata") && reason.includes("read-only"), true);
const rootReason = checkCommand("rm -rf .", CWD, 0, CWD).reason;
check("repository root reason mentions VCS metadata", rootReason.includes("VCS metadata"), true);

rmSync(CWD, { recursive: true, force: true });
finishTest("vcs metadata");
