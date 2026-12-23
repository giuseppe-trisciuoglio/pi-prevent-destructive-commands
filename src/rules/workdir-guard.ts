import {
	analyzeHeredocCommand,
	analyzeTrapOperand,
	checkQuotedCommandWrapper,
	classifySedOperands,
	createCommandTokenCursor,
	hereStringScript,
	scriptWordReadings,
	shellCommandScripts,
	stringExecutorScripts,
} from "../command-analysis";
import {
	DELEGATION_COMMANDS,
	FILE_READING_COMMANDS,
	FIND_EXEC_FLAGS,
	HEREDOC_EXECUTOR_COMMANDS,
	MAX_NESTING_DEPTH,
	PATH_SENSITIVE_COMMANDS,
	POWER_COMMANDS,
	SQL_CLIENT_COMMANDS,
	SQL_CLIENTS,
	QUOTED_COMMAND_WRAPPERS,
	SHELL_COMMANDS,
	SHELL_OPERATORS,
	STRING_EXECUTOR_COMMANDS,
	WRITE_REDIRECT_OPERATORS,
	WRAPPER_COMMANDS,
} from "../config";
import {
	type CwdState,
	applyCd,
	atCommandStart,
	initialCwdState,
	isCommandPosition,
	isRunAsCommand,
	parseCdOperands,
} from "../cwd-tracking";
import { NestedVerdicts, checkReadings } from "../comments";
import { hasBraceList, hasGlobMagic, hasShellVariable } from "./glob";
import { hasUncertainOperators, isExpandableToken, isGluedToPrevious, isShellOperator, joinedWord, resetExpandableTokens, sliceTokens } from "../tokenizer";
import { classifyProgramOperands, extractProgramLiterals, isClassifiedToolCommand, interpreterLanguage, RUNS_CD, type ProgramLanguage } from "./program-operands";
import { collectSqlInlineInputs } from "./data-store";
import { isAbsolute } from "node:path";
import { COMMAND_SEPARATORS } from "../token-segments";
import {
	checkBraceExpansions,
	isOutsideCwd,
	isSkillPath,
	isSystemTempRoot,
	type PathAccess,
	resolvePath,
} from "./path-utils";
import { type CheckResult, SAFE, block } from "./types";

export type WorkdirAccess = PathAccess;

const READ_ONLY_TOOL_NAMES: ReadonlySet<string> = new Set(["read", "grep", "find", "ls"]);

const WRITE_TARGET_ALL_ARGS_COMMANDS: ReadonlySet<string> = new Set([
	"tee",
	"truncate",
	"chmod",
	"chown",
	"chgrp",
	"mv",
]);

const WRITE_TARGET_LAST_ARG_COMMANDS: ReadonlySet<string> = new Set([
	"cp",
	"install",
	"ln",
]);

const WRITE_OPERAND_COMMANDS: ReadonlySet<string> = new Set(["touch", "mkdir"]);

const PERL_VALUE_LETTERS: ReadonlySet<string> = new Set("eEIMmxFiC0ldD".split(""));
const PERL_OPTIONAL_VALUE_LETTERS: ReadonlySet<string> = new Set("iFlx0CdD".split(""));

const PATCH_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"-i", "--input", "-o", "--output", "-d", "--directory", "-p", "--strip",
	"-F", "--fuzz", "-C", "--context", "-U", "--unidiff", "-r", "--reject-file",
]);

const RSYNC_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"-e", "--rsh", "--exclude", "--exclude-from", "--include", "--include-from",
	"--filter", "--files-from", "--timeout", "-T", "--temp-dir", "--backup-dir",
	"--password-file", "--rsync-path", "--port", "--max-size", "--min-size",
	"--modify-window", "--link-dest", "--compare-dest", "--copy-dest", "--bwlimit",
	"--contimeout", "--address", "--config", "--log-file", "--log-format",
	"--sockopts", "--iconv", "--chmod", "--log-file-format",
]);

const OUTPUT_OPTION_FLAGS: ReadonlySet<string> = new Set([
	"-o",
	"-O",
	"--output",
	"--output-document",
]);

const OUTPUT_LONG_OPTIONS: ReadonlySet<string> = new Set(["--output", "--output-document"]);

const FREE_TEXT_LONG_OPTIONS: ReadonlySet<string> = new Set([
	"--title",
	"--body",
	"--message",
	"--subject",
	"--description",
	"--notes",
	"--grep",
	"--format",
	"--pretty",
	"--author",
	"--committer",
	"--label",
]);

function parseLongOptionValue(token: string): { name: string; value: string } | null {
	const match = /^(--[A-Za-z0-9][A-Za-z0-9-]*)=(.*)$/s.exec(token);
	if (!match) return null;
	return { name: match[1]!, value: match[2]! };
}

const GIT_MESSAGE_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"commit",
	"tag",
	"merge",
	"notes",
	"stash",
]);

const GIT_MESSAGE_VALUE_PREFIXES: readonly string[] = ["--message=", "--notes="];
const GIT_MESSAGE_VALUE_FLAGS: ReadonlySet<string> = new Set(["--message", "--notes"]);

function collectGitMessageIndices(tokens: string[]): Set<number> {
	const skip = new Set<number>();
	let gitSubcommand: string | null = null;
	let seenGit = false;
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (SHELL_OPERATORS.has(token)) {
			seenGit = false;
			gitSubcommand = null;
			continue;
		}
		if (!seenGit) {
			if (token === "git") seenGit = true;
			continue;
		}
		if (gitSubcommand === null) {
			if (!token.startsWith("-")) gitSubcommand = token;
			continue;
		}
		if (!GIT_MESSAGE_SUBCOMMANDS.has(gitSubcommand)) continue;
		if (token === "-m" || GIT_MESSAGE_VALUE_FLAGS.has(token)) {
			if (i + 1 < tokens.length) skip.add(i + 1);
			continue;
		}
		if (/^-[a-zA-Z]+m$/.test(token)) {
			if (i + 1 < tokens.length) skip.add(i + 1);
			continue;
		}
		for (const prefix of GIT_MESSAGE_VALUE_PREFIXES) {
			if (token === prefix) {
				if (i + 1 < tokens.length) skip.add(i + 1);
				break;
			}
			if (token.startsWith(prefix)) {
				skip.add(i);
				break;
			}
		}
	}
	return skip;
}

/**
 * API clients whose endpoint argument is a URL or API path, never a
 * filesystem path. Each entry describes how to locate the endpoint token.
 * Flags listed in `valueFlags` consume the following token; any other flag is
 * treated as boolean. Real file arguments (`--input <file>`, `@file` request
 * items) stay subject to the workdir guard.
 */
interface ApiClientSpec {
	/** Subcommand that must follow the client (e.g. `api`), or null. */
	subcommand: string | null;
	/** Whether an HTTP method positional precedes the endpoint. */
	method: "none" | "optional" | "required";
	valueFlags: ReadonlySet<string>;
	/** Flags whose value is a `key=@file` field that reads a file. */
	atFileFlags: ReadonlySet<string>;
	/** Whether positional request items after the endpoint may embed `@file`. */
	atFileItems: boolean;
}

const HTTP_METHOD_PATTERN = /^[A-Za-z]+$/;

/** `gh api` flags that take a separate value. */
export const GH_API_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"-X",
	"--method",
	"-H",
	"--header",
	"-f",
	"--raw-field",
	"-F",
	"--field",
	"--input",
	"-q",
	"--jq",
	"-t",
	"--template",
	"--cache",
	"-p",
	"--preview",
	"--hostname",
]);

const GH_API_SPEC: ApiClientSpec = {
	subcommand: "api",
	method: "none",
	valueFlags: GH_API_VALUE_FLAGS,
	atFileFlags: new Set(["-F", "--field"]),
	atFileItems: false,
};

const SONAR_API_SPEC: ApiClientSpec = {
	subcommand: "api",
	method: "required",
	valueFlags: new Set(),
	atFileFlags: new Set(),
	atFileItems: false,
};

/** HTTPie / xh flags that take a separate value. */
export const HTTPIE_VALUE_FLAGS: ReadonlySet<string> = new Set([
	"-a",
	"--auth",
	"-A",
	"--auth-type",
	"--session",
	"--session-read-only",
	"-o",
	"--output",
	"--verify",
	"--cert",
	"--cert-key",
	"--cert-key-pass",
	"--proxy",
	"--timeout",
	"-p",
	"--print",
	"-P",
	"--history-print",
	"--pretty",
	"-s",
	"--style",
	"--format-options",
	"--max-redirects",
	"--boundary",
	"--raw",
	"--default-scheme",
	"--response-charset",
	"--response-mime",
	"--ssl",
	"--ciphers",
	"--unix-socket",
	"--bearer",
]);

const HTTPIE_SPEC: ApiClientSpec = {
	subcommand: null,
	method: "optional",
	valueFlags: HTTPIE_VALUE_FLAGS,
	atFileFlags: new Set(),
	atFileItems: true,
};

const API_CLIENTS: ReadonlyMap<string, ApiClientSpec> = new Map([
	["gh", GH_API_SPEC],
	["sonar", SONAR_API_SPEC],
	["http", HTTPIE_SPEC],
	["https", HTTPIE_SPEC],
	["xh", HTTPIE_SPEC],
	["xhs", HTTPIE_SPEC],
]);

const ASSIGNMENT_PREFIX = /^([A-Za-z_][A-Za-z0-9_]*)=/;
const VARIABLE_REFERENCE = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g;
const STANDALONE_ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;
const EXPANDABLE_ASSIGNMENT_REFERENCE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
const ASSIGNMENT_MUTATING_COMMANDS: ReadonlySet<string> = new Set([
	".", "source", "eval", "unset", "read", "declare", "typeset", "local", "export",
	"for", "select", "getopts", "let", "printf",
]);

function standaloneAssignment(tokens: string[], index: number): { name: string; value: string } | null {
	const next = tokens[index + 1];
	if (next !== undefined && !SHELL_OPERATORS.has(next)) return null;
	const match = STANDALONE_ASSIGNMENT.exec(tokens[index]!);
	return match === null ? null : { name: match[1]!, value: match[2]! };
}

