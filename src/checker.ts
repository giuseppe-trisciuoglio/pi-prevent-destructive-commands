/**
 * Recursive destructive command analyzer.
 *
 * Port of Claude's `_check_tokens`. Visits the token list recognizing wrappers,
 * shell invocations, `find -exec`, `xargs`, and dangerous commands (git, docker,
 * aws, path-sensitive, sensitive file reads). Returns the first block reason found.
 *
 * The per-category rule handlers live in `./rules/`.
 */

import {
	analyzeHeredocCommand,
	analyzeTrapOperand,
	checkQuotedCommandWrapper,
	createCommandTokenCursor,
	hereStringScript,
	shellCommandScripts,
	stringExecutorScripts,
} from "./command-analysis";
import {
	type CwdState,
	applyCd,
	atCommandStart,
	initialCwdState,
	isCommandPosition,
	parseCdOperands,
	followsShellKeyword,
} from "./cwd-tracking";
import { NestedVerdicts, checkReadings } from "./comments";
import {
	DELEGATION_COMMANDS,
	FILE_READING_COMMANDS,
	FIND_EXEC_FLAGS,
	FIND_NAME_PATH_TESTS,
	HTTP_CLIENT_COMMANDS,
	MAX_NESTING_DEPTH,
	PATH_SENSITIVE_COMMANDS,
	QUOTED_COMMAND_WRAPPERS,
	CLOUD_RULES,
	REDIS_CLI_COMMAND,
	REGISTRY_DESTRUCTIVE_PATHS,
	SHELL_COMMANDS,
	SQL_CLIENT_COMMANDS,
	VCS_DESTRUCTIVE_SUBCOMMANDS,
	WRAPPER_COMMANDS,
	COMMAND_STRING_OPTIONS,
} from "./config";
import { redirectionEndAt, wordExpansionsEnd } from "./rules/args";
import { checkAws } from "./rules/aws";
import { checkRedisCli, checkSqlClient, checkSqlHeredocBody } from "./rules/data-store";
import { checkDocker, checkDockerCompose } from "./rules/docker";
import { checkFileReading } from "./rules/file-reading";
import { checkGh } from "./rules/gh";
import { checkGit } from "./rules/git";
import { checkHttpClient } from "./rules/http-client";
import { NETWORK_GUARD_CLIENTS, checkNetworkAccess, networkClientName } from "./rules/network-guard";
import { checkPathSensitive, scanDeleteExpansions } from "./rules/path-sensitive";
import { checkCloud } from "./rules/cloud";
import { checkRegistry } from "./rules/registry";
import { checkVcs } from "./rules/vcs";
import { isOutsideCwd, resolvePath } from "./rules/path-utils";
import {
	checkCrontab,
	checkInitPowerCommand,
	checkPowerCommand,
	checkSystemctlPowerCommand,
	isInitCommandWord,
	isPowerCommandWord,
	isSystemctlCommandWord,
} from "./rules/system";
import { type CheckResult, SAFE, block } from "./rules/types";
import { COMMAND_SEPARATORS } from "./token-segments";
import { isExpandableToken, isShellOperator, joinedWord, sliceTokens } from "./tokenizer";
import { classifyProgramOperands, interpreterLanguage } from "./rules/program-operands";
import { programCalls } from "./rules/program-calls";
import { isCommandWordBehindPrefixes } from "./rules/command-words";

export type { CheckResult };

/** Per-call behavior toggles, resolved once per tool call from the project config. */
export interface CheckerOptions {
	gitGuardsEnabled: boolean;
	/** Blocks curl/wget requests to non-loopback hosts. Defaults to `true` when omitted. */
	networkGuardEnabled?: boolean;
}

const DEFAULT_CHECKER_OPTIONS: CheckerOptions = { gitGuardsEnabled: true, networkGuardEnabled: true };

interface DelegatedGitArgs {
	start: number;
	end: number;
	appends: boolean;
}

