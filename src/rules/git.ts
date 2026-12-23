/** Detects destructive Git operations (`git reset --hard`, `git push --force`, ...). */

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { SHELL_OPERATORS } from "../config";
import { isGluedToPrevious, isShellOperator, tokenSource } from "../tokenizer";
import { argumentIndicesAroundRedirections, argumentsAroundRedirections } from "./args";
import { resolvePath } from "./path-utils";
import { type ShellWord, scanShellWords } from "./shell-words";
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

const REDIRECT_OPERATORS: ReadonlySet<string> = new Set([">", "<", ">>", "<<", "2>", "2>>"]);

function ownArgumentsWithExpansions(tokens: string[], start: number): string[] {
	const out: string[] = [];
	let cursor = start;
	while (cursor < tokens.length) {
		const token = tokens[cursor]!;
		if (REDIRECT_OPERATORS.has(token) && isShellOperator(tokens, cursor)) {
			cursor++;
			while (cursor < tokens.length && (tokens[cursor] === "&" || tokens[cursor] === "|" || REDIRECT_OPERATORS.has(tokens[cursor]!))) cursor++;
			if (cursor < tokens.length) {
				const targetEnd = argumentIndicesAroundRedirections(tokens, cursor)[0];
				void targetEnd;
				let target = cursor;
				while (target + 1 < tokens.length && isGluedToPrevious(tokens, target + 1)) target++;
				cursor = target + 1;
			}
			continue;
		}
		if (isShellOperator(tokens, cursor) && (token === "(" || token === ")" || token === "<" || token === ">")) {
			const previous = tokens[cursor - 1];
			if (previous !== undefined && (previous === "$" || previous === "<" || previous === ">" || previous.endsWith("$") || previous.endsWith("<") || previous.endsWith(">"))) {
				let depth = 0;
				while (cursor < tokens.length) {
					const inner = tokens[cursor]!;
					if (isShellOperator(tokens, cursor) && (inner === "(" || inner === "<" || inner === ">")) depth++;
					else if (isShellOperator(tokens, cursor) && inner === ")") {
						depth--;
						cursor++;
						if (depth === 0) break;
						continue;
					}
					cursor++;
				}
				continue;
			}
			break;
		}
		if (SHELL_OPERATORS.has(token)) break;
		out.push(token);
		cursor++;
	}
	return out;
}

const ONLY_QUOTE_CHARACTERS = /^[\\'"`]+$/;
const EMPTY_REMNANT_VALUES: ReadonlySet<string> = new Set(["", "``"]);
const BLANK_REST_OF_LINE = /[ \t\r]*(?:\n|$)/y;

interface SubcommandArguments {
	tokens: string[];
	words: string[] | null;
}

function isCommentRemnant(text: string, word: ShellWord): boolean {
	BLANK_REST_OF_LINE.lastIndex = word.end;
	return ONLY_QUOTE_CHARACTERS.test(text.slice(word.start, word.end)) && BLANK_REST_OF_LINE.test(text);
}

function isPathLikeCheckoutOperand(arg: string): boolean {
	return arg.startsWith("./") || arg.startsWith("../") || arg.endsWith("/") || arg === ".";
}

function hasPathLikeCheckoutOperand(args: string[]): boolean {
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (k > 0 && checkoutOptionTakesValue(args[k - 1]!)) continue;
		if (arg.startsWith("-")) continue;
		if (isPathLikeCheckoutOperand(arg)) return true;
	}
	return false;
}