function isLiteralAssignmentValue(value: string): boolean {
	return !/\s/.test(value) && !/[$`*?[\n]/.test(value) && !hasBraceList(value);
}

function expandLiteralAssignments(p: string, assignments: ReadonlyMap<string, string>): string {
	return p.replace(EXPANDABLE_ASSIGNMENT_REFERENCE, (reference, braced: string | undefined, bare: string | undefined) =>
		assignments.get(braced ?? bare!) ?? reference,
	);
}

/** Returns the file path embedded in a `key=@file` / `key@file` item, if any. */
function atFilePath(item: string): string | null {
	const match = /(:=@|=@|==|:=|=|:|@)/.exec(item);
	if (!match) return null;
	const separator = match[1]!;
	if (separator !== "=@" && separator !== ":=@" && separator !== "@") return null;
	const path = item.slice(match.index + separator.length);
	return path || null;
}

export interface ApiEndpointAnalysis {
	/** Token indices that are API endpoints (or variable values feeding one). */
	endpointIndices: Set<number>;
	/** Token index → file path read via an `@file` field or request item. */
	atFilePaths: Map<number, string>;
}

/**
 * Locates the endpoint argument of API clients (`gh api`, `sonar api`,
 * HTTPie/xh) so the workdir guard does not mistake `/repos/o/r` or
 * `/api/ce/activity` for a filesystem path. Variable assignments whose
 * variable is referenced only through an endpoint are exempted too.
 */
export function collectApiEndpointIndices(tokens: string[]): ApiEndpointAnalysis {
	const endpointIndices = new Set<number>();
	const atFilePaths = new Map<number, string>();
	const assignments = new Map<string, number>();
	let i = 0;
	while (i < tokens.length) {
		// Skip leading variable assignments, remembering where their values live.
		while (i < tokens.length) {
			const match = ASSIGNMENT_PREFIX.exec(tokens[i]!);
			if (!match) break;
			if (tokens[i] === `${match[1]}=`) {
				const next = tokens[i + 1];
				if (next !== undefined && !SHELL_OPERATORS.has(next)) {
					assignments.set(match[1]!, i + 1);
					i += 2;
					continue;
				}
				i++;
				continue;
			}
			assignments.set(match[1]!, i);
			i++;
		}
		const command = tokens[i];
		if (command !== undefined && SHELL_OPERATORS.has(command)) {
			i++;
			continue;
		}
		const spec = command === undefined ? undefined : API_CLIENTS.get(command);
		let j = i + 1;
		if (spec && (spec.subcommand === null || tokens[j] === spec.subcommand)) {
			if (spec.subcommand !== null) j++;
			const argsStart = j;
			const positionals: number[] = [];
			for (; j < tokens.length; j++) {
				const token = tokens[j]!;
				if (SHELL_OPERATORS.has(token)) break;
				if (token.startsWith("-") && token !== "-") {
					if (spec.valueFlags.has(token)) {
						const value = tokens[j + 1];
						if (value !== undefined && spec.atFileFlags.has(token)) {
							const path = atFilePath(value);
							if (path !== null) atFilePaths.set(j + 1, path);
						}
						j++;
					}
					continue;
				}
				positionals.push(j);
			}
			let endpointPosition = 0;
			if (spec.method === "required") {
				// Strict form: `<client> api <METHOD> <endpoint>` with nothing in between,
				// so an unknown flag's value is never mistaken for the endpoint.
				const first = positionals[0];
				const strict =
					first === argsStart &&
					positionals[1] === first + 1 &&
					HTTP_METHOD_PATTERN.test(tokens[first]!);
				endpointPosition = strict ? 1 : -1;
			} else if (
				spec.method === "optional" &&
				positionals.length > 1 &&
				HTTP_METHOD_PATTERN.test(tokens[positionals[0]!]!)
			) {
				endpointPosition = 1;
			}
			const endpoint = endpointPosition >= 0 ? positionals[endpointPosition] : undefined;
			if (endpoint !== undefined) {
				const token = tokens[endpoint]!;
				if (!token.includes("$(") && !token.includes("`")) {
					endpointIndices.add(endpoint);
					for (const reference of token.matchAll(VARIABLE_REFERENCE)) {
						const valueIndex = assignments.get(reference[1]!);
						if (valueIndex !== undefined) endpointIndices.add(valueIndex);
					}
				}
				if (spec.atFileItems) {
					for (const index of positionals.slice(endpointPosition + 1)) {
						const path = atFilePath(tokens[index]!);
						if (path !== null) atFilePaths.set(index, path);
					}
				}
			}
		}
		// Advance to the next command segment.
		while (j < tokens.length && !SHELL_OPERATORS.has(tokens[j]!)) j++;
		i = j + 1;
	}
	return { endpointIndices, atFilePaths };
}

const PERFORCE_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"-b",
	"-c",
	"-C",
	"-d",
	"-H",
	"-L",
	"-M",
	"-p",
	"-P",
	"-Q",
	"-r",
	"-u",
	"-v",
	"-x",
	"-z",
]);

const PERFORCE_GLOBAL_BOOLEAN_OPTIONS: ReadonlySet<string> = new Set(["-G", "-V", "-s", "-t", "-a", "-h", "-I"]);

const PERFORCE_REDIRECT_OPERATORS: ReadonlySet<string> = new Set([
	">",
	">>",
	"2>",
	"2>>",
	"&>",
	"&>>",
	"<",
	"<<",
]);

function isPerforceCommandAt(tokens: readonly string[], index: number): boolean {
	if (tokens[index] !== "p4" || isGluedToPrevious(tokens, index) || isGluedToPrevious(tokens, index + 1)) return false;
	if (!isCommandPosition(tokens, index)) return false;
	const before = tokens[index - 1];
	if (before !== undefined && PERFORCE_REDIRECT_OPERATORS.has(before)) return false;
	if (before === "|" && index >= 2 && PERFORCE_REDIRECT_OPERATORS.has(tokens[index - 2]!)) return false;
	if (before === "&" && index >= 2 && PERFORCE_REDIRECT_OPERATORS.has(tokens[index - 2]!)) return false;
	return true;
}

const PERFORCE_DEPOT_SPEC = /^\/\/[A-Za-z0-9 _./@#,%*+=:~-]*$/;

export function collectPerforceDepotSpecIndices(tokens: string[]): Set<number> {
	const indices = new Set<number>();
	if (tokens.some((token) => token.includes("`") || token.includes("$(") || token === "eval")) return indices;
	let inPerforce = false;
	let inGlobalOptions = false;
	let skipNext = false;
	let plain = true;
	let current = new Set<number>();
	const commitCurrent = () => {
		if (plain) for (const index of current) indices.add(index);
		current = new Set<number>();
		plain = true;
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (SHELL_OPERATORS.has(token)) {
			commitCurrent();
			inPerforce = false;
			inGlobalOptions = false;
			skipNext = WRITE_REDIRECT_OPERATORS.has(token) || token === "<";
			continue;
		}
		if (!inPerforce) {
			if (isPerforceCommandAt(tokens, i)) {
				commitCurrent();
				inPerforce = true;
				inGlobalOptions = true;
			}
			continue;
		}
		if (isGluedToPrevious(tokens, i)) {
			if (token.includes("$") || token.includes("{") || token.includes("`")) plain = false;
			continue;
		}
		const { word, end } = joinedWord(tokens, i);
		const wordHasGlue = end > i + 1;
		const wordHasSubstitution = Array.from({ length: end - i }, (_, k) => tokens[i + k]!).some(
			(fragment) => fragment.includes("$") || fragment.includes("{") || fragment.includes("`"),
		);
		if (wordHasSubstitution) {
			plain = false;
			continue;
		}
		if (skipNext) {
			skipNext = false;
			continue;
		}
		if (wordHasGlue && word.startsWith("-")) {
			plain = false;
			continue;
		}
		const attachedGlobalValue =
			inGlobalOptions &&
			token.length > 2 &&
			!token.startsWith("--") &&
			PERFORCE_GLOBAL_VALUE_OPTIONS.has(token.slice(0, 2));
		if (attachedGlobalValue) continue;
		const outputCluster =
			token.startsWith("-") &&
			!token.startsWith("--") &&
			token.length > 2 &&
			!token.includes("=") &&
			/[oO]/.test(token.slice(1));
		if (OUTPUT_OPTION_FLAGS.has(token) || outputCluster) {
			skipNext = true;
			continue;
		}
		if (inGlobalOptions && PERFORCE_GLOBAL_VALUE_OPTIONS.has(token)) {
			skipNext = true;
			continue;
		}
		if (inGlobalOptions && !token.startsWith("-")) {
			inGlobalOptions = false;
			continue;
		}
		if (inGlobalOptions && token.startsWith("-") && !PERFORCE_GLOBAL_BOOLEAN_OPTIONS.has(token) && !token.startsWith("--")) {
			plain = false;
		}
		if (!inGlobalOptions && PERFORCE_DEPOT_SPEC.test(word)) {
			for (let k = i; k < end; k++) current.add(k);
		}
	}
	commitCurrent();
	return indices;
}

export function isWriteTool(toolName: string): boolean {
	if (toolName === "write" || toolName === "edit") return true;
	if (toolName.endsWith("apply_patch")) return true;
	if (READ_ONLY_TOOL_NAMES.has(toolName)) return false;
	return true;
}

function looksLikePath(token: string): boolean {
	if (!token) return false;
	if (SHELL_OPERATORS.has(token)) return false;
	if (token.startsWith("-")) return false;
	if (token === "(" || token === ")" || token === "{}" || token === "." || token === "..") return true;
	if (token.includes("/")) return true;
	if (token.startsWith("~")) return true;
	if (hasBraceList(token)) return true;
	if (token.startsWith("./") || token.startsWith("../")) return true;
	return false;
}

function findPlaceholderCandidates(
	tokens: string[],
	findIndex: number,
): { roots: string[]; placeholderIndices: number[] } {
	let j = findIndex + 1;
	while (j < tokens.length && tokens[j]?.startsWith("-")) j++;
	const skippedLeadingDash = j > findIndex + 1;
	const startPaths: string[] = [];
	while (
		j < tokens.length &&
		!tokens[j]!.startsWith("-") &&
		tokens[j] !== "(" &&
		tokens[j] !== ")" &&
		!isShellOperator(tokens, j)
	) {
		startPaths.push(tokens[j]!);
		j++;
	}
	const roots = startPaths.length === 0 || skippedLeadingDash ? [...startPaths, "."] : startPaths;
	const placeholderIndices: number[] = [];
	for (; j < tokens.length && !isShellOperator(tokens, j); j++) {
		if (!FIND_EXEC_FLAGS.has(tokens[j]!)) continue;
		let end = j + 1;
		while (end < tokens.length && !["\\;", "+", ";"].includes(tokens[end]!)) {
			if (tokens[end] === "{}") placeholderIndices.push(end);
			end++;
		}
		j = end;
	}
	return { roots, placeholderIndices };
}

const XARGS_NON_FILE_DELEGATES: ReadonlySet<string> = new Set([
	"basename",
	"dirname",
	"echo",
	"printf",
	"ps",
]);

const XARGS_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"-a", "--arg-file",
	"-d", "--delimiter",
	"-E", "-e", "--eof",
	"-n", "--max-args",
	"-P", "--max-procs",
	"--process-slot-var",
	"-R", "--max-replace-cmds",
	"-s", "--max-chars",
	"-S", "--slot-size",
]);

function isNonFileXargsPlaceholderDelegation(tokens: string[], xargsIndex: number): boolean {
	let replacement = false;
	for (let j = xargsIndex + 1; j < tokens.length && !SHELL_OPERATORS.has(tokens[j]!); j++) {
		const token = tokens[j]!;
		if (token === "-I{}" || token === "--replace={}") {
			replacement = true;
			continue;
		}
		if (token === "-I" || token === "--replace") {
			if (tokens[j + 1] !== "{}") return false;
			replacement = true;
			j++;
			continue;
		}
		if (token === "--") continue;
		if (token.startsWith("-")) {
			if (XARGS_VALUE_OPTIONS.has(token)) j++;
			continue;
		}
		return replacement && XARGS_NON_FILE_DELEGATES.has(token);
	}
	return false;
}

export function checkPathInsideWorkdir(
	p: string,
	resolveCwd: string,
	boundaryCwd: string,
	access: WorkdirAccess = "read",
): CheckResult {
	if (hasShellVariable(p)) {
		return block(
			`path contains a variable that cannot be resolved statically: ${JSON.stringify(p)}`,
			"unresolved-variable",
		);
	}
	if (hasGlobMagic(p)) {
		return isOutsideCwd(p, resolveCwd, boundaryCwd, access);
	}
	const resolved = resolvePath(p, resolveCwd);
	if (resolved === null) {
		return block(`cannot safely resolve path: ${JSON.stringify(p)}`);
	}
	if (access !== "read" && !p.endsWith("/") && isSystemTempRoot(resolved)) {
		return block(
			`${JSON.stringify(p)} targets the system temp directory root itself — temp files are allowed, writing to the temp root is not`,
		);
	}
	if (isSkillPath(resolved)) {
		if (access !== "read") {
			return block(
				`${JSON.stringify(p)} is inside an installed skills directory (${resolved}) — skills are read-only for the agent`,
			);
		}
		return SAFE;
	}
	return isOutsideCwd(p, resolveCwd, boundaryCwd, access);
}

/** `$TMPDIR` or `${TMPDIR}` (not `$TMPDIR_X` or `${TMPDIR:-x}`). */
const TMPDIR_REFERENCE = /\$(?:TMPDIR\b|\{TMPDIR\})/g;