const XARGS_VALUE_OPTIONS_SHORT = "adEeIJLnPRsS";
const XARGS_VALUE_OPTIONS_LONG: ReadonlySet<string> = new Set([
	"--arg-file",
	"--delimiter",
	"--eof",
	"--max-args",
	"--max-procs",
	"--process-slot-var",
	"--max-replace-cmds",
	"--max-chars",
	"--slot-size",
	"--max-lines",
	"--max-replace-args",
]);
const XARGS_REPLACEMENT_LONG_OPTIONS: ReadonlySet<string> = new Set([
	"--replace",
	"--max-replace-args",
]);

function xargsDelegateGitArgs(tokens: string[], delegationIndex: number): DelegatedGitArgs {
	const base = delegationIndex + 1;
	let cursor = base;
	let appends = true;
	let optionsEnded = false;
	while (cursor < tokens.length) {
		const token = tokens[cursor]!;
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			cursor++;
			continue;
		}
		if (!optionsEnded && token.startsWith("--")) {
			const afterWord = wordExpansionsEnd(tokens, cursor);
			if (afterWord !== cursor + 1) {
				const name = token.slice(0, token.indexOf("=") === -1 ? undefined : token.indexOf("="));
				if (XARGS_REPLACEMENT_LONG_OPTIONS.has(name)) appends = false;
				cursor = afterWord;
				continue;
			}
			const equals = token.indexOf("=");
			const name = equals === -1 ? token : token.slice(0, equals);
			if (XARGS_REPLACEMENT_LONG_OPTIONS.has(name)) appends = false;
			const step = equals === -1 && XARGS_VALUE_OPTIONS_LONG.has(name) ? 2 : 1;
			const valueIndex = step === 2 ? cursor + 1 : -1;
			cursor += step;
			if (valueIndex >= 0 && valueIndex < tokens.length) {
				const valueEnd = wordExpansionsEnd(tokens, valueIndex);
				if (valueEnd > cursor) cursor = valueEnd;
			}
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			const glued = wordExpansionsEnd(tokens, cursor) !== cursor + 1 && token.endsWith("$");
			let consumesNext = false;
			for (let index = 1; index < token.length; index++) {
				const flag = token[index]!;
				if (flag === "I" || flag === "J") appends = false;
				if (XARGS_VALUE_OPTIONS_SHORT.includes(flag)) {
					consumesNext = index === token.length - 1;
					break;
				}
			}
			if (glued) {
				cursor = wordExpansionsEnd(tokens, cursor);
				continue;
			}
			const valueIndex = consumesNext ? cursor + 1 : -1;
			cursor += consumesNext ? 2 : 1;
			if (valueIndex >= 0 && valueIndex < tokens.length) {
				const valueEnd = wordExpansionsEnd(tokens, valueIndex);
				if (valueEnd > cursor) cursor = valueEnd;
			}
			continue;
		}
		break;
	}
	const total = tokens.length - base;
	const start = Math.max(0, Math.min(cursor - base, total));
	let absoluteEnd = base + start;
	while (absoluteEnd < tokens.length && !(COMMAND_SEPARATORS.has(tokens[absoluteEnd]!) && isShellOperator(tokens, absoluteEnd))) absoluteEnd++;
	return { start, end: Math.max(start, absoluteEnd - base), appends };
}

function delegatedGitArgs(tokens: string[], delegationIndex: number, command: string): DelegatedGitArgs {
	if (command === "xargs") return xargsDelegateGitArgs(tokens, delegationIndex);
	const base = delegationIndex + 1;
	let absoluteEnd = base;
	while (absoluteEnd < tokens.length && !(COMMAND_SEPARATORS.has(tokens[absoluteEnd]!) && isShellOperator(tokens, absoluteEnd))) absoluteEnd++;
	return { start: 0, end: absoluteEnd - base, appends: true };
}

const nestedVerdicts = new NestedVerdicts();

function isJsOrPython(command: string): boolean {
	const language = interpreterLanguage(command);
	return language === "js" || language === "python";
}

