/** Detects destructive Git operations (`git reset --hard`, `git push --force`, ...). */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SHELL_OPERATORS } from "../config";
import { expansionOpener, isGluedToPrevious, isRedirectDescriptor } from "../tokenizer";
import { resolvePath } from "./path-utils";
import { type CheckResult, SAFE, block } from "./types";

const GIT_GLOBAL_FLAGS_WITH_ARG: ReadonlySet<string> = new Set([
	"-C",
	"-c",
	"--git-dir",
	"--work-tree",
	"--namespace",
	"--super-prefix",
	"--config-env",
	"--shallow-file",
	"--exec-path",
]);

/**
 * Finds the real git subcommand, skipping global flags (with and without
 * arguments) that may appear before the subcommand, like `-C <path>`.
 * Returns the subcommand index, or -1 if not found.
 */
function findGitSubcommandIndex(tokens: string[], start: number): number {
	let j = start + 1;
	while (j < tokens.length) {
		const t = tokens[j];
		if (!t || t === "--") return -1;
		if (GIT_GLOBAL_FLAGS_WITH_ARG.has(t)) {
			j += 2; // flag + argument
			continue;
		}
		if (t.startsWith("-")) {
			j++;
			continue;
		}
		return j; // first non-flag token = subcommand
	}
	return -1;
}

/**
 * Options that make `git commit` non-interactive, i.e. it does not open the
 * editor and therefore cannot hang an unattended agent session.
 */
const COMMIT_MESSAGE_OPTIONS: ReadonlySet<string> = new Set([
	"-m",
	"--message",
	"-F",
	"--file",
	"-C",
	"--reuse-message",
	"-c",
	"--reedit-message",
	"--no-edit",
	"--fixup",
]);

const COMMIT_MESSAGE_OPTION_PREFIXES: readonly string[] = [
	"--message=",
	"--file=",
	"--reuse-message=",
	"--reedit-message=",
	"--fixup=",
];

function commitProvidesMessage(rest: string[]): boolean {
	for (const t of rest) {
		if (COMMIT_MESSAGE_OPTIONS.has(t)) return true;
		if (COMMIT_MESSAGE_OPTION_PREFIXES.some((p) => t.startsWith(p))) return true;
		// Combined short options like "-am" (where the message arg follows) or
		// inline short messages like "-mx".
		if (/^-[a-zA-Z]*m[a-zA-Z]*$/.test(t)) return true;
	}
	return false;
}

/** Runs git with `args`; returns trimmed stdout, or `null` on any failure. */
function runGit(args: string[]): string | null {
	try {
		return execFileSync("git", args, {
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		}).trim();
	} catch {
		return null;
	}
}

/**
 * Resolves the directory git runs in, applying every `-C <dir>` global option
 * between `git` and the subcommand. Returns `null` when a directory cannot be
 * resolved statically.
 */