/** `TMPDIR` written other than as `$TMPDIR`/`${TMPDIR}`: an assignment, `export`, `read`, `for … in`, `unset`, … */
const TMPDIR_MENTION = /(?:^|[^\w${])TMPDIR\b/;

/** Whether the top-level command being analysed may change `TMPDIR` (set per top-level command). */
let tmpdirMayChange = false;

/**
 * Replaces `$TMPDIR`/`${TMPDIR}` in a bash path with the value of `TMPDIR` in the environment, the
 * in-worktree scratch directory an orchestrator sets for its agents. Returns the expanded path, or a
 * block when the value cannot be trusted: unset, not absolute, holding shell syntax, or possibly
 * reassigned by the command itself. Paths of `write`/`edit`/`apply_patch` are literal and never expanded.
 */
function expandTmpdir(p: string): string | CheckResult {
	TMPDIR_REFERENCE.lastIndex = 0;
	if (!TMPDIR_REFERENCE.test(p)) return p;
	if (tmpdirMayChange) {
		return block(`path contains a variable that cannot be resolved statically: ${JSON.stringify(p)} (the command may change TMPDIR)`, "unresolved-variable");
	}
	const value = process.env.TMPDIR;
	if (!value) {
		return block(`path contains a variable that cannot be resolved statically: ${JSON.stringify(p)} (TMPDIR is not set)`, "unresolved-variable");
	}
	if (!isAbsolute(value) || /[$`*?[\n]/.test(value)) {
		return block(`path contains a variable that cannot be resolved statically: ${JSON.stringify(p)} (TMPDIR is not a plain absolute path)`, "unresolved-variable");
	}
	const directory = value.length > 1 ? value.replace(/\/+$/, "") : value;
	return p.replace(TMPDIR_REFERENCE, () => directory);
}

/** `checkPathInsideWorkdir` for a path written in a bash command, with `$TMPDIR` expanded first. */
function checkCommandPath(
	p: string,
	resolveCwd: string,
	boundaryCwd: string,
	access: WorkdirAccess = "read",
): CheckResult {
	if (hasBraceList(p) && !hasShellVariable(p.replace(TMPDIR_REFERENCE, ""))) {
		return checkBraceExpansions(p, (expansion) => checkCommandPath(expansion, resolveCwd, boundaryCwd, access));
	}
	const expanded = expandTmpdir(p);
	if (typeof expanded !== "string") return expanded;
	const result = checkPathInsideWorkdir(expanded, resolveCwd, boundaryCwd, access);
	if (result.dangerous && expanded !== p) {
		return block(`${JSON.stringify(p)} expands to ${JSON.stringify(expanded)} (TMPDIR=${process.env.TMPDIR}) — ${result.reason}`);
	}
	return result;
}

interface AttachedPathOptionSpec {
	options: ReadonlyMap<string, WorkdirAccess>;
	flags?: string;
	directories?: string;
	subcommand?: string;
	globalOnly?: boolean;
	archiveModes?: boolean;
}

const COMPILER_ATTACHED_OPTIONS: ReadonlyMap<string, WorkdirAccess> = new Map([["o", "redirect"]]);

const TARGET_DIRECTORY_ATTACHED_OPTIONS: ReadonlyMap<string, WorkdirAccess> = new Map([["t", "write"]]);

const ATTACHED_PATH_OPTIONS: ReadonlyMap<string, AttachedPathOptionSpec> = new Map([
	["curl", { options: new Map([["o", "redirect"], ["T", "read"]]), flags: "012346#BGIJLMNORSVZafgijklnpqsv" }],
	["wget", { options: new Map([["O", "redirect"], ["P", "write"]]), flags: "46EFHKLNSVbcdhkmpqrvx", directories: "P" }],
	["sort", { options: new Map([["o", "redirect"], ["T", "write"]]), flags: "CMRVbcdfghimnrsuz", directories: "T" }],
	["patch", { options: new Map([["o", "redirect"], ["d", "write"]]), flags: "ENRTZbceflnstuv", directories: "d" }],
	["gcc", { options: COMPILER_ATTACHED_OPTIONS }],
	["cc", { options: COMPILER_ATTACHED_OPTIONS }],
	["clang", { options: COMPILER_ATTACHED_OPTIONS }],
	["g++", { options: COMPILER_ATTACHED_OPTIONS }],
	["ld", { options: COMPILER_ATTACHED_OPTIONS }],
	["go", { options: COMPILER_ATTACHED_OPTIONS, subcommand: "build" }],
	["cp", { options: TARGET_DIRECTORY_ATTACHED_OPTIONS, flags: "HLNPRTXZabcdfilnprsuvx", directories: "t" }],
	["mv", { options: TARGET_DIRECTORY_ATTACHED_OPTIONS, flags: "TZbfhinuv", directories: "t" }],
	["install", { options: TARGET_DIRECTORY_ATTACHED_OPTIONS, flags: "CDTZbcdpsv", directories: "t" }],
	["ln", { options: TARGET_DIRECTORY_ATTACHED_OPTIONS, flags: "FLPTbdfhinrsvw", directories: "t" }],
	["unzip", { options: new Map([["d", "write"]]), flags: "CKLMVWX:abfjlnopqtuvz", directories: "d" }],
	["grep", { options: new Map([["f", "read"]]), flags: "0123456789EFGHILPRTUVZabchilnoqrsuvwxyz" }],
	["awk", { options: new Map([["f", "read"]]) }],
	["make", { options: new Map([["f", "read"]]), flags: "BLRSbdeiknpqrstvw" }],
	["xargs", { options: new Map([["a", "read"]]), flags: "0oprtx" }],
	["p4", { options: new Map([["x", "read"], ["d", "read"]]), flags: "GIVahst", globalOnly: true }],
	["tar", { options: new Map([["f", "read"], ["C", "write"]]), flags: "ABGJMOPRSUWZacdhijklmnoprtuvwxz", directories: "C", archiveModes: true }],
]);

const TAR_ARCHIVE_LETTERS = /[cruA]/;
const TAR_ARCHIVE_LONG_OPTIONS: ReadonlySet<string> = new Set([
	"--create", "--append", "--update", "--concatenate", "--catenate",
]);

const TAR_EXTRACT_LETTERS = /[x]/;
const TAR_EXTRACT_LONG_OPTIONS: ReadonlySet<string> = new Set(["--extract", "--get"]);

function tarExtracts(tokens: readonly string[], head: number): boolean {
	let firstOperandSeen = false;
	for (let j = head + 1; j < tokens.length; j++) {
		const token = tokens[j]!;
		const skipped = redirectSkip(tokens, j);
		if (skipped !== null) {
			j = skipped - 1;
			continue;
		}
		if (COMMAND_SEPARATORS.has(token)) break;
		if (TAR_EXTRACT_LONG_OPTIONS.has(token)) return true;
		const letters = /^-([A-Za-z]*)/.exec(token)?.[1];
		if (letters !== undefined && TAR_EXTRACT_LETTERS.test(letters)) return true;
		if (!firstOperandSeen && !token.startsWith("-") && /^[A-Za-z]+$/.test(token) && TAR_EXTRACT_LETTERS.test(token)) return true;
		if (!token.startsWith("-")) firstOperandSeen = true;
	}
	return false;
}

function unzipExtracts(tokens: readonly string[], head: number): boolean {
	let sawNonListing = false;
	for (let j = head + 1; j < tokens.length; j++) {
		const token = tokens[j]!;
		if (COMMAND_SEPARATORS.has(token)) break;
		if (token.startsWith("--")) continue;
		const letters = /^-([A-Za-z]*)/.exec(token)?.[1];
		if (letters !== undefined && /[lvt]/.test(letters)) return false;
		if (letters !== undefined && /[oxp]/.test(letters)) sawNonListing = true;
		else if (!token.startsWith("-")) sawNonListing = true;
	}
	return sawNonListing;
}

function tarExtractDirectoryAccess(tokens: readonly string[], head: number, access: WorkdirAccess): WorkdirAccess {
	if (!tarExtracts(tokens, head)) return "read";
	return access;
}

function unzipExtractDirectoryAccess(tokens: readonly string[], head: number, access: WorkdirAccess): WorkdirAccess {
	if (!unzipExtracts(tokens, head)) return "read";
	return access;
}

const HOME_REFERENCE = /^\$(?:HOME\b|\{HOME\})/;

function attachedValueNeedsCheck(value: string): boolean {
	return attachedValueIsPathLike(value) || (hasShellVariable(value) && (value.includes("/") || HOME_REFERENCE.test(value)));
}

function attachedValueIsPathLike(value: string): boolean {
	return value.startsWith("/") || value.startsWith("~") || value.startsWith("..") || /(?:^|\/)\.\.(?:\/|$)/.test(value);
}

function tarCreatesArchive(tokens: readonly string[], head: number): boolean {
	for (let j = head + 1; j < tokens.length; j++) {
		const token = tokens[j]!;
		if (COMMAND_SEPARATORS.has(token)) break;
		if (TAR_ARCHIVE_LONG_OPTIONS.has(token)) return true;
		const letters = /^-([A-Za-z]*)/.exec(token)?.[1];
		if (letters !== undefined && TAR_ARCHIVE_LETTERS.test(letters)) return true;
	}
	return false;
}

function clusterPathOption(tokens: readonly string[], index: number, xargsDelegate = false): {
	position: number;
	goOption: boolean;
	access: WorkdirAccess;
	directory: boolean;
} | null {
	if (isGluedToPrevious(tokens, index)) return null;
	const token = tokens[index]!;
	if (!token.startsWith("-") || token.startsWith("--")) return null;
	const head = commandHeadAt(tokens, index, xargsDelegate && simpleCommandStart(tokens, index) === 0);
	if (head === null) return null;
	const spec = ATTACHED_PATH_OPTIONS.get(head.word);
	if (spec === undefined) return null;
	if (spec.subcommand !== undefined && tokens[head.index + 1] !== spec.subcommand) return null;
	if (spec.globalOnly) {
		for (let k = head.index + 1; k < index; k++) {
			if (PERFORCE_GLOBAL_VALUE_OPTIONS.has(tokens[k]!)) k++;
			else if (!tokens[k]!.startsWith("-")) return null;
		}
	}
	let position = 1;
	while (position < token.length && !spec.options.has(token[position]!) && spec.flags?.includes(token[position]!)) position++;
	const option = token[position];
	const access = option === undefined ? undefined : spec.options.get(option);
	if (option === undefined || access === undefined) return null;
	const archiveMode = spec.archiveModes === true && tarCreatesArchive(tokens, head.index);
	return {
		position,
		goOption: head.word === "go",
		access: archiveMode ? "redirect" : head.word === "tar" && option === "C" ? tarExtractDirectoryAccess(tokens, head.index, access) : head.word === "unzip" && option === "d" ? unzipExtractDirectoryAccess(tokens, head.index, access) : access,
		directory: spec.directories?.includes(option) === true,
	};
}

function attachedPathOptionVerdict(tokens: readonly string[], index: number): { value: string; access: WorkdirAccess; directory: boolean } | null {
	const cluster = clusterPathOption(tokens, index);
	if (cluster === null) return null;
	const attached = tokens[index]!.slice(cluster.position + 1);
	const value = cluster.goOption ? attached.replace(/^=/, "") : attached;
	if (value === "") return null;
	return { value, access: cluster.access, directory: cluster.directory };
}

function separateWordPathOption(tokens: readonly string[], index: number, xargsDelegate: boolean): { access: WorkdirAccess; directory: boolean } | null {
	const cluster = clusterPathOption(tokens, index, xargsDelegate);
	if (cluster === null) return null;
	if (tokens[index]!.slice(cluster.position + 1) !== "") return null;
	const next = tokens[index + 1];
	if (next === undefined || SHELL_OPERATORS.has(next)) return null;
	return { access: cluster.access, directory: cluster.directory };
}

function wordAt(tokens: readonly string[], index: number): string {
	return joinedWord(tokens, index).word;
}

const REDIRECT_OPERATORS: ReadonlySet<string> = new Set([...SHELL_OPERATORS].filter((op) => !["|", ";", "&&", "||", "&", "(", ")"].includes(op)));

function redirectSkip(tokens: readonly string[], index: number): number | null {
	const token = tokens[index]!;
	if (token === "&") {
		const next = tokens[index + 1];
		if (next === ">" || next === ">>") {
			const target = tokens[index + 2];
			if (target === undefined || COMMAND_SEPARATORS.has(target)) return null;
			return index + 3;
		}
		return null;
	}
	if (!REDIRECT_OPERATORS.has(token)) return null;
	const target = tokens[index + 1];
	if (target === undefined) return null;
	if (target === "&") {
		const again = tokens[index + 2];
		if (again === undefined) return null;
		return index + 3;
	}
	if (COMMAND_SEPARATORS.has(target)) return null;
	return index + 2;
}

function addPerlOperands(tokens: readonly string[], head: number, writeTargets: Set<number>): void {
	let inPlace = false;
	let programSeen = false;
	let optionsEnded = false;
	let positionalsDone = false;
	const files: number[] = [];
	let j = head + 1;
	while (j < tokens.length) {
		const token = tokens[j]!;
		const skipped = redirectSkip(tokens, j);
		if (skipped !== null) {
			j = skipped;
			continue;
		}
		if (COMMAND_SEPARATORS.has(token) && isShellOperator(tokens, j)) break;
		if (SHELL_OPERATORS.has(token)) break;
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			j++;
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			const letters = token.slice(1);
			let consumedNext = false;
			for (let k = 0; k < letters.length; k++) {
				const letter = letters[k]!;
				if (/[eE]/.test(letter)) programSeen = true;
				if (letter === "i") {
					inPlace = true;
					if (k + 1 < letters.length) {
						const rest = letters.slice(k + 1);
						if (rest === "") break;
						if (/^[0-9]+$/.test(rest)) { k = letters.length; break; }
						break;
					}
					break;
				}
				if (!PERL_VALUE_LETTERS.has(letter)) continue;
				if (letter === "l") {
					const rest = letters.slice(k + 1);
					const numeric = /^[0-7]*/.exec(rest)![0];
					k += numeric.length;
					continue;
				}
				if (letter === "0") {
					const rest = letters.slice(k + 1);
					const numeric = /^(?:x[0-9a-fA-F]*|[0-7]*)/.exec(rest)![0];
					k += numeric.length;
					continue;
				}
				if (PERL_OPTIONAL_VALUE_LETTERS.has(letter)) {
					if (k + 1 < letters.length) break;
					continue;
				}
				if (k + 1 >= letters.length) consumedNext = true;
				break;
			}
			j += consumedNext ? 2 : 1;
			continue;
		}
		if (!optionsEnded && !programSeen && !positionalsDone) {
			positionalsDone = true;
			programSeen = true;
			j++;
			continue;
		}
		positionalsDone = true;
		files.push(j);
		j = joinedWord(tokens, j).end;
	}
	if (inPlace) for (const index of files) writeTargets.add(index);
}

function commandOperandIndices(
	tokens: readonly string[],
	head: number,
	command: string,
): { positionals: number[]; values: Map<number, string> } {
	const positionals: number[] = [];
	const values = new Map<number, string>();
	let optionsEnded = false;
	let j = head + 1;
	while (j < tokens.length) {
		const token = tokens[j]!;
		const skipped = redirectSkip(tokens, j);
		if (skipped !== null) {
			j = skipped;
			continue;
		}
		if (COMMAND_SEPARATORS.has(token) && isShellOperator(tokens, j)) break;
		if (SHELL_OPERATORS.has(token)) break;
		const { word, end } = joinedWord(tokens, j);
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			j = end;
			continue;
		}
		if (!optionsEnded && command === "tar" && token.startsWith("--directory=")) {
			values.set(j, word.slice("--directory=".length));
			j = end;
			continue;
		}
		if (!optionsEnded && token.startsWith("--")) {
			const eq = token.indexOf("=");
			const name = eq > 0 ? token.slice(0, eq) : token;
			if (eq > 0) values.set(j, word.slice(eq + 1));
			else if (command === "tar" && name === "--directory" && j + 1 < tokens.length && !SHELL_OPERATORS.has(tokens[j + 1]!)) {
				values.set(j + 1, wordAt(tokens, j + 1));
				j = joinedWord(tokens, j + 1).end;
				continue;
			}
			else if ((command === "patch" && PATCH_VALUE_OPTIONS.has(name)) || (command === "rsync" && RSYNC_VALUE_OPTIONS.has(name))) {
				if (j + 1 < tokens.length && !SHELL_OPERATORS.has(tokens[j + 1]!)) j++;
			}
			j = end;
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			if (command === "tar" && /^-[A-Za-z]*C/.test(token)) {
				const pos = token.indexOf("C");
				const attached = word.slice(pos + 1);
				if (attached !== "") values.set(j, attached);
				else if (j + 1 < tokens.length && !SHELL_OPERATORS.has(tokens[j + 1]!)) values.set(j + 1, wordAt(tokens, j + 1));
				j = end;
				continue;
			}
			if (command === "unzip" && /^-[A-Za-z]*d/.test(token)) {
				const pos = token.indexOf("d");
				const attached = word.slice(pos + 1);
				if (attached !== "") values.set(j, attached);
				else if (j + 1 < tokens.length && !SHELL_OPERATORS.has(tokens[j + 1]!)) values.set(j + 1, wordAt(tokens, j + 1));
				j = end;
				continue;
			}
			if (command === "patch") {
				const letters = token.slice(1);
				let consumed = false;
				for (let k = 0; k < letters.length; k++) {
					const letter = letters[k]!;
					if ("iodpFCUr".includes(letter)) {
						if (k + 1 >= letters.length) consumed = true;
						break;
					}
					if (!"ENRTZbceflnstuv".includes(letter)) continue;
				}
				j = terminalEndForValue(tokens, j, end, consumed);
				continue;
			}
			if (command === "rsync") {
				const letters = token.slice(1);
				let consumed = false;
				for (let k = 0; k < letters.length; k++) {
					const letter = letters[k]!;
					if ("eT".includes(letter)) {
						if (k + 1 >= letters.length) consumed = true;
						break;
					}
					if (!"abcdefghijklmnopqrstuvwxzACDEFGHIJKLMNOOPQRSTUVWXY".includes(letter)) continue;
				}
				j = terminalEndForValue(tokens, j, end, consumed);
				continue;
			}
			j = end;
			continue;
		}
		positionals.push(j);
		j = end;
	}
	return { positionals, values };
}

function terminalEndForValue(tokens: readonly string[], index: number, end: number, consumed: boolean): number {
	if (!consumed) return end;
	const next = index + 1;
	if (next < tokens.length && !SHELL_OPERATORS.has(tokens[next]!)) return joinedWord(tokens, next).end;
	return end;
}

function addPositionals(
	tokens: string[],
	start: number,
	indices: Set<number>,
	mode: "all" | "last",
): void {
	let last = -1;
	for (let j = start; j < tokens.length; j++) {
		const arg = tokens[j];
		if (!arg || SHELL_OPERATORS.has(arg)) break;
		if (arg.startsWith("-")) continue;
		if (mode === "all") indices.add(j);
		else last = j;
	}
	if (mode === "last" && last >= 0) indices.add(last);
}

function collectWriteTargetIndices(tokens: string[], xargsDelegate: boolean): {
	writeTargets: Set<number>;
	redirectTargets: Set<number>;
	outputOptionTargets: Set<number>;
	clusterOptionTargets: Map<number, { access: WorkdirAccess; directory: boolean }>;
	assignedValues: Map<number, { value: string; access: WorkdirAccess; directory: boolean }>;
} {
	const writeTargets = new Set<number>();
	const redirectTargets = new Set<number>();
	const outputOptionTargets = new Set<number>();
	const clusterOptionTargets = new Map<number, { access: WorkdirAccess; directory: boolean }>();
	const assignedValues = new Map<number, { value: string; access: WorkdirAccess; directory: boolean }>();

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;

		if (WRITE_REDIRECT_OPERATORS.has(token)) {
			const next = tokens[i + 1];
			if (next && !SHELL_OPERATORS.has(next)) {
				writeTargets.add(i + 1);
				redirectTargets.add(i + 1);
			}
			continue;
		}

		if (OUTPUT_OPTION_FLAGS.has(token)) {
			const next = tokens[i + 1];
			if (next && !SHELL_OPERATORS.has(next)) outputOptionTargets.add(i + 1);
			continue;
		}

		const separate = separateWordPathOption(tokens, i, xargsDelegate);
		if (separate !== null && !clusterOptionTargets.has(i + 1)) clusterOptionTargets.set(i + 1, separate);

		if (PATH_SENSITIVE_COMMANDS.has(token)) {
			addPositionals(tokens, i + 1, writeTargets, "all");
			continue;
		}

		const head = commandHeadAt(tokens, i, xargsDelegate);
		const isHead = head?.index === i;
		if (isHead && WRITE_OPERAND_COMMANDS.has(head.word)) {
			const { positionals } = commandOperandIndices(tokens, i, head.word);
			for (const index of positionals) writeTargets.add(index);
			continue;
		}
		if (isHead && head.word === "perl") {
			addPerlOperands(tokens, i, writeTargets);
			continue;
		}
		if (isHead && head.word === "rsync") {
			const { positionals } = commandOperandIndices(tokens, i, "rsync");
			const last = positionals[positionals.length - 1];
			if (last !== undefined) writeTargets.add(last);
			continue;
		}
		if (isHead && head.word === "patch") {
			const { positionals } = commandOperandIndices(tokens, i, "patch");
			for (const index of positionals) writeTargets.add(index);
			continue;
		}
		if (isHead && head.word === "tar") {
			const { values } = commandOperandIndices(tokens, i, "tar");
			const access = tarExtracts(tokens, i) ? "write" : "read";
			for (const [index, value] of values) assignedValues.set(index, { value, access, directory: true });
			continue;
		}
		if (isHead && head.word === "unzip") {
			const { values } = commandOperandIndices(tokens, i, "unzip");
			const access = unzipExtracts(tokens, i) ? "write" : "read";
			for (const [index, value] of values) assignedValues.set(index, { value, access, directory: true });
			continue;
		}

		if (token === "dd") {
			for (let j = i + 1; j < tokens.length; j++) {
				const arg = tokens[j]!;
				if (SHELL_OPERATORS.has(arg)) break;
				if (arg.startsWith("of=")) writeTargets.add(j);
			}
			continue;
		}

		if (WRITE_TARGET_ALL_ARGS_COMMANDS.has(token)) {
			addPositionals(tokens, i + 1, writeTargets, "all");
			continue;
		}

		if (WRITE_TARGET_LAST_ARG_COMMANDS.has(token)) {
			addPositionals(tokens, i + 1, writeTargets, "last");
			continue;
		}
	}

	return { writeTargets, redirectTargets, outputOptionTargets, clusterOptionTargets, assignedValues };
}

/** The program text of a token, without an attached option prefix (`--eval=`, `-e`). */
function programText(token: string): string {
	const long = /^--[A-Za-z-]+=/.exec(token);
	if (long) return token.slice(long[0].length);
	const short = /^-[A-Za-z]*[A-Za-z]/.exec(token);
	if (token.startsWith("-") && short) return token.slice(short[0].length);
	return token;
}

/** A well-formed HTML/XML tag: the name is followed by whitespace, `>` or `/>`, so `</etc/passwd>` is not one. */
const MARKUP_TAG = /<\/?[A-Za-z][\w:-]*(?:\s[^<>]*)?\/?>/g;

/**
 * Replaces each well-formed tag by its attribute values (names and quotes
 * removed), so `<script src="a.js"></script>` becomes ` a.js  ` and its
 * closing tag is not read as a redirect from `/script`. Everything outside
 * tags, and every attribute value, stays visible to the normal analysis.
 */
function neutraliseMarkup(literal: string): string {
	return literal.replace(MARKUP_TAG, (tag) => {
		const attrs = tag.replace(/^<\/?[A-Za-z][\w:-]*/, "").replace(/\/?>$/, "");
		return ` ${attrs.replace(/[\w:-]+=/g, " ").replace(/["']/g, " ")} `;
	});
}

const LITERAL_FILE_COMMANDS: ReadonlySet<string> = new Set(["mv", "cp", "ln", "dd", "tee", "truncate", "scp", "umount", "mkfs", "srm", "trash"]);

/**
 * Checks one string literal of an inline program: literals holding a shell
 * command line (whitespace and a `/`) are analyzed as commands, other
 * path-like literals as paths. URLs are skipped.
 */
function checkProgramLiteral(literal: string, cwd: string, boundaryCwd: string, depth: number): CheckResult {
	if (literal.includes("://")) return SAFE;
	literal = neutraliseMarkup(literal);
	if (/\s/.test(literal) && literal.includes("/")) {
		if (hasLoneSlashBetween(literal) && !startsWithKnownCommand(literal) && !LITERAL_FILE_COMMANDS.has(leadingWord(literal) ?? "") && !hasLoneSlashStructure(literal)) {
			const filtered = literal.split(/\s+/).filter((part) => part !== "/").join(" ");
			return checkCommandWorkdir(filtered, cwd, depth + 1, false);
		}
		return checkCommandWorkdir(literal, cwd, depth + 1, false);
	}
	if (looksLikePath(literal)) return checkPathInsideWorkdir(literal, cwd, boundaryCwd, "read");
	return SAFE;
}

const UNCERTAIN_CD_HINT =
	' (a preceding "cd" is not certain to take effect, so the path is also resolved from the directory before it — chain the commands with "&&")';

/** `CDPATH=…` or `CDPATH+=…`, alone or after `export`/`declare`. */
const CDPATH_ASSIGNMENT = /^CDPATH\+?=/;

const SQL_COMMENT_MARKERS = /\/\*|\*\//g;
const GLUED_SQL_OPTION = /^--?[A-Za-z][\w-]*=?$/;

function blankSqlCommentMarkers(sql: string, client: string): string {
	const keepMarkers =
		!/\s/.test(sql) ||
		sql.lastIndexOf("*/") <= sql.lastIndexOf("/*") + 1 ||
		sql.includes("\\") ||
		(client === "psql" && /\bprogram\b/i.test(sql)) ||
		(client === "sqlite3" && /^\s*\.|\bedit\b/im.test(sql)) ||
		(client === "mysql" && /\b(?:system|source|tee|pager|edit|delimiter)\b/i.test(sql));
	return keepMarkers ? sql : sql.replace(SQL_COMMENT_MARKERS, " ");
}

function isWholeSqlWord(tokens: string[], i: number): boolean {
	if (isGluedToPrevious(tokens, i + 1)) return false;
	const previous = tokens[i - 1] ?? "";
	return !isGluedToPrevious(tokens, i) || GLUED_SQL_OPTION.test(previous) || previous === "<";
}

const TEXT_COMMANDS: ReadonlySet<string> = new Set(["echo", "printf"]);

const TEXT_OPTION_FLAGS: ReadonlySet<string> = new Set([
	"--title", "-t",
	"--body", "-b",
	"--notes", "-n",
	"--message", "-m",
	"--comment", "-c",
	"--description", "-d",
]);

const GH_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"pr",
	"issue",
	"release",
	"repo",
	"label",
]);

const COMMAND_WORD_PREFIXES: ReadonlySet<string> = new Set([
	"builtin",
	"command",
	"eval",
	"exec",
	"then",
	"do",
	"else",
	"elif",
	"if",
	"while",
	"until",
	"{",
	"!",
]);

function isSimpleCommandSeparator(tokens: readonly string[], index: number): boolean {
	if (!COMMAND_SEPARATORS.has(tokens[index]!) || !isShellOperator(tokens, index)) return false;
	if (tokens[index] === "&") {
		const previous = tokens[index - 1];
		if (previous === ">" || previous === ">>" || previous === "<" || previous === "<<" || previous === "2>" || previous === "2>>") return false;
		if (tokens[index + 1] === ">" || tokens[index + 1] === ">>") return false;
	}
	return true;
}

function simpleCommandStart(tokens: readonly string[], index: number): number {
	let start = index;
	while (start > 0 && !isSimpleCommandSeparator(tokens, start - 1) && tokens[start - 1] !== ">" && tokens[start - 1] !== ">>") start--;
	return start;
}

function simpleCommandEnd(tokens: readonly string[], index: number): number {
	let end = index;
	while (end < tokens.length && !isSimpleCommandSeparator(tokens, end)) end++;
	return end;
}

function commandWordOf(tokens: readonly string[], start: number, end: number): number {
	let j = start;
	while (j < end) {
		const word = tokens[j]!;
		if (ASSIGNMENT_PREFIX.test(word)) {
			j = joinedWord(tokens, j).end;
			continue;
		}
		if (COMMAND_WORD_PREFIXES.has(word) || WRAPPER_COMMANDS.has(word)) {
			j++;
			continue;
		}
		break;
	}
	return j;
}

interface WrapperArgumentSpec {
	shortValueLetters: string;
	longValueOptions: ReadonlySet<string>;
	durationBeforeCommand: boolean;
}

const WRAPPER_DURATION = /^[0-9]*\.?[0-9]+[smhd]?$/;

const SUDO_LONG_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--user", "--group", "--host", "--prompt", "--close-from", "--role", "--type",
	"--command-timeout", "--other-user", "--chdir", "--chroot", "--auth-type",
]);