function commandStringOperands(tokens: readonly string[], index: number): string[] {
	const spec = COMMAND_STRING_OPTIONS.get(tokens[index]!);
	if (spec === undefined) return [];
	const strings: string[] = [];
	const consume = (word: string, end: number, cursor: number): number => {
		if (word === "") return cursor;
		strings.push(word);
		return Math.max(end, cursor + 1);
	};
	const nextWord = (cursor: number): { word: string; end: number } => {
		if (isShellOperator(tokens, cursor)) return { word: "", end: cursor };
		const operand = joinedWord(tokens, cursor);
		return { word: operand.word, end: operand.end };
	};
	let optionsEnded = false;
	for (let j = index + 1; j < tokens.length && !isShellOperator(tokens, j);) {
		const afterRedirect = redirectionEndAt(tokens, j);
		if (afterRedirect !== j) {
			j = afterRedirect;
			continue;
		}
		const token = tokens[j]!;
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			j++;
			continue;
		}
		if (!optionsEnded && token.startsWith("--")) {
			const equals = token.indexOf("=");
			const option = equals > 0 ? token.slice(0, equals) : token;
			if (spec.long.has(option)) {
				if (equals > 0) {
					const { word } = joinedWord(tokens, j);
					const value = word.slice(equals + 1);
					if (value !== "") strings.push(value);
					j++;
					continue;
				}
				const operand = nextWord(j + 1);
				j = consume(operand.word, operand.end, j + 1);
				continue;
			}
			j++;
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			const letters = token.slice(1);
			let cursor = j + 1;
			for (let k = 0; k < letters.length; k++) {
				const letter = letters[k]!;
				if (letter === spec.short) {
					const attached = letters.slice(k + 1);
					if (attached !== "") {
						strings.push(attached);
						cursor = j + 1;
					} else {
						const operand = nextWord(j + 1);
						cursor = consume(operand.word, operand.end, j + 1);
					}
					break;
				}
				if (spec.shortValueLetters.includes(letter)) {
					const attached = letters.slice(k + 1);
					cursor = attached !== "" ? j + 1 : nextWord(j + 1).end;
					break;
				}
			}
			j = cursor;
			continue;
		}
		j++;
	}
	return strings;
}

let suppressProgramShellRules = false;

function programText(token: string): string {
	const long = /^--[A-Za-z-]+=/.exec(token);
	if (long) return token.slice(long[0].length);
	const short = /^-[A-Za-z]*[A-Za-z]/.exec(token);
	if (token.startsWith("-") && short) return token.slice(short[0].length);
	return token;
}
/**
 * Heredoc-aware entry point for analyzing a raw command string.
 *
 * A heredoc body is stdin data for the command carrying the `<<` redirect,
 * not a command line: prose written through a heredoc would otherwise be
 * tokenized as shell syntax, colliding with natural-language words that look
 * like command names. The body is extracted and only analyzed as commands
 * when the remaining command line contains an executor (a shell, interpreter,
 * remote runner, …) that would actually run it. When extraction cannot parse
 * the string unambiguously, the original string is analyzed whole — the exact
 * pre-heredoc behavior.
 */
export function checkCommand(
	command: string,
	cwd: string,
	depth = 0,
	boundaryCwd: string = cwd,
	options: CheckerOptions = DEFAULT_CHECKER_OPTIONS,
): CheckResult {
	return nestedVerdicts.get(depth, `${cwd}\0${boundaryCwd}\0${suppressProgramShellRules ? 1 : 0}\0${command}`, () =>
		checkReadings(command, depth, (text) => analyzeCommand(text, cwd, depth, boundaryCwd, options)),
	);
}

