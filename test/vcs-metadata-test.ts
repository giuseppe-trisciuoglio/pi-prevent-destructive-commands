import { mkdirSync, opendirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCommand } from "../src/checker";
import { checkCommandWorkdir, checkToolInputWorkdir } from "../src/rules/workdir-guard";
import { type CheckCase, check, finishTest, hasLinearScaling, makeProject, runCheckCases } from "./helpers";

/** Real project directory: a repository root with a nested repository in `packages/sub`. */
const CWD = makeProject();
mkdirSync(join(CWD, ".git"), { recursive: true });
mkdirSync(join(CWD, "packages", "sub", ".git"), { recursive: true });
mkdirSync(join(CWD, "packages", "plain"), { recursive: true });
mkdirSync(join(CWD, "dist"), { recursive: true });
writeFileSync(join(CWD, "dist", "old.log"), "");
mkdirSync(join(CWD, "build"), { recursive: true });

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
	"rm -rf >/dev/null .git",
	"rm -rf 2>/dev/null .git",
	"rm -rf 2>&1 .git",
	"rm -rf &>/dev/null .git",
	"rm -rf 1>/dev/null .git",
	"rm -rf 2>>/dev/null .git",
	"rm -rf 2>/dev/null /etc",
	"rm -rf 1>/dev/null /etc",
	"rmdir 2>/dev/null .git",
	"unlink 2>/dev/null .git/index",
	"shred 2>/dev/null .git/config",
	"rm -rf > logs/$(date +%F).log .git",
	"rm -rf >> logs/$(date +%F).log .git",
	"rm -rf 2> logs/$(date +%F).log .git",
	"rm -rf &> logs/$(date +%F).log .git",
	"rm -rf > a$(x)b .git",
	"rm -rf > $(x)b .git",
	"rm -rf > \"$D\"/$(x).log .git",
	"rm -rf > \"pre\"$(x)\"post\" .git",
	"rm -rf > `date +%F`.log .git",
	"rm -rf > a$(x)b > c$(y)d .git",
	"rm -rf \">\" .git",
	"rm -rf '>' .git",
	"rm -rf \\> .git",
	"rm -rf \"<\" .git",
	"rm -rf \\< .git",
	"rm -rf 2>/dev/null \">\" .git",
	"rm -rf > $(x)_$VAR.log .git",
	"rm -rf > $(x)/file .git",
	"rm -rf > $(x)$(y).log .git",
	"rm -rf > $(x)-$(y).log .git",
	"rm -rf > `date +%F`_$VAR.log .git",
	"rm -rf > `date +%F`.log .git",
];