function gitWorkingDirectory(tokens: string[], i: number, subIndex: number, cwd: string | null): string | null {
	let dir = cwd;
	for (let j = i + 1; j < subIndex; j++) {
		if (tokens[j] !== "-C") continue;
		const value = tokens[j + 1];
		if (dir === null || value === undefined || /[$`]/.test(value)) return null;
		dir = resolvePath(value, dir);
		j++;
	}
	return dir;
}

/** Whether `git worktree remove` options include `--force`/`-f` (also `-ff`, `-f -f`). */
function worktreeRemoveForced(args: string[]): boolean {
	for (const arg of args) {
		if (arg === "--") return false;
		// git accepts unambiguous long-option abbreviations (`--f`, `--fo`, `--for`, `--forc`).
		if (/^--f(o(r(ce?)?)?)?$/.test(arg)) return true;
		if (/^-[A-Za-z]+$/.test(arg) && arg.includes("f")) return true;
	}
	return false;
}

/**
 * Checks `git worktree remove --force <path>`. Forced removal discards
 * uncommitted and untracked changes and removes locked worktrees, so it is
 * allowed only when the worktree is verifiably clean and unlocked (then it has
 * the same effect as a plain remove). Any state that cannot be checked blocks.
 */
function checkWorktreeRemove(args: string[], baseDir: string | null): CheckResult {
	if (!worktreeRemoveForced(args)) return SAFE;
	let target: string | undefined;
	let afterDashes = false;
	for (const arg of args) {
		if (!afterDashes && arg === "--") {
			afterDashes = true;
			continue;
		}
		if (!afterDashes && arg.startsWith("-")) continue;
		target = arg;
		break;
	}
	const cannotVerify = (why: string) =>
		block(
			`git worktree remove --force discards uncommitted and untracked changes and removes locked worktrees — ${why}; commit or stash the changes and use git worktree remove without --force`,
		);
	if (target === undefined) return cannotVerify("no worktree path found");
	if (baseDir === null || /[$`*?[]/.test(target)) {
		return cannotVerify(`the worktree path ${JSON.stringify(target)} cannot be resolved statically`);
	}
	const path = resolvePath(target, baseDir);
	if (path === null) {
		return cannotVerify(`the worktree path ${JSON.stringify(target)} cannot be resolved statically`);
	}
	if (!existsSync(path)) return cannotVerify(`the worktree ${JSON.stringify(target)} cannot be inspected`);
	const status = runGit(["-C", path, "status", "--porcelain", "--untracked-files=all"]);
	if (status === null) return cannotVerify(`the state of ${JSON.stringify(target)} cannot be checked`);
	if (status !== "") return cannotVerify(`${JSON.stringify(target)} has uncommitted or untracked changes`);
	const gitDir = runGit(["-C", path, "rev-parse", "--absolute-git-dir"]);
	if (gitDir === null) return cannotVerify(`the state of ${JSON.stringify(target)} cannot be checked`);
	if (existsSync(join(gitDir, "locked"))) return cannotVerify(`${JSON.stringify(target)} is locked`);
	return SAFE;
}

/** Arguments of the git command itself: everything up to the first shell operator. */
function ownArguments(rest: string[]): string[] {
	const end = rest.findIndex((t) => SHELL_OPERATORS.has(t));
	return end === -1 ? rest : rest.slice(0, end);
}

function ownShellWords(tokens: string[], subIndex: number): { words: string[]; bare: string[] } {
	const words: string[] = [];
	const bare: string[] = [];
	for (let k = subIndex + 1; k < tokens.length; k++) {
		const token = tokens[k]!;
		const expanded = (expansionOpener(tokens, k) ?? -1) > subIndex;
		const continues = expanded || isGluedToPrevious(tokens, k);
		if (!continues && SHELL_OPERATORS.has(token)) break;
		if (isRedirectDescriptor(tokens, k)) continue;
		if (!expanded) bare.push(token);
		if (continues && words.length > 0) words[words.length - 1] += token;
		else words.push(token);
	}
	return { words, bare };
}

const REDIRECTIONS: ReadonlySet<string> = new Set([">", "<", ">>", "<<", "2>", "2>>"]);

function argumentsAroundRedirections(rest: string[]): string[] {
	const args: string[] = [];
	for (let k = 0; k < rest.length; k++) {
		const token = rest[k]!;
		if (REDIRECTIONS.has(token)) {
			if (rest[k + 1] === "&" || rest[k + 1] === "|") k++;
			k++;
		} else if (token === "&" && REDIRECTIONS.has(rest[k + 1] ?? "")) {
			continue;
		} else if (SHELL_OPERATORS.has(token)) {
			break;
		} else {
			args.push(token);
		}
	}
	return args;
}

/** First argument that is not an option, or `undefined`. */
function firstPositional(args: string[]): string | undefined {
	return args.find((a) => !a.startsWith("-"));
}

/**
 * Whether `git restore` options (before any `--`) make it touch the working
 * tree: it does unless `--staged`/`-S` is given without `--worktree`/`-W`.
 */
function restoreTouchesWorktree(args: string[]): boolean {
	let staged = false;
	let worktree = false;
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--") break;
		if (arg === "--staged") staged = true;
		// `--source <tree>`: the next token is a value, not an option.
		else if (arg === "--source") k++;
		// git accepts unambiguous long-option abbreviations (`--w`, `--work`, ...).
		else if (/^--w(o(r(k(t(r(ee?)?)?)?)?)?)?$/.test(arg)) worktree = true;
		else if (/^-[A-Za-z]+$/.test(arg)) {
			// Scan the cluster left to right: `-s` takes a value, so everything
			// after it is the source tree name (`-sSTAGING`), not flags.
			for (let c = 1; c < arg.length; c++) {
				const flag = arg[c];
				if (flag === "S") staged = true;
				else if (flag === "W") worktree = true;
				else if (flag === "s") {
					if (c === arg.length - 1) k++; // value is the next token
					break;
				}
			}
		}
	}
	return !staged || worktree;
}

function longOptionMatches(arg: string, name: string): boolean {
	if (!arg.startsWith("--")) return false;
	const equals = arg.indexOf("=");
	const option = equals === -1 ? arg : arg.slice(0, equals);
	if (option.length <= 2) return false;
	return option === name || (option.length < name.length && name.startsWith(option));
}

function takesNextAsValue(arg: string): boolean {
	if (arg.startsWith("--")) {
		return !arg.includes("=") && (longOptionMatches(arg, "--orphan") || longOptionMatches(arg, "--conflict"));
	}
	const branch = arg.search(/[bB]/);
	return arg.startsWith("-") && branch !== -1 && branch === arg.length - 1;
}

function checkoutRestoresPaths({ words: args, bare }: ReturnType<typeof ownShellWords>): boolean {
	if (args.some((a) => longOptionMatches(a, "--pathspec-from-file"))) return true;
	const dashes = args.indexOf("--");
	if (dashes !== -1) return dashes < args.length - 1;
	if (bare.includes(".")) return true;
	let positionals = 0;
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (!arg.startsWith("-")) {
			positionals++;
			continue;
		}
		if (takesNextAsValue(arg)) k++;
	}
	return positionals > 1;
}