const WRAPPER_ARGUMENT_SPECS: ReadonlyMap<string, WrapperArgumentSpec> = new Map([
	["sudo", { shortValueLetters: "augChDpRrtTU", longValueOptions: SUDO_LONG_VALUE_OPTIONS, durationBeforeCommand: false }],
	["env", { shortValueLetters: "uCP", longValueOptions: new Set(["--unset", "--chdir"]), durationBeforeCommand: false }],
	["timeout", { shortValueLetters: "sk", longValueOptions: new Set(["--signal", "--kill-after"]), durationBeforeCommand: true }],
	["nice", { shortValueLetters: "n", longValueOptions: new Set(["--adjustment"]), durationBeforeCommand: false }],
	["nohup", { shortValueLetters: "", longValueOptions: new Set<string>(), durationBeforeCommand: false }],
	["ionice", { shortValueLetters: "cnpPu", longValueOptions: new Set(["--class", "--classdata", "--pid", "--pgid", "--uid"]), durationBeforeCommand: false }],
	["time", { shortValueLetters: "fo", longValueOptions: new Set(["--format", "--output"]), durationBeforeCommand: false }],
]);

function shortOptionConsumesNext(token: string, valueLetters: string): boolean {
	const characters = token.slice(1).split("");
	for (let index = 0; index < characters.length; index++) {
		if (valueLetters.includes(characters[index]!)) return index === characters.length - 1;
	}
	return false;
}