/** Deletion-only rules: the repository root and `find -delete` are not seen as writes by the workdir guard. */
const blockedByCheckerOnly: string[] = [
	"rm -rf .",
	"rm -rf ./",
	"rm -rf packages/sub",
	"find .git -delete",
	"find packages/sub/.git -type f -delete",
	"find . -delete",
	"find . -type f -delete",
	"find . -mindepth 1 -delete",
	"find packages/sub -delete",
	"rm -rf packages/*",
	"rm -rf packages/s*",
	"rm -r packages/sub",
	"unlink packages/*",
	"shred packages/*",
	"find packages/* -delete",
	"find packages/s* -delete",
	"find packages/{sub,plain} -delete",
	"rm -rf packages/{sub,plain}",
	"rmdir packages/{sub,plain}",
	"unlink packages/{sub,plain}",
	"shred packages/{sub,plain}",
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
	"rm -rf dist 2>/dev/null",
	"rm -rf 2>/dev/null dist",
	"rm -rf >/dev/null dist",
	"rm -rf 2>>/dev/null dist",
	"rm -rf dist >/dev/null 2>&1; ls .git",
	"rm -rf > a$(x)b dist",
	"rm -rf > a$(x)b; echo hi",
	"rm -rf > $(x)_$VAR.log dist",
	"rm -rf > $(x)$(y).log dist",
	"rm -rf > $(x)-$(y).log dist",
	"rm -rf > `date +%F`_$VAR.log dist",
	"rm -rf > `date +%F`.log dist",
	"rm -rf dist > $(x)_$VAR.log",
	"rm -rf dist > `date +%F`.log",
	"find dist -exec rm -f dist/x \\;\ncat .git/HEAD",
	"find . \\( -name rm -o -name mv \\) -not -path './.git/*'",
	"rm -rf \">\" dist",
	"rm -rf \\> dist",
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
	"rm -rf packages/p*",
	"rm -rf packages/plain/*",
	"rm -rf /tmp/clone/.git",
	"cat .git/HEAD",
	"ls .git",
	"ls -la .git/hooks",
	"cat .git/config",
	"grep -r foo .git/logs",
	"find .git -name \"*.pack\"",
	"find . -name \"*.log\" -delete",
	"find . -iname \"*.LOG\" -delete",
	"find . -path ./dist -prune -delete",
	"find dist -delete",
	"find dist/* -delete",
	"rm -rf {dist,build}",
	"rm -rf dist/*",
	"rm -rf packages/{plain,dist}",
	"find packages/{plain,dist} -delete",
	"find dist -mindepth 1 -delete",
	"find node_modules -delete",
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

const LINKED = makeProject();
mkdirSync(join(LINKED, ".git"), { recursive: true });
const PROJECT = join(LINKED, "app");
const populate = (directory: string, count: number): void => {
	mkdirSync(directory, { recursive: true });
	for (let i = 0; i < count; i++) writeFileSync(join(directory, `f${i}.js`), "");
};
const populateDirectories = (directory: string, count: number): void => {
	for (let i = 0; i < count; i++) mkdirSync(join(directory, `d${i}`), { recursive: true });
};
mkdirSync(join(LINKED, "mylib", ".git"), { recursive: true });
mkdirSync(join(PROJECT, "node_modules", "plain"), { recursive: true });
mkdirSync(join(PROJECT, "links"), { recursive: true });
mkdirSync(join(PROJECT, "packages", "sub", ".git"), { recursive: true });
symlinkSync(join(LINKED, "mylib"), join(PROJECT, "node_modules", "mylib"));
symlinkSync(join(LINKED, "mylib"), join(PROJECT, "links", "mylib"));
symlinkSync(join(PROJECT, "packages"), join(PROJECT, "links", "packages"));
populate(join(PROJECT, "dist"), 4097);
populate(join(PROJECT, "mixed"), 4097);
mkdirSync(join(PROJECT, "mixed", "repo", ".git"), { recursive: true });
populateDirectories(join(PROJECT, "many"), 4097);
for (let i = 0; i < 3000; i++) mkdirSync(join(PROJECT, "wide", `d${i}`, "x"), { recursive: true });
populateDirectories(join(LINKED, "outside"), 2);
mkdirSync(join(LINKED, "outside", "d0", ".git"), { recursive: true });

const nodeModulesCases: Array<[string, boolean]> = [];
const twoLevelCases: Array<[string, boolean]> = [];
{
	const lastEntry = (dir: string): string => {
		let last = "";
		const handle = opendirSync(dir);
		for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) last = entry.name;
		handle.closeSync();
		return last;
	};
	const makeNodeModules = (folders: number): string => {
		const dir = makeProject();
		mkdirSync(join(dir, ".git"), { recursive: true });
		for (const name of ["dist", "build", "coverage", "packages/app"]) mkdirSync(join(dir, name), { recursive: true });
		for (let i = 0; i < folders; i++) mkdirSync(join(dir, "node_modules", `pkg-${i}`), { recursive: true });
		let last = "";
		const handle = opendirSync(join(dir, "node_modules"));
		for (let entry = handle.readSync(); entry !== null; entry = handle.readSync()) last = entry.name;
		handle.closeSync();
		mkdirSync(join(dir, "node_modules", last, ".git"), { recursive: true });
		return dir;
	};
	const commands = [
		"rm -rf node_modules/* {dist,build,coverage,.cache}",
		"rm -rf node_modules/* {dist,build,coverage,.cache,.next,.turbo,out,tmp}",
		"rm -rf node_modules/* dist/* packages/*",
		"rm -rf node_modules/* dist/*",
		"rm -rf dist/* node_modules/*",
		"rm -rf {node_modules,dist,build}/*",
		"find node_modules/* dist/* -delete",
		"rm -rf node_modules/*",
	];
	for (const folders of [1000, 2500, 3900]) {
		const dir = makeNodeModules(folders);
		for (const command of commands) nodeModulesCases.push([command, checkCommand(command, dir, 0, dir).dangerous]);
		rmSync(dir, { recursive: true, force: true });
	}
	const makeTwoLevel = (groups: number, size: number): string => {
		const dir = makeProject();
		mkdirSync(join(dir, ".git"), { recursive: true });
		for (const name of ["dist/a", "build/a", "packages/app"]) mkdirSync(join(dir, name), { recursive: true });
		for (let g = 0; g < groups; g++) for (let i = 0; i < size; i++) mkdirSync(join(dir, "big", `g${g}`, `p${i}`), { recursive: true });
		for (const group of ["g0", lastEntry(join(dir, "big"))]) {
			mkdirSync(join(dir, "big", group, lastEntry(join(dir, "big", group)), ".git"), { recursive: true });
		}
		return dir;
	};
	const twoLevelCommands = [
		"rm -rf big/*/* dist/*",
		"rm -rf big/*/* dist/* build/*",
		"rm -rf {big,dist,build}/*/*",
		"rm -rf big/*/*",
		"find big/*/* dist/* -delete",
	];
	for (const [groups, size] of [[1, 3000], [3, 1000]] as const) {
		const dir = makeTwoLevel(groups, size);
		for (const command of twoLevelCommands) twoLevelCases.push([command, checkCommand(command, dir, 0, dir).dangerous]);
		rmSync(dir, { recursive: true, force: true });
	}
	const extra = makeProject();
	mkdirSync(join(extra, ".git"), { recursive: true });
	mkdirSync(join(extra, "dist"), { recursive: true });
	mkdirSync(join(extra, "build"), { recursive: true });
	check("empty brace alternative is not the current directory", checkCommand("rm -rf {dist,build,}", extra, 0, extra).dangerous, false);
	check("{dist,build,} with ./ prefix is blocked as the current directory", checkCommand("rm -rf ./{dist,build,}", extra, 0, extra).dangerous, true);
	rmSync(extra, { recursive: true, force: true });
}
const linkedCases: Array<[string, boolean]> = [
	["rm -rf dist/*", false],
	["rm -rf dist/*.js", false],
	["cd dist && rm -rf *", false],
	["rm -rf mixed/*", true],
	["rm -rf many/*", false],
	["rm -rf mixed/* many/*", true],
	["rm -rf many/* mixed/*", true],
	["find mixed/* -delete", true],
	["find mixed/* many/* -delete", true],
	["find many/* mixed/* -delete", true],
	["rm -rf wide/*/* packages/*", true],
	["rm -rf packages/* wide/*/*", true],
	["rm -rf many/*/*", false],
	["rm -rf node_modules/*", false],
	["rm -f links/*", false],
	["unlink links/*", false],
	["rm -rf links/my*", false],
	["rm -rf links/*/", true],
	["rm -rf node_modules/*/", true],
	["rm -rf links/*/sub", true],
	["rm -rf links/*/*", true],
	["rm -rf packages/*", true],
	["rm -rf packages/S*", false],
	["rm -rf packages/[A-Z]*", false],
	["rm -rf P*/sub", false],
	["rm -rf .G*", true],
	["rm -rf ../out*/*", false],
];
for (const [command, expected] of linkedCases) {
	check(`linked fixture: ${command}`, checkCommand(command, PROJECT, 0, PROJECT).dangerous, expected);
}
for (const [index, [command, blocked]] of nodeModulesCases.entries()) {
	check(`node_modules last repository ${index}: ${command}`, blocked, true);
}
for (const [index, [command, blocked]] of twoLevelCases.entries()) {
	check(`two-level last repository ${index}: ${command}`, blocked, true);
}
check("{node_modules,dist,build}/* reaches node_modules", checkCommand("rm -rf {node_modules,dist,build}/*", PROJECT, 0, PROJECT).dangerous, false);
check("glob reaching the working directory from above", checkCommand(`rm -rf ${LINKED}/a*`, join(LINKED, "app"), 0, join(LINKED, "app")).dangerous, false);
check("glob matching the repository working directory", checkCommand(`rm -rf ${LINKED.slice(0, -1)}*`, LINKED, 0, LINKED).dangerous, true);
{
	let dangerous = false;
	const linear = hasLinearScaling((size) => {
		const command = Array.from({ length: size }, () => "rm -f a.txt 2>/dev/null").join("\n");
		dangerous ||= checkCommand(command, CWD, 0, CWD).dangerous;
		dangerous ||= checkCommandWorkdir(command, CWD).dangerous;
	}, 400, 1600);
	check("redirect operand scan scales linearly", linear && !dangerous, true);
}

rmSync(LINKED, { recursive: true, force: true });
rmSync(CWD, { recursive: true, force: true });
finishTest("vcs metadata");