function subcommandArguments(tokens: string[], subIndex: number): SubcommandArguments {
	const own = ownArguments(tokens.slice(subIndex + 1));
	const source = tokenSource(tokens);
	const scan = source === undefined ? null : scanShellWords(source.text);
	const unclosedFallback = () => {
		const hasNewline = own.some((token) => token.includes("\n"));
		const firstNewlineIndex = own.findIndex((token) => token.includes("\n"));
		return own.filter((token, k) => {
			if (token === "") return false;
			if (token.startsWith("\n") || token.startsWith("\r\n")) return false;
			if (k > firstNewlineIndex && own.slice(0, firstNewlineIndex).includes("--")) return false;
			if (token === "." && !hasNewline && isGluedToPrevious(tokens, subIndex + 1 + k)) return false;
			return true;
		});
	};
	if (source === undefined || scan === null) return { tokens: unclosedFallback(), words: null };
	const subStart = source.starts[subIndex]!;
	const subWord = scan.words[scan.wordIndexByCharacter[subStart]!];
	if (subWord?.start !== subStart) return { tokens: unclosedFallback(), words: null };

	const words = new Map<number, string>();
	let decided = true;
	for (let k = subIndex + 1; k < tokens.length; k++) {
		const position = source.starts[k]!;
		if (scan.commandNumberByCharacter[position] !== scan.commandNumberByCharacter[subStart]) break;
		const id = scan.wordIndexByCharacter[position]!;
		if (id === -1) continue;
		const token = tokens[k]!;
		const raw = source.text.slice(scan.words[id]!.start, scan.words[id]!.end).replaceAll("\\\n", "");
		if (SHELL_OPERATORS.has(token) && raw.length <= token.length + 2) break;
		const afterDashes = [...words.values()].includes("--");
		if (isCommentRemnant(source.text, scan.words[id]!) && (!afterDashes || EMPTY_REMNANT_VALUES.has(token))) continue;
		if (raw.includes("\n")) decided = false;
		words.set(id, (words.get(id) ?? "") + token);
	}
	const leadingTokens = own.filter((_, k) => {
		const position = source.starts[subIndex + 1 + k]!;
		const id = scan.wordIndexByCharacter[position]!;
		return id !== -1 && scan.words[id]!.start === position;
	});
	return {
		tokens: decided ? leadingTokens : own.filter((token) => token !== ""),
		words: decided ? [...words.values()] : null,
	};
}

/** First argument that is not an option, or `undefined`. */
function firstPositional(args: string[]): string | undefined {
	return args.find((a) => !a.startsWith("-"));
}

function restoreOptionTakesValue(arg: string): boolean {
	if (arg.startsWith("--")) {
		return !arg.includes("=") && (longOptionMatches(arg, "--source") || longOptionMatches(arg, "--conflict") || longOptionMatches(arg, "--pathspec-from-file"));
	}
	return /^-[A-Za-z]+$/.test(arg) && arg.endsWith("s");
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
		const previousTakesValue = k > 0 && restoreOptionTakesValue(args[k - 1]!);
		if (arg === "--staged") staged = true;
		else if (!previousTakesValue && longOptionMatches(arg, "--staged") && !longOptionMatches(arg, "--source") && !arg.includes("=")) staged = true;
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

function checkoutOptionTakesValue(arg: string): boolean {
	if (takesNextAsValue(arg)) return true;
	if (arg.startsWith("--")) return !arg.includes("=") && longOptionMatches(arg, "--track");
	if (!arg.startsWith("-")) return false;
	const track = arg.search(/t/);
	return track !== -1 && track === arg.length - 1;
}

function checkoutHasForceOption(args: string[]): boolean {
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--") break;
		if (arg === "-f") return true;
		if (arg.startsWith("--")) {
			if (longOptionMatches(arg, "--force")) return true;
			continue;
		}
		if (!/^-[A-Za-z0-9]+$/.test(arg)) continue;
		if (k > 0 && takesNextAsValue(args[k - 1]!)) continue;
		const cluster = arg.slice(1);
		const branchIndex = cluster.search(/[bB]/);
		const flags = branchIndex === -1 ? cluster : cluster.slice(0, branchIndex);
		if ([...flags].some((flag) => !"lqmdtf23p".includes(flag))) continue;
		if (flags.includes("f")) return true;
	}
	return false;
}