const XARGS_COMMAND_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	...XARGS_VALUE_OPTIONS,
	"-I", "-L",
]);
const XARGS_COMMAND_VALUE_LONG: ReadonlySet<string> = new Set(
	[...XARGS_COMMAND_VALUE_OPTIONS].filter((option) => option.startsWith("--")),
);
const XARGS_COMMAND_VALUE_SHORT = [...XARGS_COMMAND_VALUE_OPTIONS]
	.filter((option) => /^-[A-Za-z]$/.test(option))
	.map((option) => option[1]!)
	.join("");

function xargsCommandIndex(tokens: readonly string[], start: number, end: number): number {
	let cursor = start;
	let optionsEnded = false;
	while (cursor < end) {
		const token = tokens[cursor]!;
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			cursor++;
			continue;
		}
		if (!optionsEnded && token.startsWith("--")) {
			cursor += !token.includes("=") && XARGS_COMMAND_VALUE_LONG.has(token) ? 2 : 1;
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			cursor += shortOptionConsumesNext(token, XARGS_COMMAND_VALUE_SHORT) ? 2 : 1;
			continue;
		}
		return cursor;
	}
	return -1;
}

const SED_COMMAND_NAMES: ReadonlySet<string> = new Set(["sed", "gsed"]);

function isFindExecTerminator(token: string): boolean {
	return token === ";" || token === "\\;" || token === "+";
}

interface CommandHead {
	word: string;
	index: number;
	end: number;
	implicitFiles: boolean;
}

function commandHeadAt(tokens: readonly string[], target: number, xargsDelegate = false, acrossFindTerminators = false): CommandHead | null {
	let position = simpleCommandStart(tokens, target);
	while (acrossFindTerminators && position > 1 && tokens[position - 1] === ";" && tokens[position]!.startsWith("-")) {
		position = simpleCommandStart(tokens, position - 2);
	}
	let implicitFiles = xargsDelegate;
	let findEnd: number | null = null;
	if (xargsDelegate) {
		const optionsEnd = xargsCommandIndex(tokens, 0, target + 1);
		if (optionsEnd < 0 || optionsEnd >= target + 1) return null;
		position = optionsEnd;
	}
	const head = (word: string, index: number): CommandHead => ({
		word,
		index,
		end: findEnd ?? simpleCommandEnd(tokens, target),
		implicitFiles,
	});
	while (position <= target) {
		const token = tokens[position];
		if (token === undefined) return null;
		if (ASSIGNMENT_PREFIX.test(token)) {
			position = joinedWord(tokens, position).end;
			continue;
		}
		if (WRAPPER_ARGUMENT_SPECS.has(token)) {
			const spec = WRAPPER_ARGUMENT_SPECS.get(token)!;
			let cursor = position + 1;
			let optionsEnded = false;
			while (cursor <= target) {
				const option = tokens[cursor]!;
				if (ASSIGNMENT_PREFIX.test(option)) {
					cursor = joinedWord(tokens, cursor).end;
					continue;
				}
				if (!optionsEnded && option === "--") {
					optionsEnded = true;
					cursor++;
					continue;
				}
				if (!optionsEnded && option.startsWith("--")) {
					cursor += !option.includes("=") && spec.longValueOptions.has(option) ? 2 : 1;
					continue;
				}
				if (!optionsEnded && option.startsWith("-")) {
					cursor += shortOptionConsumesNext(option, spec.shortValueLetters) ? 2 : 1;
					continue;
				}
				if (spec.durationBeforeCommand && WRAPPER_DURATION.test(option)) {
					cursor++;
					continue;
				}
				break;
			}
			if (cursor > target) return head(token, position);
			position = cursor;
			continue;
		}
		if (COMMAND_WORD_PREFIXES.has(token)) {
			position++;
			continue;
		}
		if (DELEGATION_COMMANDS.has(token)) {
			const cursor = xargsCommandIndex(tokens, position + 1, target + 1);
			if (token === "xargs") implicitFiles = true;
			if (cursor < 0 || cursor >= target + 1) return head(token, position);
			position = cursor;
			continue;
		}
		if (token === "find") {
			let activeStart = -1;
			for (let k = position + 1; k < target; k++) {
				const findToken = tokens[k]!;
				if (FIND_EXEC_FLAGS.has(findToken)) activeStart = k + 1;
				else if (isFindExecTerminator(findToken)) activeStart = -1;
			}
			if (activeStart < 0 || activeStart > target) return head("find", position);
			let end = activeStart;
			while (end < tokens.length && !isFindExecTerminator(tokens[end]!)) end++;
			findEnd = end;
			for (let k = activeStart; k < end; k++) {
				if (tokens[k] === "{}") implicitFiles = true;
			}
			position = activeStart;
			continue;
		}
		return head(token, position);
	}
	return null;
}

const DD_READ_DEVICES: ReadonlySet<string> = new Set([
	"/dev/zero",
	"/dev/urandom",
	"/dev/random",
	"/dev/null",
	"/dev/stdin",
]);