/** Checks the destructive forms of stash, restore, checkout, reflog, prune and remote. */
function checkLocalDataLoss(sub: string, args: string[], shellWords: ReturnType<typeof ownShellWords>): CheckResult {
	if (sub === "stash" && (args[0] === "drop" || args[0] === "clear")) {
		return block(`git stash ${args[0]} permanently deletes stashed changes`);
	}
	if (sub === "restore" && restoreTouchesWorktree(args)) {
		return block(
			"git restore without --staged overwrites working tree files and discards local changes (use --staged to unstage only)",
		);
	}
	if (sub === "checkout" && checkoutRestoresPaths(shellWords)) {
		return block("git checkout -- <path> / git checkout . overwrites working tree files and discards local changes");
	}
	if (sub === "reflog" && firstPositional(args) === "delete") {
		return block("git reflog delete removes recovery references");
	}
	if (sub === "prune") {
		if (args.includes("-n") || args.includes("--dry-run")) return SAFE;
		return block("git prune permanently deletes unreachable objects");
	}
	if (sub === "remote") {
		const action = firstPositional(args);
		if (action === "rm" || action === "remove") {
			return block(`git remote ${action} deletes the remote and its remote-tracking branches and config`);
		}
	}
	return SAFE;
}

/**
 * @param cwd Directory relative worktree paths resolve against; `null` when a
 *   preceding `cd` made it unknowable.
 */
export function checkGit(
	tokens: string[],
	i: number,
	gitGuardsEnabled: boolean,
	cwd: string | null = process.cwd(),
): CheckResult {
	const subIndex = findGitSubcommandIndex(tokens, i);
	if (subIndex === -1) return SAFE;
	const sub = tokens[subIndex];
	const rest = tokens.slice(subIndex + 1);

	if (sub === "worktree" && rest[0] === "remove") {
		let end = 1;
		while (end < rest.length && rest[end] && !SHELL_OPERATORS.has(rest[end]!)) end++;
		const r = checkWorktreeRemove(rest.slice(1, end), gitWorkingDirectory(tokens, i, subIndex, cwd));
		if (r.dangerous) return r;
	}

	const ownWords = ownArguments(rest).filter((_, k) => !isRedirectDescriptor(tokens, subIndex + 1 + k));
	const own = checkLocalDataLoss(sub, ownWords, ownShellWords(tokens, subIndex));
	if (own.dangerous) return own;

	const commandArgs = argumentsAroundRedirections(rest);
	const hasOption = (name: string) => rest.includes(name) || commandArgs.some((t) => longOptionMatches(t, name));

	if (sub === "reset" && hasOption("--hard")) {
		return block("git reset --hard discards all local changes");
	}
	if (sub === "clean" && !rest.includes("-n") && !rest.includes("--dry-run")) {
		return block("git clean removes untracked files (use -n for a dry run first)");
	}
	if (sub === "push") {
		// Forceful and deleting pushes stay blocked unconditionally: they are
		// destructive regardless of any per-project opt-out.
		if (hasOption("--force") || rest.includes("-f")) {
			return block("git push --force overwrites remote history (destructive)");
		}
		if (hasOption("--force-with-lease")) {
			return block("git push --force-with-lease can overwrite remote history");
		}
		if (hasOption("--delete")) {
			return block("git push --delete removes remote branches/tags");
		}
		const pushArgs = ownArguments(rest);
		if (pushArgs.some((t) => longOptionMatches(t, "--mirror"))) {
			return block("git push --mirror overwrites and deletes remote refs to match the local repository");
		}
		if (pushArgs.some((t) => longOptionMatches(t, "--prune"))) {
			return block("git push --prune deletes remote refs that have no local counterpart");
		}
		if (gitGuardsEnabled) {
			return block("git push publishes commits to the remote repository");
		}
	}
	if (sub === "branch" && rest.includes("-D")) {
		return block("git branch -D force-deletes the branch without checks");
	}
	if (sub === "tag" && (rest.includes("-d") || hasOption("--delete"))) {
		return block("git tag -d deletes the tag");
	}
	if (sub === "checkout" && (rest.includes("-f") || hasOption("--force"))) {
		return block("git checkout -f forcefully discards local changes");
	}
	if (sub === "rebase") {
		return block("git rebase rewrites commit history (potentially destructive)");
	}
	if (sub === "filter-branch" || sub === "filter-repo") {
		return block(`git ${sub} rewrites repository history (highly destructive)`);
	}
	if (sub === "reflog" && rest.includes("expire")) {
		return block("git reflog expire deletes recovery references");
	}
	if (sub === "update-ref" && (rest.includes("-d") || hasOption("--delete"))) {
		return block("git update-ref -d directly deletes git references");
	}
	if (gitGuardsEnabled && sub === "add") {
		return block("git add stages changes to the index");
	}
	if (sub === "commit" && !commitProvidesMessage(rest)) {
		// Applies unconditionally (like the push --force block): a bare
		// interactive `git commit` opens $EDITOR and hangs the GUI when the
		// agent commits autonomously, even on opted-out projects.
		return block(
			"git commit without a message opens the interactive editor and hangs the session — use -m to provide the commit message",
		);
	}
	if (gitGuardsEnabled && sub === "commit") {
		return block("git commit creates new commits in the repository");
	}
	return SAFE;
}