function branchOptionTakesValue(arg: string): boolean {
	if (arg.startsWith("--")) {
		if (longOptionMatches(arg, "--delete") || longOptionMatches(arg, "--force")) return false;
		return !arg.includes("=") && [
			"--set-upstream-to",
			"--points-at",
			"--sort",
			"--format",
			"--contains",
			"--no-contains",
			"--merged",
			"--no-merged",
		].some((name) => longOptionMatches(arg, name));
	}
	return /^-[A-Za-z]+$/.test(arg) && arg.endsWith("u");
}

function branchDeletesWithForce(args: string[]): boolean {
	let deletes = false;
	let forces = false;
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--") break;
		if (k > 0 && branchOptionTakesValue(args[k - 1]!)) continue;
		if (arg.startsWith("--")) {
			if (longOptionMatches(arg, "--delete")) deletes = true;
			else if (longOptionMatches(arg, "--force")) forces = true;
			continue;
		}
		if (!/^-[A-Za-z]+$/.test(arg)) continue;
		let valid = true;
		let tokenDeletes = false;
		let tokenForces = false;
		for (let c = 1; c < arg.length; c++) {
			const flag = arg[c]!;
			if (flag === "u") break;
			if (!"vqturadDmMclfi".includes(flag)) {
				valid = false;
				break;
			}
			if (flag === "d" || flag === "D") tokenDeletes = true;
			if (flag === "D" || flag === "f") tokenForces = true;
		}
		if (!valid) continue;
		deletes = deletes || tokenDeletes;
		forces = forces || tokenForces;
	}
	return deletes && forces;
}

function pruneHasDryRun(args: string[]): boolean {
	const dashes = args.indexOf("--");
	const options = dashes === -1 ? args : args.slice(0, dashes);
	for (let k = 0; k < options.length; k++) {
		const arg = options[k]!;
		if (arg.startsWith("--")) {
			if (longOptionMatches(arg, "--expire") && !arg.includes("=")) {
				const value = options[k + 1];
				if (value === "-n" || value === "--dry-run") return true;
				k++;
				continue;
			}
			if (!arg.includes("=") && longOptionMatches(arg, "--dry-run")) return true;
			continue;
		}
		if (/^-[nv]+$/.test(arg) && arg.slice(1).includes("n")) return true;
	}
	return false;
}

function endsWithDashes({ tokens, words }: SubcommandArguments): boolean {
	const args = words ?? tokens;
	for (let k = args.length - 1; k >= 0; k--) {
		const arg = args[k]!;
		if (arg === "") continue;
		return arg === "--";
	}
	return false;
}

function checkoutRestoresPaths({ tokens, words }: SubcommandArguments, stdinArgs: boolean): boolean {
	if (tokens.some((a) => longOptionMatches(a, "--pathspec-from-file"))) return true;
	if (words !== null && words.some((a) => longOptionMatches(a, "--pathspec-from-file"))) return true;
	if (stdinArgs && endsWithDashes({ tokens, words })) return true;
	if (words !== null) {
		if (hasPathLikeCheckoutOperand(words)) return true;
		const dashes = words.indexOf("--");
		if (dashes !== -1) return dashes < words.length - 1;
		let positionals = 0;
		for (let k = 0; k < words.length; k++) {
			const arg = words[k]!;
			if (!arg.startsWith("-")) {
				positionals++;
				continue;
			}
			if (takesNextAsValue(arg)) k++;
		}
		return positionals > 1;
	}
	if (hasPathLikeCheckoutOperand(tokens)) return true;
	const dashes = tokens.indexOf("--");
	if (dashes !== -1) return dashes < tokens.length - 1;
	return false;
}