const COMMAND_SUBSTITUTION_START = /\$\(|`|[<>]\(/;

function collectDdInputTargets(tokens: readonly string[], xargsDelegate: boolean): Map<number, { value: string; end: number }> {
	const targets = new Map<number, { value: string; end: number }>();
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i] !== "dd") continue;
		const head = commandHeadAt(tokens, i, xargsDelegate);
		if (head?.index !== i || head.word !== "dd") continue;
		for (let j = i + 1; j < head.end;) {
			const operand = joinedWord(tokens, j);
			if (operand.word.startsWith("if=")) {
				targets.set(j, { value: operand.word.slice("if=".length), end: operand.end });
			}
			j = operand.end;
		}
	}
	return targets;
}

const SHELL_BUILTIN_COMMANDS: ReadonlySet<string> = new Set([
	"cd", "pushd", "popd", "dirs",
	"echo", "printf",
	"test", "[", "true", "false",
	"pwd", "export", "local", "declare", "typeset", "readonly",
	"unset", "shift", "set", "umask", "ulimit",
	"alias", "unalias", "type", "hash", "help",
	"bg", "fg", "jobs", "kill", "wait",
	"read", "getopts", "let", "return", "exit", "break", "continue",
	"source", ".",
	"eval", "exec", "trap",
	"history", "fc",
	"command", "builtin",
	"for", "while", "until", "if", "then", "else", "elif", "fi", "do", "case", "esac", "select", "time",
]);

const DIRECTORY_COMMANDS: ReadonlySet<string> = new Set([
	"ls", "dir", "tree", "du", "df", "stat", "file", "tar", "zip",
	"rsync", "make", "chown", "chgrp", "chmod", "mount", "open", "code",
]);

const COMMAND_RUNNERS: ReadonlySet<string> = new Set(["doas", "busybox", "chroot"]);

function isKnownCommandWord(word: string): boolean {
	return (
		COMMAND_RUNNERS.has(word) ||
		DIRECTORY_COMMANDS.has(word) ||
		FILE_READING_COMMANDS.has(word) ||
		PATH_SENSITIVE_COMMANDS.has(word) ||
		SHELL_COMMANDS.has(word) ||
		SHELL_BUILTIN_COMMANDS.has(word) ||
		HEREDOC_EXECUTOR_COMMANDS.has(word) ||
		QUOTED_COMMAND_WRAPPERS.has(word) ||
		DELEGATION_COMMANDS.has(word) ||
		WRAPPER_COMMANDS.has(word) ||
		STRING_EXECUTOR_COMMANDS.has(word) ||
		POWER_COMMANDS.has(word) ||
		SQL_CLIENT_COMMANDS.has(word) ||
		TEXT_COMMANDS.has(word) ||
		isClassifiedToolCommand(word) ||
		interpreterLanguage(word) !== null
	);
}

function hasLineShell(tokens: readonly string[]): boolean {
	return tokens.some((token, k) => {
		if (SHELL_COMMANDS.has(token) || token === "eval" || token === "source") return true;
		if (token !== ".") return false;
		const start = simpleCommandStart(tokens, k);
		return commandWordOf(tokens, start, tokens.length) === k;
	});
}

const LINE_CONTROL_WORDS: ReadonlySet<string> = new Set(["alias", "unalias", "function"]);

function hasLineControlWord(tokens: readonly string[]): boolean {
	return tokens.some((token) => LINE_CONTROL_WORDS.has(token));
}

function hasFunctionDefinition(tokens: readonly string[]): boolean {
	for (let k = 0; k + 1 < tokens.length; k++) {
		if (tokens[k] === "(" && tokens[k + 1] === ")") return true;
	}
	return false;
}

function isRedirectTarget(tokens: readonly string[], index: number): boolean {
	const previous = tokens[index - 1];
	return previous !== undefined && (WRITE_REDIRECT_OPERATORS.has(previous) || previous === "<" || previous === "<<");
}

function runsAsLineCommand(tokens: readonly string[], index: number): boolean {
	return !isRedirectTarget(tokens, index) && isRunAsCommand(tokens, index);
}

function hasExecutedLineShell(tokens: readonly string[]): boolean {
	return tokens.some((token, index) => {
		if (!SHELL_COMMANDS.has(token) && token !== "eval" && token !== "source" && token !== ".") return false;
		return runsAsLineCommand(tokens, index);
	});
}

const ANY_REDIRECT_OPERATORS: ReadonlySet<string> = new Set([">", ">>", "<", "<<", "2>", "2>>"]);

function hasExecRedirect(tokens: readonly string[]): boolean {
	const hasExec = tokens.some((token, index) => token === "exec" && !isRedirectTarget(tokens, index) && isCommandPosition(tokens, index));
	return hasExec && tokens.some((token) => ANY_REDIRECT_OPERATORS.has(token));
}

interface TextConstruct {
	kind: "paren" | "group" | "loop" | "if";
	start: number;
	close: number;
	loopBody: boolean;
}

function enclosingTextConstructs(tokens: readonly string[], target: number): TextConstruct[] | null {
	const open: TextConstruct[] = [];
	const closed: TextConstruct[] = [];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (token === "(") {
			open.push({ kind: "paren", start: index, close: -1, loopBody: false });
			continue;
		}
		if (token === ")") {
			const construct = open.at(-1);
			if (construct?.kind !== "paren") return null;
			open.pop();
			closed.push({ ...construct, close: index });
			continue;
		}
		if (!isCommandPosition(tokens, index)) continue;
		if (token === "case" || token === "esac") return null;
		if (token === "{") {
			open.push({ kind: "group", start: index, close: -1, loopBody: false });
			continue;
		}
		if (token === "}") {
			const construct = open.at(-1);
			if (construct?.kind !== "group") return null;
			open.pop();
			closed.push({ ...construct, close: index });
			continue;
		}
		if (token === "if") {
			open.push({ kind: "if", start: index, close: -1, loopBody: false });
			continue;
		}
		if (token === "then" || token === "elif" || token === "else") {
			if (open.at(-1)?.kind !== "if") return null;
			continue;
		}
		if (token === "fi") {
			const construct = open.at(-1);
			if (construct?.kind !== "if") return null;
			open.pop();
			closed.push({ ...construct, close: index });
			continue;
		}
		if (token === "for" || token === "while" || token === "until" || token === "select") {
			open.push({ kind: "loop", start: index, close: -1, loopBody: false });
			continue;
		}
		if (token === "do") {
			const construct = open.at(-1);
			if (construct?.kind !== "loop" || construct.loopBody) return null;
			construct.loopBody = true;
			continue;
		}
		if (token === "done") {
			const construct = open.at(-1);
			if (construct?.kind !== "loop" || !construct.loopBody) return null;
			open.pop();
			closed.push({ ...construct, close: index });
		}
	}
	if (open.length > 0) return null;
	return closed.filter((construct) => construct.start < target && construct.close > target);
}

interface TextOutputState {
	captured: boolean;
	stdoutToStderr: boolean;
	stderrToFile: boolean;
}

function consumeOutputRedirect(tokens: readonly string[], index: number, state: TextOutputState): number | null {
	const token = tokens[index]!;
	if (token === "&" && (tokens[index + 1] === ">" || tokens[index + 1] === ">>")) {
		const target = tokens[index + 2];
		if (target !== "/dev/null") state.captured = true;
		return index + 3;
	}
	if (token !== ">" && token !== ">>" && token !== "2>" && token !== "2>>") return null;
	const target = tokens[index + 1];
	if (target === "&") {
		const descriptor = tokens[index + 2];
		if (token === ">" || token === ">>") {
			if (descriptor === "2") state.stdoutToStderr = true;
			else if (descriptor !== "1") state.captured = true;
		} else if (descriptor !== "1" && descriptor !== "2") {
			state.captured = true;
		}
		return index + 3;
	}
	if (target === undefined || COMMAND_SEPARATORS.has(target)) {
		state.captured = true;
		return index + 2;
	}
	if (token === ">" || token === ">>") {
		if (target !== "/dev/null") state.captured = true;
	} else if (target !== "/dev/null") {
		state.stderrToFile = true;
	}
	return index + 2;
}

function textCommandOutputEnd(tokens: readonly string[], start: number): number {
	let end = start;
	while (end < tokens.length) {
		const token = tokens[end]!;
		const redirectAmpersand = token === "&" && (
			tokens[end + 1] === ">" ||
			tokens[end + 1] === ">>" ||
			WRITE_REDIRECT_OPERATORS.has(tokens[end - 1] ?? "") ||
			tokens[end - 1] === "<"
		);
		if (redirectAmpersand) {
			end++;
			continue;
		}
		if (token === "(" && end > start) {
			let depth = 0;
			do {
				if (tokens[end] === "(") depth++;
				else if (tokens[end] === ")") depth--;
				end++;
			} while (end < tokens.length && depth > 0);
			continue;
		}
		if (COMMAND_SEPARATORS.has(token)) break;
		end++;
	}
	return end;
}

function textOutputIsCaptured(tokens: readonly string[], start: number, target: number): boolean {
	if (hasUncertainOperators(tokens) || tokens.some((token) => token.includes("`") && token.split("`").length % 2 === 0)) return true;
	const constructs = enclosingTextConstructs(tokens, target);
	if (constructs === null) return true;
	const state: TextOutputState = { captured: false, stdoutToStderr: false, stderrToFile: false };
	const end = textCommandOutputEnd(tokens, start);
	for (let index = start; index < end;) {
		const next = consumeOutputRedirect(tokens, index, state);
		index = next ?? index + 1;
	}
	if (tokens[end] === "|") state.captured = true;
	for (const construct of constructs) {
		let index = construct.close + 1;
		while (index < tokens.length) {
			if (tokens[index] === "|") {
				state.captured = true;
				break;
			}
			const next = consumeOutputRedirect(tokens, index, state);
			if (next === null) {
				if (!COMMAND_SEPARATORS.has(tokens[index]!) && tokens[index] !== "}" && tokens[index] !== "fi" && tokens[index] !== "done") {
					state.captured = true;
			}
				break;
			}
			index = next;
		}
	}
	return state.captured || (state.stdoutToStderr && state.stderrToFile);
}

const LONE_SLASH_FORBIDDEN = /[;&|()<>{}\n]/;

function hasLoneSlashStructure(word: string): boolean {
	return LONE_SLASH_FORBIDDEN.test(word);
}

function simpleCommandHasExecutor(tokens: readonly string[], start: number, end: number): boolean {
	for (let k = start; k < end; k++) {
		if (STRING_EXECUTOR_COMMANDS.has(tokens[k]!)) return true;
	}
	return false;
}

function simpleCommandWord(tokens: readonly string[], start: number, end: number): { word: string; index: number } | null {
	const wordIndex = commandWordOf(tokens, start, end);
	if (wordIndex >= end) return null;
	return { word: tokens[wordIndex]!, index: wordIndex };
}

function skipAssignments(tokens: readonly string[], start: number, end: number): number {
	let j = start;
	while (j < end && ASSIGNMENT_PREFIX.test(tokens[j]!)) j = joinedWord(tokens, j).end;
	return j;
}

function isInsideSubstitution(tokens: readonly string[], index: number): boolean {
	const captures: boolean[] = [];
	for (let k = 0; k < index; k++) {
		if (!isShellOperator(tokens, k)) continue;
		if (tokens[k] === "(") captures.push(/[$<>]$/.test(tokens[k - 1] ?? ""));
		else if (tokens[k] === ")") captures.pop();
	}
	return captures.includes(true);
}

function precedingTextOption(tokens: readonly string[], headIndex: number, end: number, index: number): boolean {
	if (tokens[headIndex] !== "gh") return false;
	const subcommand = tokens[headIndex + 1];
	if (headIndex + 1 >= end || !GH_SUBCOMMANDS.has(subcommand!)) return false;
	const previous = tokens[index - 1] ?? "";
	if (subcommand === "release" && previous === "-d") return false;
	if (TEXT_OPTION_FLAGS.has(previous) && !SHELL_OPERATORS.has(previous)) return true;
	for (const flag of TEXT_OPTION_FLAGS) {
		if (previous === `${flag}=`) return true;
		if (!flag.startsWith("--") && previous === flag) return true;
	}
	return false;
}

function isTextArgument(tokens: readonly string[], start: number, end: number, index: number): boolean {
	const headIndex = skipAssignments(tokens, start, end);
	const headWord = tokens[headIndex];
	if (headWord !== undefined && TEXT_COMMANDS.has(headWord)) return true;
	return precedingTextOption(tokens, headIndex, end, index);
}

const TEXT_COMMAND_PREFIXES: ReadonlySet<string> = new Set(["then", "do", "else", "{", "("]);

function isTextCommandArgument(tokens: readonly string[], start: number, end: number, index: number): boolean {
	if (isTextArgument(tokens, start, end, index)) return true;
	let headIndex = skipAssignments(tokens, start, end);
	while (headIndex < end && TEXT_COMMAND_PREFIXES.has(tokens[headIndex]!)) {
		headIndex = skipAssignments(tokens, headIndex + 1, end);
	}
	return headIndex < end && TEXT_COMMANDS.has(tokens[headIndex]!);
}

function hasLoneSlashBetween(token: string): boolean {
	const words = token.split(/\s+/).filter((word) => word.length > 0);
	for (let k = 1; k + 1 < words.length; k++) {
		if (words[k] === "/") return true;
	}
	return false;
}

function leadingWord(token: string): string | undefined {
	return token
		.split(/\s+/)
		.map((word) => word.replace(/["'\\]/g, ""))
		.find((word) => word.length > 0 && word !== "!" && !ASSIGNMENT_PREFIX.test(word));
}

function startsWithKnownCommand(token: string): boolean {
	const first = leadingWord(token);
	return first !== undefined && isKnownCommandWord(first);
}

function checkCommandTokens(
	tokens: string[],
	cwd: string,
	depth: number,
	boundaryCwd: string,
	allowXargsPlaceholders = false,
	xargsDelegate = false,
): CheckResult {
	if (depth > MAX_NESTING_DEPTH) {
		return block(
			"command nesting too deep to safely analyze (possible obfuscation)",
		);
	}

	const { writeTargets, redirectTargets, outputOptionTargets, clusterOptionTargets, assignedValues } = collectWriteTargetIndices(tokens, xargsDelegate);
	const ddInputTargets = collectDdInputTargets(tokens, xargsDelegate);
	const gitMessageIndices = collectGitMessageIndices(tokens);
	const { endpointIndices, atFilePaths } = collectApiEndpointIndices(tokens);
	const depotSpecIndices = collectPerforceDepotSpecIndices(tokens);
	const nonFileScriptIndices = new Set<number>();
	const patternIndices = new Set<number>();
	const programIndices = new Map<number, ProgramLanguage>();
	const sqlInlineIndices = new Map<number, { client: string; text: string }>();
	const sqlInlineClients = new Set<number>();
	const cursor = createCommandTokenCursor<CwdState<string>>(tokens, initialCwdState(cwd));
	/** Every directory a `cd`/`pushd` of this command line may have moved to: where `popd` can return. */
	let visited: readonly string[] = [cwd];
	const checkedAsWord = new Set<number>();
	const findPlaceholderIndices = new Set<number>();
	const xargsPlaceholderIndices = new Set<number>();
	const literalAssignments = new Map<string, string>();
	let acceptsInitialAssignments = true;

	for (const entry of cursor) {
		const { token, index: i, startsCommand } = entry;
		const assignment = standaloneAssignment(tokens, i);
		if (assignment !== null) {
			if (acceptsInitialAssignments && isLiteralAssignmentValue(assignment.value)) {
				literalAssignments.set(assignment.name, assignment.value);
			} else {
				literalAssignments.delete(assignment.name);
			}
		} else if (SHELL_OPERATORS.has(token)) {
			if (token !== "&&" && token !== ";") {
				acceptsInitialAssignments = false;
				literalAssignments.clear();
			}
		} else {
			const assignedName = ASSIGNMENT_PREFIX.exec(token)?.[1];
			if (assignedName !== undefined && !acceptsInitialAssignments) literalAssignments.delete(assignedName);
			acceptsInitialAssignments = false;
		}
		if (ASSIGNMENT_MUTATING_COMMANDS.has(token) || token.includes("$((")) literalAssignments.clear();
		let state = entry.currentCwd;
		if (startsCommand) {
			state = atCommandStart(tokens, i, state);
			cursor.setCurrentCwd(state);
		}
		// Every directory the shell may be in here (see `cwd-tracking.ts`): a check must pass for all of them.
		const cwds = state.cwds;
		const forEachCwd = (check: (candidate: string) => CheckResult): CheckResult => {
			let failure: CheckResult | undefined;
			let passes = 0;
			for (const candidate of cwds) {
				const r = check(candidate);
				if (r.dangerous) failure ??= r;
				else passes++;
			}
			if (failure === undefined) return SAFE;
			return passes > 0 ? block(`${failure.reason}${UNCERTAIN_CD_HINT}`) : failure;
		};
		const checkPath = (p: string, access: WorkdirAccess): CheckResult =>
			forEachCwd((candidate) =>
				checkCommandPath(expandLiteralAssignments(p, literalAssignments), candidate, boundaryCwd, access),
			);
		const checkNested = (command: string, runsSubstitutions = true): CheckResult =>
			forEachCwd((candidate) => checkCommandWorkdir(command, candidate, depth + 1, runsSubstitutions));

		if (token === "find") {
			const { roots, placeholderIndices } = findPlaceholderCandidates(tokens, i);
			const rootsAreWritable = forEachCwd((candidate) => {
				for (const root of roots) {
					const result = checkCommandPath(root, candidate, boundaryCwd, "write");
					if (result.dangerous) return result;
				}
				return SAFE;
			});
			if (!rootsAreWritable.dangerous) {
				for (const index of placeholderIndices) findPlaceholderIndices.add(index);
			}
		}

		if (startsCommand) {
			const operands = classifyProgramOperands(tokens, i);
			if (operands !== null) {
				for (const index of operands.patternIndices) patternIndices.add(index);
				for (const [index, language] of operands.programIndices) programIndices.set(index, language);
			}
		}
		if (SQL_CLIENTS[token] !== undefined && isRunAsCommand(tokens, i) && !sqlInlineClients.has(i)) {
			sqlInlineClients.add(i);
			for (const input of collectSqlInlineInputs(tokens, i)) {
				sqlInlineIndices.set(input.index, { client: token, text: input.text });
			}
		}

		// The shell expands `$(...)`, backticks and `${...}` in unquoted or double-quoted operands
		// before the program runs, so such an operand is not opaque program text: analyse it generically.
		const expands = isExpandableToken(token);
		if (patternIndices.has(i) && !expands) continue;

		const sqlInline = sqlInlineIndices.get(i);
		if (sqlInline !== undefined && !isExpandableToken(sqlInline.text) && isWholeSqlWord(tokens, i)) {
			const text = blankSqlCommentMarkers(sqlInline.text, sqlInline.client);
			if (text !== sqlInline.text) {
				const result = forEachCwd((candidate) => checkCommandWorkdir(text, candidate, depth + 1));
				if (!result.dangerous) continue;
			}
		}

		const language = programIndices.get(i);
		if (language !== undefined && !expands) {
			const literals = extractProgramLiterals(programText(token), language);
			if (literals !== null) {
				for (const literal of literals) {
					const r = forEachCwd((candidate) => checkProgramLiteral(literal, candidate, boundaryCwd, depth));
					if (r.dangerous) return r;
				}
				continue;
			}
			// Unparseable program: fall through to the generic token analysis.
		}

		const commandHead = SED_COMMAND_NAMES.has(token) && !isRedirectTarget(tokens, i)
			? commandHeadAt(tokens, i, xargsDelegate, true)
			: null;
		if (commandHead !== null && commandHead.index === i) {
			const operands = classifySedOperands(tokens, i, commandHead.end, commandHead.implicitFiles);
			if (operands.unsafeInlineScript) {
				return block(
					"sed script contains operations that cannot be verified against the working directory",
				);
			}
			for (const index of operands.nonFileScriptIndices) {
				nonFileScriptIndices.add(index);
			}
			for (const path of operands.scriptFilePaths) {
				const result = checkPath(path, "read");
				if (result.dangerous) return result;
			}
			for (const file of operands.fileOperands) {
				const result = checkPath(file.path, file.access);
				if (result.dangerous) return result;
			}
		}

		if (CDPATH_ASSIGNMENT.test(token) || (token === "CDPATH" && tokens[i - 1] !== "unset")) {
			return block(`the command sets CDPATH, which makes "cd" resolve relative targets outside the working directory`);
		}

		const ddInput = ddInputTargets.get(i);
		if (ddInput !== undefined) {
			const value = expandLiteralAssignments(ddInput.value, literalAssignments);
			const substitution = value.search(COMMAND_SUBSTITUTION_START);
			const needsCheck = substitution < 0
				? attachedValueNeedsCheck(value)
				: attachedValueIsPathLike(value.slice(0, substitution));
			if (!DD_READ_DEVICES.has(value) && needsCheck) {
				const r = checkPath(value, "read");
				if (r.dangerous) return r;
			}
			if (substitution < 0) {
				cursor.skipTo(ddInput.end);
				continue;
			}
		}

		// `.'.'` is the single shell word `..`: check a word written as adjacent segments as a whole.
		if (!isGluedToPrevious(tokens, i) && isGluedToPrevious(tokens, i + 1)) {
			const { word, end } = joinedWord(tokens, i);
			let skipped = false;
			let written = false;
			for (let k = i; k < end; k++) {
				if (
					patternIndices.has(k) ||
					programIndices.has(k) ||
					nonFileScriptIndices.has(k) ||
					gitMessageIndices.has(k) ||
					depotSpecIndices.has(k) ||
					endpointIndices.has(k)
				) {
					skipped = true;
				}
				if (writeTargets.has(k)) written = true;
			}
			// `VAR="/etc/x"` is left to the fragment checks: its value is a path of its own.
			const isAssignment = /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word);
			if (!skipped && !isAssignment && !/\s/.test(word) && !word.includes("://") && looksLikePath(word)) {
				const r = checkPath(word, redirectTargets.has(i) ? "redirect" : written ? "write" : "read");
				if (r.dangerous) return r;
				// The fragments are not paths of their own: `sr'c'/a.ts` does not name `/a.ts`.
				for (let k = i; k < end; k++) checkedAsWord.add(k);
			}
		}

		// An argument that merely reads `cd` (`echo cd a/b`) is not a directory change.
		if ((token === "cd" || token === "pushd") && isCommandPosition(tokens, i)) {
			const cd = parseCdOperands(tokens, i);
			if (cd.previous) {
				return block(`"${token} -" changes to a directory that cannot be statically resolved`);
			}
			if (cd.stackEntry) {
				return block(`"${token}" with a directory stack entry (+N/-N) changes to a directory that cannot be statically resolved`);
			}
			if (cd.operands > 1) {
				return block(`"${token}" with more than one operand changes to a directory that cannot be statically resolved`);
			}
			const target = cd.target;
			if (target === null) {
				return block(
					token === "cd"
						? `"cd" without a target moves to the home directory, outside the working directory`
						: `"pushd" without a directory changes to a directory that cannot be statically resolved`,
				);
			}
			if (target.includes("`")) {
				return block(`"${token}" target contains a command substitution that cannot be resolved statically: ${JSON.stringify(target)}`);
			}
			if (process.env.CDPATH && !/^(?:\/|~|\.\.?(?:\/|$)|\$)/.test(target)) {
				return block(
					`CDPATH is set in the environment, so "${token} ${target}" may resolve outside the working directory — write the target as "./${target}"`,
				);
			}
			const inside = checkPath(target, "read");
			if (inside.dangerous) {
				return block(`"${token}" leaves the working directory — ${inside.reason}`);
			}
			const expandedTarget = expandTmpdir(expandLiteralAssignments(target, literalAssignments));
			const literalTarget = typeof expandedTarget === "string" ? expandedTarget : target;
			const next = applyCd(tokens, i, cd.end, state, (candidate) => resolvePath(literalTarget, candidate) ?? candidate);
			visited = [...new Set([...visited, ...next.chain])];
			cursor.setCurrentCwd(next);
			cursor.skipTo(cd.end);
			continue;
		}

		// `popd` returns to a directory of the stack: any directory visited so far.
		if (token === "popd" && isCommandPosition(tokens, i)) {
			const all = [...new Set([...cwds, ...visited])];
			cursor.setCurrentCwd({ cwds: all, chain: [...new Set([...state.chain, ...all])] });
			continue;
		}

		if (SHELL_COMMANDS.has(token)) {
			for (const script of shellCommandScripts(tokens, i)) {
				const result = checkNested(script);
				if (result.dangerous) return result;
			}
			const hereString = hereStringScript(tokens, i);
			if (hereString !== undefined) {
				const result = checkNested(hereString);
				if (result.dangerous) return result;
			}
			continue;
		}

		if (token === "eval" && isCommandPosition(tokens, i)) {
			const operands: string[] = [];
			for (let j = i + 1; j < tokens.length && !SHELL_OPERATORS.has(tokens[j]!); ) {
				const { word, end } = joinedWord(tokens, j);
				operands.push(word);
				j = end;
			}
			if (operands.length > 0) {
				const result = checkNested(operands.join(" "));
				if (result.dangerous) return result;
			}
			continue;
		}

		if (token === "trap" && isCommandPosition(tokens, i)) {
			for (let j = i + 1; j < tokens.length && !SHELL_OPERATORS.has(tokens[j]!); j++) {
				const operand = tokens[j]!;
				if (operand === "--") continue;
				if (operand.startsWith("-")) break;
				const { word } = joinedWord(tokens, j);
				const result = analyzeTrapOperand(word, (command) => checkNested(command));
				if (result.dangerous) return result;
				break;
			}
			continue;
		}

		if (token === "su" || token === "npx") {
			for (let j = i + 1; j < tokens.length && !SHELL_OPERATORS.has(tokens[j]!); j++) {
				const argument = tokens[j]!;
				let script: string | undefined;
				if (/^-[A-Za-z]*c[A-Za-z]*$/.test(argument)) {
					const attached = joinedWord(tokens, j);
					if (attached.end > j + 1) {
						script = attached.word.slice(argument.length);
						j = attached.end - 1;
					} else if (j + 1 < tokens.length && !SHELL_OPERATORS.has(tokens[j + 1]!)) {
						const operand = joinedWord(tokens, j + 1);
						script = operand.word;
						j = operand.end - 1;
					}
				} else if (argument === "--command" || argument === "--session-command") {
					if (j + 1 < tokens.length && !SHELL_OPERATORS.has(tokens[j + 1]!)) {
						const operand = joinedWord(tokens, j + 1);
						script = operand.word;
						j = operand.end - 1;
					}
				} else if (argument.startsWith("--command=") || argument.startsWith("--session-command=")) {
					const prefix = argument.startsWith("--command=") ? "--command=" : "--session-command=";
					const attached = joinedWord(tokens, j);
					script = attached.word.slice(prefix.length);
					j = attached.end - 1;
				}
				if (script !== undefined && script.length > 0) {
					const result = checkNested(script);
					if (result.dangerous) return result;
				}
			}
			continue;
		}

		if (token === "parallel") {
			for (let j = i + 1; j < tokens.length && !SHELL_OPERATORS.has(tokens[j]!); j++) {
				const argument = tokens[j]!;
				if (/\s/.test(argument) || !argument.includes("\\")) continue;
				for (const script of scriptWordReadings(tokens, j)) {
					const result = checkNested(script);
					if (result.dangerous) return result;
				}
			}
		}

		if (QUOTED_COMMAND_WRAPPERS.has(token)) {
			const result = forEachCwd((candidate) =>
				checkQuotedCommandWrapper(
					tokens,
					i,
					candidate,
					depth,
					(command, nestedCwd, nestedDepth) => checkCommandWorkdir(command, nestedCwd, nestedDepth),
				),
			);
			if (result.dangerous) return result;
			continue;
		}

		if (DELEGATION_COMMANDS.has(token)) {
			if (i + 1 < tokens.length) {
				const delegate = sliceTokens(tokens, i + 1);
				const allowPlaceholders = token === "xargs" && isNonFileXargsPlaceholderDelegation(tokens, i);
				if (allowPlaceholders) {
					for (let j = i + 1; j < tokens.length && !SHELL_OPERATORS.has(tokens[j]!); j++) {
						if (tokens[j] === "{}" || tokens[j] === "--replace={}") xargsPlaceholderIndices.add(j);
					}
				}
				const r = forEachCwd((candidate) =>
					checkCommandTokens(delegate, candidate, depth + 1, boundaryCwd, allowPlaceholders, token === "xargs"),
				);
				if (r.dangerous) return r;
			}
			continue;
		}

		if (nonFileScriptIndices.has(i)) continue;

		if (gitMessageIndices.has(i)) continue;

		if (endpointIndices.has(i)) continue;

		if (depotSpecIndices.has(i)) continue;

		const atFile = atFilePaths.get(i);
		if (atFile !== undefined) {
			const r = checkPath(atFile, "read");
			if (r.dangerous) return r;
			continue;
		}

		if (token.startsWith("--template=")) {
			const templatePath = token.slice("--template=".length);
			if (templatePath) {
				const r = checkPath(templatePath, "read");
				if (r.dangerous) return r;
			}
			continue;
		}

		if (token === "--replace={}" && (allowXargsPlaceholders || xargsPlaceholderIndices.has(i))) continue;

		const assigned = assignedValues.get(i);
		if (assigned !== undefined) {
			const value = expandLiteralAssignments(assigned.value, literalAssignments);
			if (assigned.directory && hasShellVariable(value) && !attachedValueNeedsCheck(value)) continue;
			const r = checkPath(assigned.directory ? `${value}/` : value, assigned.access);
			if (r.dangerous) return r;
			continue;
		}

		const longOption = parseLongOptionValue(token);
		if (longOption) {
			const { name, value } = longOption;
			if (FREE_TEXT_LONG_OPTIONS.has(name) || value.includes("://")) continue;
			if (looksLikePath(value)) {
				const access: WorkdirAccess = OUTPUT_LONG_OPTIONS.has(name) ? "redirect" : "read";
				const r = checkPath(value, access);
				if (r.dangerous) return r;
			}
			continue;
		}

		const attachedDirectory = /^-C(.*\D.*)$/s.exec(token);
		if (attachedDirectory) {
			const assignedTar = (() => {
				const h = commandHeadAt(tokens, i, xargsDelegate);
				return h?.index !== undefined && h.word === "tar" && tarExtracts(tokens, h.index) ? "write" as const : "read" as const;
			})();
			const r = checkPath(attachedDirectory[1]!, assignedTar);
			if (r.dangerous) return r;
			continue;
		}

		if (token.length > 2 && token.startsWith("-") && !token.startsWith("--")) {
			const attached = attachedPathOptionVerdict(tokens, i);
			const value = attached === null ? "" : expandLiteralAssignments(attached.value, literalAssignments);
			if (attached !== null && attachedValueNeedsCheck(value)) {
				const r = checkPath(attached.directory ? `${value}/` : value, attached.access);
				if (r.dangerous) return r;
				continue;
			}
		}

		if (/\s/.test(token) && (token.includes("/") || RUNS_CD.test(token.replace(/\\(.)/gs, "$1")))) {
			const from = simpleCommandStart(tokens, i);
			const to = simpleCommandEnd(tokens, i);
			const joined = joinedWord(tokens, i);
			const word = joined.word;
			const hasExpansion = isExpandableToken(word) || word.includes("`") || /\$[A-Za-z_]/.test(word);
			const piped = tokens.slice(to).some((item) => item === "|") || tokens.slice(from, i).some((item) => item === "|");
			const redirectedOut = tokens.slice(from).some((item) => WRITE_REDIRECT_OPERATORS.has(item));
			const outputSubs = depth > 0 || word.includes("$(") || word.includes("${") || isInsideSubstitution(tokens, i) || tokens.some((item, k) => k < i && isExpandableToken(item));
			const executorHere = simpleCommandHasExecutor(tokens, from, to);
			const lineShell = hasLineShell(tokens);
			const lineControl = hasLineControlWord(tokens) || hasFunctionDefinition(tokens);
			const execRedirect = hasExecRedirect(tokens);
			const disqualified = hasExpansion || executorHere || lineShell || lineControl || piped || redirectedOut || outputSubs || execRedirect;
			const headWord = simpleCommandWord(tokens, from, to);
			const headAtStart = headWord !== null && headWord.index === from;
			let textArg = !disqualified && isTextArgument(tokens, from, to, i);
			let loneSlashText = !disqualified && headAtStart && /\s/.test(word) && hasLoneSlashBetween(word) && !startsWithKnownCommand(word) && !hasLoneSlashStructure(word);
			if (!textArg && !loneSlashText) {
				const relaxedDisqualified = hasExpansion ||
					executorHere ||
					hasExecutedLineShell(tokens) ||
					lineControl ||
					outputSubs ||
					execRedirect ||
					textOutputIsCaptured(tokens, from, i);
				if (!relaxedDisqualified) {
					textArg = isTextCommandArgument(tokens, from, to, i);
					loneSlashText = headAtStart && /\s/.test(word) && hasLoneSlashBetween(word) && !startsWithKnownCommand(word) && !hasLoneSlashStructure(word);
				}
			}
			if (textArg) continue;
			if (loneSlashText) {
				const filtered = word.split(/\s+/).filter((part) => part !== "/").join(" ");
				const r = checkNested(filtered, false);
				if (r.dangerous) return r;
				continue;
			}
			const r = checkNested(token, false);
			if (r.dangerous) return r;
			continue;
		}

		if (depth === 0 && token.includes("`") && isExpandableToken(token) && looksLikePath(token)) {
			return block(`path contains a command substitution that cannot be resolved statically: ${JSON.stringify(token)}`);
		}

		const allowedFindPlaceholder = token === "{}" && findPlaceholderIndices.has(i) && !writeTargets.has(i);
		const allowedXargsPlaceholder =
			(token === "{}" || token === "--replace={}") &&
			(allowXargsPlaceholders || xargsPlaceholderIndices.has(i));
		if (allowedFindPlaceholder || allowedXargsPlaceholder) continue;

		const clusterOption = clusterOptionTargets.get(i);
		if (clusterOption !== undefined) {
			const r = checkPath(clusterOption.directory ? `${token}/` : token, clusterOption.access);
			if (r.dangerous) return r;
			continue;
		}

		// A write target is a path even when it has no `/` (`mv .git x`, `dd of=.git/index`): the
		// VCS metadata protection must see it. `of=` is dd's operand prefix, not part of the path.
		const expandedToken = expandLiteralAssignments(token, literalAssignments);
		const writeOperand = writeTargets.has(i) && (!hasShellVariable(token) || expandedToken !== token);
		const pathToken = writeOperand && expandedToken.startsWith("of=") ? expandedToken.slice("of=".length) : expandedToken;
		if ((looksLikePath(expandedToken) || writeOperand) && !checkedAsWord.has(i)) {
			// `dd of=/dev/null` is a discard sink like `> /dev/null`.
			const isDiscardSink =
				redirectTargets.has(i) ||
				(outputOptionTargets.has(i) && !writeTargets.has(i)) ||
				(writeOperand && expandedToken.startsWith("of="));
			const access: WorkdirAccess = isDiscardSink
				? "redirect"
				: writeTargets.has(i)
					? "write"
					: "read";
			const r = checkPath(pathToken, access);
			if (r.dangerous) return r;
			continue;
		}
	}

	return SAFE;
}