function analyzeCommand(
	command: string,
	cwd: string,
	depth: number,
	boundaryCwd: string,
	options: CheckerOptions,
): CheckResult {
	if (depth > MAX_NESTING_DEPTH) {
		return block(
			"command nesting too deep to safely analyze (possible obfuscation)",
		);
	}

	const substitution = (substitution: string): CheckResult => {
		const result = checkCommand(substitution, cwd, depth + 1, boundaryCwd, options);
		if (!result.dangerous) return result;
		if (result.kind === "in-substitution") return result;
		return block(`${result.reason} — in a command substitution`, "in-substitution");
	};
	return analyzeHeredocCommand(
		command,
		(tokens) => checkTokens(tokens, cwd, depth, false, boundaryCwd, options),
		(body, data = false) => {
			const previous = suppressProgramShellRules;
			suppressProgramShellRules = previous || data;
			try {
				return checkCommand(body, cwd, depth + 1, boundaryCwd, options);
			} finally {
				suppressProgramShellRules = previous;
			}
		},
		(body) => checkSqlHeredocBody(body, cwd),
		undefined,
		substitution,
		(program, language) => {
			if (suppressProgramShellRules) return SAFE;
			for (const literal of programCalls(program, language)) {
				if (literal.call !== "shell") continue;
				const result = checkCommand(literal.value, cwd, depth + 1, boundaryCwd, options);
				if (result.dangerous) return result;
			}
			return SAFE;
		},
	);
}

/**
 * Index of the token that terminates the `-exec`-style action at `execIndex`
 * (`;`, `\\;` or `+`), or `tokens.length` when the action is unterminated.
 * The delegate command occupies `execIndex + 1 .. terminator - 1`.
 */
function findExecTerminator(tokens: string[], execIndex: number): number {
	let end = execIndex + 2;
	while (end < tokens.length && !["\\;", "+", ";"].includes(tokens[end]!)) {
		end++;
	}
	return end;
}

/**
 * `true` when the `find` expression starting at `from` contains the `-delete`
 * action. The scan stops at the first shell operator so a `-delete` token that
 * belongs to another command (`find . | grep -delete`) is not misread.
 */
function hasFindDeleteAction(tokens: string[], from: number): boolean {
	for (let k = from; k < tokens.length; k++) {
		const t = tokens[k]!;
		if (FIND_EXEC_FLAGS.has(t) && k + 1 < tokens.length) {
			// Skip the delegate and find's own terminator: that `;` is not a shell operator.
			k = findExecTerminator(tokens, k);
			continue;
		}
		if (isShellOperator(tokens, k) && t !== "(" && t !== ")") return false;
		if (t === "-delete") return true;
	}
	return false;
}

function hasFindNamePathTest(tokens: string[], from: number): boolean {
	for (let k = from; k < tokens.length; k++) {
		const t = tokens[k]!;
		if (FIND_EXEC_FLAGS.has(t) && k + 1 < tokens.length) {
			k = findExecTerminator(tokens, k);
			continue;
		}
		if (isShellOperator(tokens, k) && t !== "(" && t !== ")") return false;
		if (FIND_NAME_PATH_TESTS.has(t)) return true;
	}
	return false;
}

/**
 * `find ... -delete` removes files under its start paths, so each start path
 * (default `.`) gets the same write-mode treatment as an `rm` target: outside
 * the working directory, inside the system temp root itself or inside an
 * installed-skills root is blocked.
 */
function checkFindDelete(
	tokens: string[],
	from: number,
	startPaths: string[],
	skippedLeadingDash: boolean,
	cwds: readonly (string | null)[],
	forEachCwd: (check: (candidate: string) => CheckResult) => CheckResult,
	boundaryCwd: string,
): CheckResult {
	if (cwds.includes(null)) {
		return block(
			`cannot verify ${JSON.stringify("find -delete")}'s target: a preceding "cd" changed the working directory to a location that could not be statically resolved`,
		);
	}
	// With no start path, or leading options before the first word, that word may be an
	// option value and the real start path the implicit `.`.
	const roots = startPaths.length === 0 || skippedLeadingDash ? [...startPaths, "."] : startPaths;
	const namePathRestricted = hasFindNamePathTest(tokens, from);
	for (const root of roots) {
		const base = forEachCwd((candidate) => checkPathSensitive(["find", root], 0, "find -delete", candidate, boundaryCwd, false, false));
		if (base.dangerous) return base;
	}
	if (namePathRestricted) return SAFE;
	return forEachCwd((candidate) => scanDeleteExpansions("find -delete", roots, candidate, boundaryCwd));
}