/** Checks the destructive forms of stash, restore, checkout, reflog, prune and remote. */
function checkLocalDataLoss(
	sub: string,
	args: string[],
	commandArgs: string[],
	subArgs: SubcommandArguments | null,
	stdinArgs: boolean,
): CheckResult {
	if (sub === "stash" && (args[0] === "drop" || args[0] === "clear")) {
		return block(`git stash ${args[0]} permanently deletes stashed changes`);
	}
	if (sub === "restore" && restoreTouchesWorktree(subArgs?.words ?? args)) {
		return block(
			"git restore without --staged overwrites working tree files and discards local changes (use --staged to unstage only)",
		);
	}
	if (sub === "checkout" && subArgs !== null && checkoutRestoresPaths(subArgs, stdinArgs)) {
		return block("git checkout -- <path> / git checkout . overwrites working tree files and discards local changes");
	}
	if (sub === "reflog" && firstPositional(args) === "delete") {
		return block("git reflog delete removes recovery references");
	}
	if (sub === "prune") {
		const dashes = args.indexOf("--");
		const options = dashes === -1 ? args : args.slice(0, dashes);
		if (options.includes("-n") || options.includes("--dry-run")) return SAFE;
		if (pruneHasDryRun(subArgs?.words ?? commandArgs)) return SAFE;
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
	stdinArgs = false,
): CheckResult {
	const subIndex = findGitSubcommandIndex(tokens, i);
	if (subIndex === -1) return SAFE;
	const sub = tokens[subIndex];
	const rest = tokens.slice(subIndex + 1);
	const commandArgs = argumentsAroundRedirections(tokens, subIndex + 1);
	const subArgs =
		sub === "checkout" || sub === "restore" || sub === "prune" || sub === "branch"
			? subcommandArguments(tokens, subIndex)
			: null;
	const ownWords = subArgs?.words ?? ownArgumentsWithExpansions(tokens, subIndex + 1);
	const ownMatches = (name: string) => ownWords.some((t) => longOptionMatches(t, name));

	if (sub === "worktree" && rest[0] === "remove") {
		let end = 1;
		while (end < rest.length && rest[end] && !SHELL_OPERATORS.has(rest[end]!)) end++;
		const r = checkWorktreeRemove(rest.slice(1, end), gitWorkingDirectory(tokens, i, subIndex, cwd));
		if (r.dangerous) return r;
	}

	const own = checkLocalDataLoss(sub, ownArguments(rest), commandArgs, subArgs, stdinArgs);
	if (own.dangerous) return own;

	if (sub === "reset" && ownMatches("--hard")) {
		return block("git reset --hard discards all local changes");
	}
	if (sub === "clean" && !ownWords.includes("-n") && !ownMatches("--dry-run")) {
		return block("git clean removes untracked files (use -n for a dry run first)");
	}
	if (sub === "push") {
		// Forceful and deleting pushes stay blocked unconditionally: they are
		// destructive regardless of any per-project opt-out.
		if (ownMatches("--force") || ownWords.includes("-f")) {
			return block("git push --force overwrites remote history (destructive)");
		}
		if (ownMatches("--force-with-lease")) {
			return block("git push --force-with-lease can overwrite remote history");
		}
		if (ownMatches("--delete")) {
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
	if (sub === "branch" && (ownWords.includes("-D") || branchDeletesWithForce(ownWords))) {
		return block("git branch -D force-deletes the branch without checks");
	}
	if (sub === "tag" && (ownWords.includes("-d") || ownMatches("--delete"))) {
		return block("git tag -d deletes the tag");
	}
	if (sub === "checkout" && checkoutHasForceOption(ownWords)) {
		return block("git checkout -f forcefully discards local changes");
	}
	if (sub === "rebase") {
		return block("git rebase rewrites commit history (potentially destructive)");
	}
	if (sub === "filter-branch" || sub === "filter-repo") {
		return block(`git ${sub} rewrites repository history (highly destructive)`);
	}
	if (sub === "reflog" && ownWords.includes("expire")) {
		return block("git reflog expire deletes recovery references");
	}
	if (sub === "update-ref" && (ownWords.includes("-d") || ownMatches("--delete"))) {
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