const nestedVerdicts = new NestedVerdicts();

export function checkCommandWorkdir(command: string, cwd: string, depth = 0, runsSubstitutions = true): CheckResult {
	return nestedVerdicts.get(depth, `${cwd}\0${runsSubstitutions}\0${command}`, () =>
		checkReadings(command, depth, (text) => analyzeCommandWorkdir(text, cwd, depth, runsSubstitutions)),
	);
}

function analyzeCommandWorkdir(command: string, cwd: string, depth: number, runsSubstitutions: boolean): CheckResult {
	if (depth === 0) {
		resetExpandableTokens();
		nestedVerdicts.reset();
		tmpdirMayChange = TMPDIR_MENTION.test(command);
	}
	if (depth > MAX_NESTING_DEPTH) {
		return block(
			"command nesting too deep to safely analyze (possible obfuscation)",
		);
	}

	const substitution = (substitution: string): CheckResult => {
		const result = checkCommandWorkdir(substitution, cwd, depth + 1);
		if (!result.dangerous) return result;
		if (result.kind === "in-substitution") return result;
		return block(`${result.reason} — in a command substitution`, "in-substitution");
	};
	return analyzeHeredocCommand(
		command,
		(tokens) => checkCommandTokens(tokens, cwd, depth, cwd),
		(body) => checkCommandWorkdir(body, cwd, depth + 1),
		undefined,
		(literals) => {
			for (const literal of literals) {
				const r = checkProgramLiteral(literal, cwd, cwd, depth);
				if (r.dangerous) return r;
			}
			return SAFE;
		},
		runsSubstitutions ? substitution : undefined,
	);
}

export function checkToolInputWorkdir(
	toolName: string,
	input: Record<string, unknown>,
	extractPaths: (patch: string) => string[],
	boundaryCwd: string,
	extraPaths: string[] = [],
): CheckResult {
	const paths = [...extraPaths];

	if ((toolName === "write" || toolName === "edit") && typeof input.path === "string") {
		paths.push(input.path);
	}

	if (toolName.endsWith("apply_patch")) {
		const patchValues = [input.input, input.patch].filter(
			(v): v is string => typeof v === "string",
		);
		for (const pv of patchValues) {
			paths.push(...extractPaths(pv));
		}
	}

	const access: WorkdirAccess = isWriteTool(toolName) ? "write" : "read";

	for (const p of paths) {
		const r = checkPathInsideWorkdir(p, boundaryCwd, boundaryCwd, access);
		if (r.dangerous) return r;
	}
	return SAFE;
}