/**
 * Checks tokenized commands, including nested delegates, for reasons to block.
 * Returns a blocking result with the first reason found, or `SAFE` otherwise.
 *
 * @param cwd Directory relative paths resolve against for *this* call. At the top
 *   level this is the real working directory; recursive calls pass the effective
 *   `currentCwd` tracked at the point of recursion (see the `cd` handling below).
 * @param depth Recursion guard against obfuscated nesting.
 * @param stdinArgs `true` when this token list is the delegate of `xargs`/`parallel`:
 *   a path-sensitive command with no explicit target here will receive its real
 *   arguments from stdin at runtime, which static analysis cannot see.
 * @param boundaryCwd The fixed, real working directory that resolved paths must stay
 *   inside. Always the original top-level cwd, propagated unchanged through every
 *   recursion level — unlike `cwd`, it never shifts because of a `cd` inside a nested
 *   `bash -c`, `find -exec`, or `xargs` delegate.
 */
export function checkTokens(
	tokens: string[],
	cwd: string,
	depth = 0,
	stdinArgs = false,
	boundaryCwd: string = cwd,
	options: CheckerOptions = DEFAULT_CHECKER_OPTIONS,
	gitArgs: DelegatedGitArgs | undefined = undefined,
): CheckResult {
	if (depth > MAX_NESTING_DEPTH) {
		return block(
			"command nesting too deep to safely analyze (possible obfuscation)",
		);
	}

	const cursor = createCommandTokenCursor<CwdState<string | null>>(tokens, initialCwdState<string | null>(cwd));

	for (const entry of cursor) {
		const { token, index: i, startsCommand } = entry;
		let state = entry.currentCwd;
		if (startsCommand) {
			state = atCommandStart(tokens, i, state);
			cursor.setCurrentCwd(state);
		}
		// Every directory the shell may be in here (see `cwd-tracking.ts`); `null` is unknown.
		const cwds: readonly (string | null)[] = state.unresolved ? [...state.cwds, null] : state.cwds;
		const knownCwds = cwds.map((candidate) => candidate ?? cwd);
		const forEachCwd = (check: (candidate: string) => CheckResult): CheckResult => {
			for (const candidate of knownCwds) {
				const r = check(candidate);
				if (r.dangerous) return r;
			}
			return SAFE;
		};

		if ((startsCommand || (followsShellKeyword(tokens, i) && isJsOrPython(token)) || (isJsOrPython(token) && isCommandWordBehindPrefixes(tokens, i))) && !suppressProgramShellRules) {
			const operands = classifyProgramOperands(tokens, i);
			if (operands !== null) {
				for (const [index, language] of operands.programIndices) {
					if (language !== "js" && language !== "python") continue;
					const programToken = tokens[index];
					if (programToken === undefined || isExpandableToken(programToken)) continue;
					for (const literal of programCalls(programText(joinedWord(tokens, index).word), language)) {
						if (literal.call !== "shell") continue;
						const result = forEachCwd((candidate) =>
							checkCommand(literal.value, candidate, depth + 1, boundaryCwd, options),
						);
						if (result.dangerous) return result;
					}
				}
			}
		}

		// `cd`: updates the candidate cwds used to resolve relative paths for
		// path-sensitive commands later in this same chain. An argument that
		// merely reads `cd` (`echo cd a/b`) is not a directory change.
		if (token === "cd" && isCommandPosition(tokens, i)) {
			const cd = parseCdOperands(tokens, i);
			const next = applyCd<string | null>(tokens, i, cd.end, state, (candidate) => {
				if (candidate === null) return null;
				// `cd -`, `cd +N` and `cd a b` are not statically knowable.
				if (cd.previous || cd.stackEntry || cd.operands > 1) return null;
				if (cd.target === null) return resolvePath("~", candidate);
				return resolvePath(cd.target, candidate);
			});
			cursor.setCurrentCwd(next);
			cursor.skipTo(cd.end);
			continue;
		}

		// Quoted-command wrappers: the first positional argument is a command
		if (QUOTED_COMMAND_WRAPPERS.has(token)) {
			const result = forEachCwd((candidate) =>
				checkQuotedCommandWrapper(
					tokens,
					i,
					candidate,
					depth,
					(command, nestedCwd, nestedDepth) =>
						checkCommand(command, nestedCwd, nestedDepth, boundaryCwd, options),
				),
			);
			if (result.dangerous) return result;
			continue;
		}

		if (COMMAND_STRING_OPTIONS.has(token)) {
			for (const script of commandStringOperands(tokens, i)) {
				const result = forEachCwd((candidate) => checkCommand(script, candidate, depth + 1, boundaryCwd, options));
				if (result.dangerous) return result;
			}
		}

		// Wrapper commands: sudo rm, env -i rm, timeout 10 rm, …
		if (WRAPPER_COMMANDS.has(token)) {
			continue;
		}

		// Shell invocations: bash -c "..."
		if (SHELL_COMMANDS.has(token)) {
			for (const script of shellCommandScripts(tokens, i)) {
				const result = forEachCwd((candidate) => checkCommand(script, candidate, depth + 1, boundaryCwd, options));
				if (result.dangerous) return result;
			}
			const hereString = hereStringScript(tokens, i);
			if (hereString !== undefined) {
				const result = forEachCwd((candidate) => checkCommand(hereString, candidate, depth + 1, boundaryCwd, options));
				if (result.dangerous) return result;
			}
			continue;
		}

		const stringScripts = stringExecutorScripts(tokens, i);
		if (stringScripts.length > 0) {
			for (const script of stringScripts) {
				const result = token === "trap"
					? forEachCwd((candidate) => analyzeTrapOperand(script, (command) => checkCommand(command, candidate, depth + 1, boundaryCwd, options)))
					: forEachCwd((candidate) => checkCommand(script, candidate, depth + 1, boundaryCwd, options));
				if (result.dangerous) return result;
			}
			continue;
		}

		// `find`: validate the start paths against the boundary directory, then
		// recurse into any -exec delegate. Start paths are the consecutive
		// non-flag tokens right after `find` (after skipping leading flags such
		// as -L/-H/-P); the first option token ends the list.
		if (token === "find") {
			let j = i + 1;
			while (j < tokens.length && tokens[j]?.startsWith("-")) {
				j++;
			}
			const skippedLeadingDash = j > i + 1;
			const startPaths: string[] = [];
			while (j < tokens.length && !tokens[j]!.startsWith("-")) {
				const startPath = tokens[j]!;
				if (startPath === "(" && !isShellOperator(tokens, j)) {
					if (startPaths.length === 0 && forEachCwd((candidate) => isOutsideCwd(".", candidate, boundaryCwd)).dangerous) {
						return block(`${JSON.stringify("find")} searches outside the working directory — its implicit search root "." is outside it`);
					}
					break;
				}
				startPaths.push(startPath);
				if (cwds.includes(null) || isShellOperator(tokens, j)) {
					return block(
						`cannot verify ${JSON.stringify("find")}'s search root: a preceding "cd" changed the working directory to a location that could not be statically resolved`,
					);
				}
				const r = forEachCwd((candidate) => isOutsideCwd(startPath, candidate, boundaryCwd));
				if (r.dangerous) {
					return block(
						`${JSON.stringify("find")} searches outside the working directory — ${r.reason}`,
					);
				}
				j++;
			}
			if (hasFindDeleteAction(tokens, i + 1)) {
				const r = checkFindDelete(tokens, i + 1, startPaths, skippedLeadingDash, cwds, forEachCwd, boundaryCwd);
				if (r.dangerous) return r;
			}
			while (j < tokens.length) {
				if (FIND_EXEC_FLAGS.has(tokens[j]) && j + 1 < tokens.length) {
					const end = findExecTerminator(tokens, j);
					const delegate = sliceTokens(tokens, j + 1, end);
					const r = forEachCwd((candidate) => checkTokens(delegate, candidate, depth + 1, false, boundaryCwd, options));
					if (r.dangerous) return r;
				}
				j++;
			}
			continue;
		}

		// xargs / parallel: delegate the following command. Its real arguments may
		// arrive via stdin at runtime, invisible to static token analysis.
		if (DELEGATION_COMMANDS.has(token)) {
			if (i + 1 < tokens.length) {
				const delegate = sliceTokens(tokens, i + 1);
				const range = delegatedGitArgs(tokens, i, token);
				const r = forEachCwd((candidate) => checkTokens(delegate, candidate, depth + 1, true, boundaryCwd, options, range));
				if (r.dangerous) return r;
			}
			continue;
		}

		if (token === "aws") {
			const r = checkAws(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (token === "docker") {
			const r = checkDocker(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (token === "docker-compose") {
			const r = checkDockerCompose(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (isPowerCommandWord(token)) {
			const r = checkPowerCommand(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (isSystemctlCommandWord(token)) {
			const r = checkSystemctlPowerCommand(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (isInitCommandWord(token)) {
			const r = checkInitPowerCommand(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (token === "crontab") {
			const r = checkCrontab(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (REGISTRY_DESTRUCTIVE_PATHS.has(token)) {
			const r = checkRegistry(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (CLOUD_RULES.has(token)) {
			const r = checkCloud(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (VCS_DESTRUCTIVE_SUBCOMMANDS.has(token)) {
			const r = checkVcs(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (token === "gh") {
			const r = forEachCwd((candidate) => checkGh(tokens, i, candidate));
			if (r.dangerous) return r;
			continue;
		}

		if (token === REDIS_CLI_COMMAND) {
			const r = checkRedisCli(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (SQL_CLIENT_COMMANDS.has(token)) {
			const r = forEachCwd((candidate) => checkSqlClient(tokens, i, candidate, depth > 0));
			if (r.dangerous) return r;
			continue;
		}

		// Network guard: requests and connections of curl, wget, HTTPie/xh and
		// ssh/scp/sftp/rsync to non-loopback hosts need the user's per-project
		// authorization. Not a `continue`: the GitHub API
		// check below still applies when the guard is disabled.
		if (options.networkGuardEnabled !== false && (NETWORK_GUARD_CLIENTS.has(token) || networkClientName(token) !== null)) {
			const r = checkNetworkAccess(tokens, i);
			if (r.dangerous) return r;
		}

		// Generic HTTP clients: destructive requests to GitHub API hosts. Not a
		// `continue`: the client may also be subject to the rules below.
		if (HTTP_CLIENT_COMMANDS.has(token)) {
			const r = forEachCwd((candidate) => checkHttpClient(tokens, i, candidate));
			if (r.dangerous) return r;
		}

		if (token === "git") {
			const gitStdinArgs =
				stdinArgs &&
				(gitArgs === undefined || (gitArgs.appends && i >= gitArgs.start && i < gitArgs.end));
			for (const candidate of cwds) {
				const r = checkGit(tokens, i, options.gitGuardsEnabled, candidate, gitStdinArgs);
				if (r.dangerous) return r;
			}
			continue;
		}

		if (FILE_READING_COMMANDS.has(token)) {
			const r = checkFileReading(tokens, i);
			if (r.dangerous) return r;
			continue;
		}

		if (PATH_SENSITIVE_COMMANDS.has(token)) {
			if (cwds.includes(null)) {
				return block(
					`cannot verify ${JSON.stringify(token)}'s target: a preceding "cd" changed the working directory to a location that could not be statically resolved`,
				);
			}
			const r = forEachCwd((candidate) => checkPathSensitive(tokens, i, token, candidate, boundaryCwd, stdinArgs));
			if (r.dangerous) return r;
			continue;
		}
	}

	return SAFE;
}
