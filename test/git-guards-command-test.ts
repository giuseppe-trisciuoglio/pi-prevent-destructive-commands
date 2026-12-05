/**
 * Tests for the `/git-guards` slash command (argument parsing, status,
 * opt-out file writes, handler wiring). Does not depend on the pi runtime:
 *   npx tsx test/git-guards-command-test.ts
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerGitGuardsCommand } from "../src/git-guards-command";
import {
	applyGitGuards,
	gitGuardsStatus,
	parseGitGuardsArgs,
} from "../src/git-guards-command";
import { PROJECT_CONFIG_RELATIVE_PATH, loadProjectConfig } from "../src/project-config";
import {
	check,
	checkFileStatusOnInvalidConfig,
	checkUnknownArgument,
	finishTest,
	isBlocked,
	makeProject,
	setupCommandHarness,
} from "./helpers";

// ─── parseGitGuardsArgs ───────────────────────────────────────────────────────

check("no args → status", parseGitGuardsArgs(""), "status");
check("'  ' → status", parseGitGuardsArgs("   "), "status");
check("'status' → status", parseGitGuardsArgs("status"), "status");
check("'STATUS' → status (case-insensitive)", parseGitGuardsArgs("STATUS"), "status");
check("'off' → off", parseGitGuardsArgs("off"), "off");
check("'disable' → off (alias)", parseGitGuardsArgs("disable"), "off");
check("'on' → on", parseGitGuardsArgs("on"), "on");
check("'enable' → on (alias)", parseGitGuardsArgs("enable"), "on");
check("'foo' → usage", parseGitGuardsArgs("foo"), "usage");

// ─── gitGuardsStatus ─────────────────────────────────────────────────────────

const noFile = makeProject();
{
	const status = gitGuardsStatus(noFile);
	check("missing file → guards enabled", status.guardsEnabled, true);
	check("missing file → fileExists false", status.fileExists, false);
	check("missing file → fileValid true (not invalid)", status.fileValid, true);
	check("missing file → not disabled globally", status.disabledGlobally, false);
}

const disabledFile = makeProject('{"disableGitGuards": true}');
{
	const status = gitGuardsStatus(disabledFile);
	check("disableGitGuards: true → guards disabled", status.guardsEnabled, false);
	check("disableGitGuards: true → file exists", status.fileExists, true);
	check("disableGitGuards: true → file valid", status.fileValid, true);
	check("disableGitGuards: true → not a global disable", status.disabledGlobally, false);
}
rmSync(disabledFile, { recursive: true, force: true });

checkFileStatusOnInvalidConfig("git-guards", gitGuardsStatus, (status) => {
	check("invalid JSON → guards stay enabled", status.guardsEnabled, true);
});

// ─── applyGitGuards ──────────────────────────────────────────────────────────

const empty = makeProject();
{
	const replacedInvalid = applyGitGuards(empty, true);
	check("off on missing file → no 'replaced invalid' flag", replacedInvalid, false);
	check("off creates the file", existsSync(join(empty, ...PROJECT_CONFIG_RELATIVE_PATH.split("/"))), true);
	const raw: unknown = JSON.parse(readFileSync(join(empty, ...PROJECT_CONFIG_RELATIVE_PATH.split("/")), "utf8"));
	check("off writes disableGitGuards: true", (raw as Record<string, unknown>).disableGitGuards, true);
	check("off effect visible via loadProjectConfig", loadProjectConfig(empty).disableGitGuards, true);

	// End-to-end guard behavior with the new state.
	check("guards off → git commit allowed", isBlocked("git commit -m x", empty, false), false);

	// Interactive-commit hang prevention: blocked even with guards off.
	check("guards off → bare git commit still blocked", isBlocked("git commit", empty, false), true);
	check("guards off → git commit -a still blocked", isBlocked("git commit -a", empty, false), true);
	check("guards off → git commit --amend still blocked", isBlocked("git commit --amend", empty, false), true);
	check("guards off → git commit --no-verify still blocked", isBlocked("git commit --no-verify", empty, false), true);
	check("guards off → git commit -am x allowed", isBlocked("git commit -am x", empty, false), false);
	check("guards off → git commit -F msg.txt allowed", isBlocked("git commit -F msg.txt", empty, false), false);
	check("guards off → git commit --amend --no-edit allowed", isBlocked("git commit --amend --no-edit", empty, false), false);
	check("guards off → git commit --message=x allowed", isBlocked("git commit --message=x", empty, false), false);
	check("guards on → bare git commit blocked", isBlocked("git commit", empty, true), true);
	check("guards on → git commit --amend blocked", isBlocked("git commit --amend", empty, true), true);

	check("guards off → git push allowed", isBlocked("git push", empty, false), false);
	check("guards off → git push --force still blocked", isBlocked("git push --force", empty, false), true);

	// Local data-loss and remote-ref deletion blocks are unconditional (issue #72).
	check("guards off → git stash drop blocked", isBlocked("git stash drop", empty, false), true);
	check("guards off → git stash drop stash@{0} blocked", isBlocked("git stash drop stash@{0}", empty, false), true);
	check("guards off → git stash clear blocked", isBlocked("git stash clear", empty, false), true);
	check("guards off → git -C repo stash drop blocked", isBlocked("git -C repo stash drop", empty, false), true);
	check("guards off → git restore . blocked", isBlocked("git restore .", empty, false), true);
	check("guards off → git restore file.ts blocked", isBlocked("git restore file.ts", empty, false), true);
	check("guards off → git restore --worktree . blocked", isBlocked("git restore --worktree .", empty, false), true);
	check("guards off → git restore -W . blocked", isBlocked("git restore -W .", empty, false), true);
	check("guards off → git restore --staged --worktree . blocked", isBlocked("git restore --staged --worktree .", empty, false), true);
	check("guards off → git restore -SW . blocked", isBlocked("git restore -SW .", empty, false), true);
	check("guards off → git restore --source=HEAD~1 file.ts blocked", isBlocked("git restore --source=HEAD~1 file.ts", empty, false), true);
	check("guards off → git restore -s HEAD . blocked", isBlocked("git restore -s HEAD .", empty, false), true);
	check("guards off → git --no-pager restore . blocked", isBlocked("git --no-pager restore .", empty, false), true);
	check("guards off → git checkout -- src/x.ts blocked", isBlocked("git checkout -- src/x.ts", empty, false), true);
	check("guards off → git checkout HEAD -- src/x.ts blocked", isBlocked("git checkout HEAD -- src/x.ts", empty, false), true);
	check("guards off → git checkout main -- . blocked", isBlocked("git checkout main -- .", empty, false), true);
	check("guards off → git checkout . blocked", isBlocked("git checkout .", empty, false), true);
	check("guards off → git reflog delete HEAD@{1} blocked", isBlocked("git reflog delete HEAD@{1}", empty, false), true);
	check("guards off → git prune blocked", isBlocked("git prune", empty, false), true);
	check("guards off → sudo git prune blocked", isBlocked("sudo git prune", empty, false), true);
	check("guards off → bash -c \"git stash clear\" blocked", isBlocked("bash -c \"git stash clear\"", empty, false), true);
	check("guards off → git push --mirror blocked", isBlocked("git push --mirror", empty, false), true);
	check("guards off → git push --prune origin blocked", isBlocked("git push --prune origin", empty, false), true);
	check("guards off → git push origin --mirror blocked", isBlocked("git push origin --mirror", empty, false), true);
	check("guards off → git remote rm origin blocked", isBlocked("git remote rm origin", empty, false), true);
	check("guards off → git remote remove origin blocked", isBlocked("git remote remove origin", empty, false), true);
	check("guards off → git stash allowed", isBlocked("git stash", empty, false), false);
	check("guards off → git stash push -m x allowed", isBlocked("git stash push -m x", empty, false), false);
	check("guards off → git stash list allowed", isBlocked("git stash list", empty, false), false);
	check("guards off → git stash show allowed", isBlocked("git stash show", empty, false), false);
	check("guards off → git stash apply allowed", isBlocked("git stash apply", empty, false), false);
	check("guards off → git stash pop allowed", isBlocked("git stash pop", empty, false), false);
	check("guards off → git restore --staged . allowed", isBlocked("git restore --staged .", empty, false), false);
	check("guards off → git restore -S file.ts allowed", isBlocked("git restore -S file.ts", empty, false), false);
	check("guards off → git restore --source=HEAD --staged . allowed", isBlocked("git restore --source=HEAD --staged .", empty, false), false);
	check("guards off → git checkout main allowed", isBlocked("git checkout main", empty, false), false);
	check("guards off → git checkout -b feature allowed", isBlocked("git checkout -b feature", empty, false), false);
	check("guards off → git checkout feature -- allowed", isBlocked("git checkout feature --", empty, false), false);
	check("guards off → git switch x allowed", isBlocked("git switch x", empty, false), false);
	check("guards off → git reflog allowed", isBlocked("git reflog", empty, false), false);
	check("guards off → git reflog show allowed", isBlocked("git reflog show", empty, false), false);
	check("guards off → git worktree prune allowed", isBlocked("git worktree prune", empty, false), false);
	check("guards off → git remote prune origin allowed", isBlocked("git remote prune origin", empty, false), false);
	check("guards off → git fetch --prune allowed", isBlocked("git fetch --prune", empty, false), false);
	check("guards off → git remote -v allowed", isBlocked("git remote -v", empty, false), false);
	check("guards off → git remote add o url allowed", isBlocked("git remote add o url", empty, false), false);
	check("guards off → git remote set-url o url allowed", isBlocked("git remote set-url o url", empty, false), false);
	check("guards off → git remote show origin allowed", isBlocked("git remote show origin", empty, false), false);
	check("guards off → git checkout main && npm test -- --watch allowed", isBlocked("git checkout main && npm test -- --watch", empty, false), false);
	check("guards off → git stash list | grep drop allowed", isBlocked("git stash list | grep drop", empty, false), false);
	check("guards off → git remote -v && rm x allowed", isBlocked("git remote -v && rm x", empty, false), false);
	check("guards off → git restore --staged . && ls . allowed", isBlocked("git restore --staged . && ls .", empty, false), false);
	check("guards off → git restore -sSTAGING file.ts blocked", isBlocked("git restore -sSTAGING file.ts", empty, false), true);
	check("guards off → git restore -sMASTER . blocked", isBlocked("git restore -sMASTER .", empty, false), true);
	check("guards off → git restore -s HEAD . blocked", isBlocked("git restore -s HEAD .", empty, false), true);
	check("guards off → git restore -SW . blocked", isBlocked("git restore -SW .", empty, false), true);
	check("guards off → git restore -WS . blocked", isBlocked("git restore -WS .", empty, false), true);
	check("guards off → git restore -s -S file.ts blocked", isBlocked("git restore -s -S file.ts", empty, false), true);
	check("guards off → git restore -SsWIP file.ts allowed", isBlocked("git restore -SsWIP file.ts", empty, false), false);
	check("guards off → git restore -S -sSTAGING file.ts allowed", isBlocked("git restore -S -sSTAGING file.ts", empty, false), false);
	check("guards off → git restore -s HEAD --staged . allowed", isBlocked("git restore -s HEAD --staged .", empty, false), false);
	check("guards off → git restore --source HEAD --staged . allowed", isBlocked("git restore --source HEAD --staged .", empty, false), false);
	check("guards off → git reset --hard still blocked", isBlocked("git reset --hard", empty, false), true);

	// Add an unrelated key, then toggle on: the key must survive.
	writeFileSync(
		join(empty, ...PROJECT_CONFIG_RELATIVE_PATH.split("/")),
		'{"disableGitGuards": true, "futureOption": 42}',
	);
	applyGitGuards(empty, false);
	const merged: unknown = JSON.parse(readFileSync(join(empty, ...PROJECT_CONFIG_RELATIVE_PATH.split("/")), "utf8"));
	check("on writes disableGitGuards: false", (merged as Record<string, unknown>).disableGitGuards, false);
	check("on preserves unrelated keys", (merged as Record<string, unknown>).futureOption, 42);
	check("on effect visible via loadProjectConfig", loadProjectConfig(empty).disableGitGuards, false);
	check("guards on → git commit blocked again", isBlocked("git commit -m x", empty, true), true);
}
rmSync(empty, { recursive: true, force: true });

const broken = makeProject("{ not json");
{
	const replacedInvalid = applyGitGuards(broken, true);
	check("off on invalid file → reports replacement", replacedInvalid, true);
	const status = gitGuardsStatus(broken);
	check("invalid file normalized after off", status.fileValid, true);
	check("normalized file → guards disabled", status.guardsEnabled, false);
}
rmSync(broken, { recursive: true, force: true });

const commandProject = makeProject();
{
	const { handler, ctx, notifications } = setupCommandHarness(
		commandProject,
		"git-guards",
		(pi) => registerGitGuardsCommand(pi as unknown as Parameters<typeof registerGitGuardsCommand>[0]),
	);

	handler("", ctx);
	check("status notifies once", notifications.length, 1);
	check("status mentions ACTIVE", notifications[0].message.includes("ACTIVE"), true);
	check("status mentions missing file", notifications[0].message.includes("missing"), true);

	handler("off", ctx);
	check("off notifies once", notifications.length, 2);
	check("off notification is a warning", notifications[1].type, "warning");
	check("off effect via loadProjectConfig", loadProjectConfig(commandProject).disableGitGuards, true);

	handler("", ctx);
	check("status after off mentions DISABLED", notifications[2].message.includes("DISABLED"), true);

	handler("on", ctx);
	check("on notifies once", notifications.length, 4);
	check("on effect via loadProjectConfig", loadProjectConfig(commandProject).disableGitGuards, false);

	checkUnknownArgument(handler, ctx, notifications);
}
rmSync(commandProject, { recursive: true, force: true });

rmSync(noFile, { recursive: true, force: true });

// ─── git worktree remove --force (side-effect deletion, issue #45) ───────────

{
	const repo = realpathSync(mkdtempSync(join(tmpdir(), "pdc-worktree-")));
	const git = (...args: string[]) =>
		execFileSync("git", ["-C", repo, ...args], { stdio: ["ignore", "pipe", "ignore"] });
	git("init", "-q", "-b", "main");
	git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
	git("worktree", "add", "-q", "wt-clean", "-b", "wt-clean");
	git("worktree", "add", "-q", "wt-dirty", "-b", "wt-dirty");
	git("worktree", "add", "-q", "wt-locked", "-b", "wt-locked");
	git("worktree", "lock", "wt-locked");
	writeFileSync(join(repo, "wt-dirty", "new.txt"), "untracked");

	for (const guards of [true, false]) {
		const mode = guards ? "guards on" : "guards off";
		check(`${mode} → worktree remove --force clean allowed`, isBlocked("git worktree remove --force wt-clean", repo, guards), false);
		check(`${mode} → worktree remove -f clean allowed`, isBlocked("git worktree remove -f wt-clean", repo, guards), false);
		check(`${mode} → worktree remove (no force) dirty allowed`, isBlocked("git worktree remove wt-dirty", repo, guards), false);
		check(`${mode} → worktree remove --force dirty blocked`, isBlocked("git worktree remove --force wt-dirty", repo, guards), true);
		check(`${mode} → worktree remove -f dirty blocked`, isBlocked("git worktree remove -f wt-dirty", repo, guards), true);
		check(`${mode} → worktree remove -f -f locked blocked`, isBlocked("git worktree remove -f -f wt-locked", repo, guards), true);
		check(`${mode} → worktree remove -ff locked blocked`, isBlocked("git worktree remove -ff wt-locked", repo, guards), true);
		check(`${mode} → worktree remove path --force dirty blocked`, isBlocked("git worktree remove wt-dirty --force", repo, guards), true);
		check(`${mode} → git -C repo worktree remove -f dirty blocked`, isBlocked(`git -C ${repo} worktree remove -f wt-dirty`, tmpdir(), guards), true);
		check(`${mode} → cd repo && worktree remove -f clean allowed`, isBlocked(`cd ${repo} && git worktree remove -f wt-clean`, tmpdir(), guards), false);
		check(`${mode} → worktree remove -f missing path blocked`, isBlocked("git worktree remove -f nope", repo, guards), true);
		check(`${mode} → worktree remove -f $VAR blocked`, isBlocked("git worktree remove -f $WT", repo, guards), true);
		check(`${mode} → worktree remove --forc dirty blocked`, isBlocked("git worktree remove --forc wt-dirty", repo, guards), true);
		check(`${mode} → worktree remove --f dirty blocked`, isBlocked("git worktree remove --f wt-dirty", repo, guards), true);
		check(`${mode} → worktree remove --f clean allowed`, isBlocked("git worktree remove --f wt-clean", repo, guards), false);
		check(`${mode} → worktree remove --fo dirty blocked`, isBlocked("git worktree remove --fo wt-dirty", repo, guards), true);
		check(`${mode} → worktree remove --for locked blocked`, isBlocked("git worktree remove --for wt-locked", repo, guards), true);
		check(`${mode} → worktree remove --fo clean allowed`, isBlocked("git worktree remove --fo wt-clean", repo, guards), false);
		check(`${mode} → worktree prune allowed`, isBlocked("git worktree prune", repo, guards), false);
	}

	rmSync(repo, { recursive: true, force: true });
}

finishTest("git-guards command");
