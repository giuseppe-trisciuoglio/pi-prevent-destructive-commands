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
	UNVERIFIABLE_SED_SCRIPT,
} from "../command-analysis";
import {
	DELEGATION_COMMANDS,
	FILE_READING_COMMANDS,
	COMMAND_LAUNCHERS,
	FIND_EXEC_FLAGS,
	HEREDOC_EXECUTOR_COMMANDS,
	HTTP_CLIENT_COMMANDS,
	MAX_NESTING_DEPTH,
	NULL_DEVICE_READ_COMMANDS,
	PATH_SENSITIVE_COMMANDS,
	POWER_COMMANDS,
	SQL_CLIENT_COMMANDS,
	SQL_CLIENTS,
	isMysqlClient,
	QUOTED_COMMAND_WRAPPERS,
	SHELL_COMMANDS,
	SHELL_OPERATORS,
	STRING_EXECUTOR_COMMANDS,
	WRITE_REDIRECT_OPERATORS,
	WRAPPER_COMMANDS,
} from "../config";
import {
	ANY_WORD_WRAPPERS,
	MAX_CANDIDATE_DIRECTORIES,
	type CwdState,
	applyCd,
	atCommandStart,
	controlOperatorAfter,
	controlOperatorBefore,
	initialCwdState,
	isCommandPosition,
	isRunAsCommand,
	followsShellKeyword,
	parseCdOperands,
	unionCandidates,
} from "../cwd-tracking";
import { NestedVerdicts, checkReadings } from "../comments";
import { hasBraceList, hasGlobMagic, hasShellVariable } from "./glob";
import { lineMayExpandQuotedTilde } from "./quoted-tilde";
import { hasUncertainOperators, hasShellVariable as hasTokenShellVariable, isAttachedValue, isEscapedOrQuotedOperator, isExpandableToken, isGluedToPrevious, isShellOperator, joinedWord, resetExpandableTokens, sliceTokens, startsWithQuotedTilde, tokenSource } from "../tokenizer";
import { classifyProgramOperands, extractProgramLiterals, isClassifiedToolCommand, interpreterLanguage, joinedProgramOutsideRoot, RUNS_CD, type ProgramLanguage } from "./program-operands";
import { programCalls } from "./program-calls";
import { collectSqlInlineInputs, isLaunchedSqlClient } from "./data-store";
import { NETWORK_GUARD_CLIENTS } from "./network-guard";
import { collectWrittenOperands } from "./write-operands";
import { LINE_EXECUTORS } from "./quoted-tilde";
import { isAbsolute, dirname } from "node:path";
import { systemPathCommandName } from "../system-path-command";
import { COMMAND_SEPARATORS } from "../token-segments";
import {
	checkBraceExpansions,
	isNullDevice,
	isOutsideCwd,
	isSkillPath,
	isSystemTempRoot,
	type PathAccess,
	resolvePath,
} from "./path-utils";
import { argumentIndicesAroundRedirections } from "./args";
import { type CheckResult, SAFE, block } from "./types";
import { lstatSync } from "node:fs";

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

const PERFORCE_FLAGS = "GIVahstqkKA";

const PERFORCE_DESCRIPTION_SUBCOMMANDS: ReadonlySet<string> = new Set(["submit", "change"]);

function isWrappedPerforceCommandAt(tokens: readonly string[], index: number): boolean {
	const start = simpleCommandStart(tokens, index);
	for (let k = start; k < index; k++) {
		const prefix = tokens[k]!;
		if (ASSIGNMENT_PREFIX.test(prefix) || isGluedToPrevious(tokens, k)) continue;
		if (prefix === "" || isExpandableToken(prefix) || hasTokenShellVariable(prefix) || prefix.includes("`")) return false;
	}
	if (tokens[index] !== "p4") return runsAsCommandWord(tokens, index);
	if (start > 0 && isEscapedOrQuotedOperator(tokens, start - 1)) return false;
	if (tokens[start - 1] === "(" && tokens[start - 2]?.endsWith("=")) return false;
	return isWrappedCommandWord(tokens, index) && !hasNonRunningOption(tokens, start, index);
}

function isPerforceCommandAt(tokens: readonly string[], index: number): boolean {
	const token = tokens[index]!;
	if (token !== "p4" && systemPathCommandName(token) !== "p4") return false;
	if (isGluedToPrevious(tokens, index) || isGluedToPrevious(tokens, index + 1)) return false;
	const before = tokens[index - 1];
	if (before !== undefined && PERFORCE_REDIRECT_OPERATORS.has(before)) return false;
	if (before === "|" && index >= 2 && PERFORCE_REDIRECT_OPERATORS.has(tokens[index - 2]!)) return false;
	if (before === "&" && index >= 2 && PERFORCE_REDIRECT_OPERATORS.has(tokens[index - 2]!)) return false;
	return (token === "p4" && isCommandPosition(tokens, index)) || isWrappedPerforceCommandAt(tokens, index);
}

function touchesNextToken(tokens: readonly string[], index: number): boolean {
	const starts = tokenSource(tokens)?.starts;
	return starts !== undefined && starts[index]! + tokens[index]!.length === starts[index + 1];
}

function redirectionEnd(tokens: readonly string[], index: number): number | null {
	const bothStreams = tokens[index] === "&" && touchesNextToken(tokens, index) && /^>>?$/.test(tokens[index + 1] ?? "");
	const operator = bothStreams ? index + 1 : index;
	if (!PERFORCE_REDIRECT_OPERATORS.has(tokens[operator]!) || isEscapedOrQuotedOperator(tokens, operator)) return null;
	let target = operator + 1;
	if (touchesNextToken(tokens, operator) && ["&", "|", "<", ">"].includes(tokens[target]!)) target++;
	if (target >= tokens.length || SHELL_OPERATORS.has(tokens[target]!)) return target;
	return joinedWord(tokens, target).end;
}

function isRedirectionDescriptor(tokens: readonly string[], index: number): boolean {
	return (
		/^\d+$/.test(tokens[index]!) &&
		!isGluedToPrevious(tokens, index) &&
		touchesNextToken(tokens, index) &&
		PERFORCE_REDIRECT_OPERATORS.has(tokens[index + 1]!)
	);
}

const PERFORCE_DEPOT_SPEC = /^\/\/[A-Za-z0-9 _./@#,%*+=:~-]*$/;
const PERFORCE_OUTPUT_CLUSTER = /^-([A-Za-np-z]*)o(.*)$/s;

export function collectPerforceDepotSpecIndices(tokens: string[]): Set<number> {
	const indices = new Set<number>();
	if (tokens.some((token) => token.includes("`") || token.includes("$(") || token === "eval")) return indices;
	let inPerforce = false;
	let inGlobalOptions = false;
	let subcommand: string | null = null;
	let skipNext = false;
	let skipNextExempt = false;
	let redirected = false;
	let plain = true;
	let current = new Set<number>();
	const endCommand = () => {
		if (plain) for (const index of current) indices.add(index);
		current = new Set<number>();
		plain = true;
		inPerforce = false;
		inGlobalOptions = false;
		subcommand = null;
		skipNext = false;
		skipNextExempt = false;
		redirected = false;
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (inPerforce) {
			const end = redirectionEnd(tokens, i);
			if (end !== null) {
				if (skipNext) endCommand();
				redirected = true;
				i = end - 1;
				continue;
			}
			if (isRedirectionDescriptor(tokens, i)) continue;
		}
		if (SHELL_OPERATORS.has(token)) {
			endCommand();
			continue;
		}
		if (!inPerforce) {
			if (isPerforceCommandAt(tokens, i)) {
				endCommand();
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
			skipNext = false;
			skipNextExempt = false;
			continue;
		}
		if (skipNext) {
			if (skipNextExempt) for (let k = i; k < end; k++) current.add(k);
			skipNext = false;
			skipNextExempt = false;
			continue;
		}
		if (!inGlobalOptions && subcommand !== null && PERFORCE_DESCRIPTION_SUBCOMMANDS.has(subcommand) && /^-[A-Za-z]+$/.test(token)) {
			const descriptionAt = token.indexOf("d", 1);
			if (descriptionAt >= 0) {
				if (wordHasGlue) {
					for (let k = i; k < end; k++) current.add(k);
					i = end - 1;
				} else if (descriptionAt === token.length - 1) {
					skipNext = true;
					skipNextExempt = true;
				} else {
					current.add(i);
				}
				continue;
			}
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
		if (attachedGlobalValue) {
			if (redirected && attachedValueNeedsCheck(token.slice(2))) endCommand();
			continue;
		}
		if (OUTPUT_LONG_OPTIONS.has(token)) {
			skipNext = true;
			continue;
		}
		const output = inGlobalOptions ? null : PERFORCE_OUTPUT_CLUSTER.exec(token);
		if (output !== null) {
			const flags = output[1]!;
			const value = output[2]!;
			const readable = [...flags].every((flag) => PERFORCE_FLAGS.includes(flag));
			if (redirected && token !== "-o") endCommand();
			else if (value === "") skipNext = true;
			else if (!readable && attachedValueNeedsCheck(value)) plain = false;
			else if (value.includes("/") || value.startsWith(".")) skipNext = true;
			continue;
		}
		if (inGlobalOptions && PERFORCE_GLOBAL_VALUE_OPTIONS.has(token)) {
			skipNext = true;
			continue;
		}
		if (inGlobalOptions && !token.startsWith("-")) {
			inGlobalOptions = false;
			subcommand = word;
			continue;
		}
		if (inGlobalOptions && token.startsWith("-") && !PERFORCE_GLOBAL_BOOLEAN_OPTIONS.has(token) && !token.startsWith("--")) {
			plain = false;
		}
		if (!inGlobalOptions && PERFORCE_DEPOT_SPEC.test(word)) {
			for (let k = i; k < end; k++) current.add(k);
		}
	}
	endCommand();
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

let quotedTildeIsLiteral = false;

let suppressProgramMetadataRules = false;

function checkProgramCalls(program: string, language: "js" | "python", cwd: string, boundaryCwd: string, depth: number): CheckResult {
	if (suppressProgramMetadataRules) return SAFE;
	for (const { value, call } of programCalls(program, language)) {
		if (call === "shell") {
			const result = checkCommandWorkdir(value, cwd, depth + 1);
			if (result.dangerous) return result;
		} else if (!value.includes("://")) {
			const vcs = isOutsideCwd(neutraliseMarkup(value), cwd, boundaryCwd, "write");
			if (vcs.dangerous && vcs.kind === "vcs-metadata") return vcs;
		}
	}
	return SAFE;
}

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
	globalOptionsOnly?: ReadonlySet<string>;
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
	["p4", { options: new Map([["x", "read"], ["d", "read"], ["o", "redirect"]]), flags: PERFORCE_FLAGS, globalOptionsOnly: new Set(["x", "d"]) }],
	["tar", { options: new Map([["f", "read"]]), flags: "ABGJMOPRSUWZacdhijklmnoprtuvwxz", archiveModes: true }],
]);

const TAR_ARCHIVE_LETTERS = /[cruA]/;
const TAR_ARCHIVE_LONG_OPTIONS: ReadonlySet<string> = new Set([
	"--create", "--append", "--update", "--concatenate", "--catenate",
]);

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
		const letters = (j === head + 1 ? /^-?([A-Za-z]*)/ : /^-([A-Za-z]*)/).exec(token)?.[1];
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
	const dashOptions = token.startsWith("-") && !token.startsWith("--");
	const head = commandHeadAt(tokens, index, xargsDelegate && simpleCommandStart(tokens, index) === 0);
	if (head === null) return null;
	const spec = ATTACHED_PATH_OPTIONS.get(systemPathCommandName(head.word) === "p4" ? "p4" : head.word);
	if (spec === undefined) return null;
	if (!dashOptions) {
		if (spec.archiveModes !== true || index !== head.index + 1 || !/^[A-Za-z]+$/.test(token)) return null;
		if (![...token].every((letter) => spec.options.has(letter) || spec.flags?.includes(letter) === true)) return null;
	}
	if (spec.subcommand !== undefined && tokens[head.index + 1] !== spec.subcommand) return null;
	let position = dashOptions ? 1 : 0;
	while (position < token.length && !spec.options.has(token[position]!) && spec.flags?.includes(token[position]!)) position++;
	const option = token[position];
	if (spec.globalOptionsOnly !== undefined && option !== undefined && spec.globalOptionsOnly.has(option)) {
		let inGlobals = true;
		for (let k = head.index + 1; k < index; k++) {
			if (PERFORCE_GLOBAL_VALUE_OPTIONS.has(tokens[k]!)) k++;
			else if (!tokens[k]!.startsWith("-")) { inGlobals = false; break; }
		}
		if (!inGlobals) return null;
	}
	const access = option === undefined ? undefined : spec.options.get(option);
	if (option === undefined || access === undefined) return null;
	const archiveMode = spec.archiveModes === true && tarCreatesArchive(tokens, head.index);
	return {
		position,
		goOption: head.word === "go",
		access: archiveMode ? "redirect" : access,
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
} {
	const writeTargets = new Set<number>();
	const redirectTargets = new Set<number>();
	const outputOptionTargets = new Set<number>();
	const clusterOptionTargets = new Map<number, { access: WorkdirAccess; directory: boolean }>();

	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;

		if (
			(token === ">" || token === "2>") &&
			(tokens[i + 1] === "|" || tokens[i + 1] === "&") &&
			isShellOperator(tokens, i) &&
			isShellOperator(tokens, i + 1) &&
			!isEscapedOrQuotedOperator(tokens, i) &&
			!isEscapedOrQuotedOperator(tokens, i + 1)
		) {
			const target = tokens[i + 2];
			if (target !== undefined && !SHELL_OPERATORS.has(target)) {
				const word = joinedWord(tokens, i + 2).word;
				const descriptor = tokens[i + 1] === "&" && (/^\d+$/.test(word) || word === "-");
				if (!descriptor) {
					writeTargets.add(i + 2);
					redirectTargets.add(i + 2);
				}
			}
			continue;
		}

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
			for (const index of argumentIndicesAroundRedirections(tokens, i + 1)) {
				if (!tokens[index]!.startsWith("-")) writeTargets.add(index);
			}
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

	return { writeTargets, redirectTargets, outputOptionTargets, clusterOptionTargets };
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

function tooManyWorkingDirectories(): CheckResult {
	return block(
		`"cd" can lead to more than ${MAX_CANDIDATE_DIRECTORIES} possible working directories, so the working directory cannot be statically resolved`,
	);
}

/** `CDPATH=…` or `CDPATH+=…`, alone or after `export`/`declare`. */
const CDPATH_ASSIGNMENT = /^CDPATH\+?=/;

const SQL_COMMENT_MARKERS = /\/\*|\*\//g;
const GLUED_SQL_STRING = /\*\/'((?:''|[^'])*)'/g;
const GLUED_SQL_OPTION = /^--?[A-Za-z][\w-]*=?$/;

function blankSqlCommentMarkers(sql: string, client: string): string {
	const keepMarkers =
		!/\s/.test(sql) ||
		sql.lastIndexOf("*/") <= sql.lastIndexOf("/*") + 1 ||
		sql.includes("\\") ||
		(client === "psql" && /\bprogram\b/i.test(sql)) ||
		(client === "sqlite3" && /^\s*\.|\bedit\b/im.test(sql)) ||
		(isMysqlClient(client) && /\b(?:system|source|tee|pager|edit|delimiter)\b/i.test(sql));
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
	return COMMAND_SEPARATORS.has(tokens[index]!) && isShellOperator(tokens, index);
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
		if (COMMAND_WORD_PREFIXES.has(word) || ANY_WORD_WRAPPERS.has(word)) {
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
	operandsBeforeCommand?: number;
}

const WRAPPER_DURATION = /^(?:[0-9]*\.?[0-9]+[smhd]?|infinity|inf)$/;

const SUDO_LONG_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--user", "--group", "--host", "--prompt", "--close-from", "--role", "--type",
	"--command-timeout", "--other-user", "--chdir", "--chroot", "--auth-type", "--login-class",
]);

const WRAPPER_ARGUMENT_SPECS: ReadonlyMap<string, WrapperArgumentSpec> = new Map([
	["sudo", { shortValueLetters: "acugChDpRrtTU", longValueOptions: SUDO_LONG_VALUE_OPTIONS, durationBeforeCommand: false }],
	["env", { shortValueLetters: "auCP", longValueOptions: new Set(["--argv0", "--unset", "--chdir"]), durationBeforeCommand: false }],
	["timeout", { shortValueLetters: "sk", longValueOptions: new Set(["--signal", "--kill-after"]), durationBeforeCommand: true }],
	["nice", { shortValueLetters: "n", longValueOptions: new Set(["--adjustment"]), durationBeforeCommand: false }],
	["nohup", { shortValueLetters: "", longValueOptions: new Set<string>(), durationBeforeCommand: false }],
	["ionice", { shortValueLetters: "cnpPu", longValueOptions: new Set(["--class", "--classdata", "--pid", "--pgid", "--uid"]), durationBeforeCommand: false }],
	["time", { shortValueLetters: "fo", longValueOptions: new Set(["--format", "--output"]), durationBeforeCommand: false }],
	["stdbuf", { shortValueLetters: "ioe", longValueOptions: new Set(["--input", "--output", "--error"]), durationBeforeCommand: false }],
	["setsid", { shortValueLetters: "", longValueOptions: new Set<string>(), durationBeforeCommand: false }],
	["doas", { shortValueLetters: "aCu", longValueOptions: new Set<string>(), durationBeforeCommand: false }],
	["flock", { shortValueLetters: "wE", longValueOptions: new Set(["--timeout", "--wait", "--conflict-exit-code"]), durationBeforeCommand: false, operandsBeforeCommand: 1 }],
	["caffeinate", { shortValueLetters: "tw", longValueOptions: new Set<string>(), durationBeforeCommand: false }],
	["watch", { shortValueLetters: "nqs", longValueOptions: new Set(["--interval", "--equexit", "--shotsdir"]), durationBeforeCommand: false }],
	["command", { shortValueLetters: "", longValueOptions: new Set<string>(), durationBeforeCommand: false }],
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
			if (token === "command" && hasNonRunningOption(tokens, position, target + 1)) return head(token, position);
			const spec = WRAPPER_ARGUMENT_SPECS.get(token)!;
			let cursor = position + 1;
			let optionsEnded = false;
			let operandsToSkip = spec.operandsBeforeCommand ?? 0;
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
				if (operandsToSkip > 0) {
					operandsToSkip--;
					cursor++;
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

function substitutionStart(tokens: readonly string[], close: number): number | null {
	let depth = 0;
	for (let k = close; k >= 0; k--) {
		if (tokens[k] === ")") depth++;
		else if (tokens[k] === "(" && --depth === 0) {
			const previous = tokens[k - 1] ?? "";
			return previous.endsWith("$") || previous === "<" || previous === ">" ? k - 1 : null;
		}
	}
	return null;
}

function closesSubstitution(tokens: readonly string[], close: number): boolean {
	return substitutionStart(tokens, close) !== null;
}

export function isWrappedCommandWord(tokens: readonly string[], index: number): boolean {
	const start = simpleCommandStart(tokens, index);
	const previous = tokens[start - 1];
	if (previous === ">" || previous === ">>" || (previous === ")" && closesSubstitution(tokens, start - 1))) return false;
	return commandHeadAt(tokens, index)?.index === index;
}

const REDIRECTIONS_BEFORE_MARK: ReadonlySet<string> = new Set([">", ">>", "2>", "2>>", "<"]);

const NON_RUNNING_WRAPPER_OPTIONS: ReadonlyMap<string, { letters: string; long: ReadonlySet<string> }> = new Map([
	["command", { letters: "vV", long: new Set<string>() }],
	["sudo", { letters: "el", long: new Set(["--edit", "--list"]) }],
]);

function hasNonRunningOption(tokens: readonly string[], start: number, end: number): boolean {
	for (let k = start; k < end; k++) {
		const nonRunning = NON_RUNNING_WRAPPER_OPTIONS.get(tokens[k]!);
		if (nonRunning === undefined) continue;
		const valueLetters = WRAPPER_ARGUMENT_SPECS.get(tokens[k]!)!.shortValueLetters;
		for (let j = k + 1; j < end && tokens[j]!.startsWith("-") && tokens[j] !== "--"; j++) {
			const option = tokens[j]!;
			if (nonRunning.long.has(option)) return true;
			if (option.startsWith("--")) continue;
			for (const letter of option.slice(1)) {
				if (nonRunning.letters.includes(letter)) return true;
				if (valueLetters.includes(letter)) break;
			}
			if (shortOptionConsumesNext(option, valueLetters)) j++;
		}
	}
	return false;
}

export function runsAsCommandWord(tokens: readonly string[], index: number): boolean {
	const start = simpleCommandStart(tokens, index);
	const previous = tokens[start - 1];
	if (previous !== undefined) {
		if (previous === ")" || isEscapedOrQuotedOperator(tokens, start - 1)) return false;
		if (previous === "(" && tokens[start - 2]?.endsWith("=")) return false;
		if ((previous === "|" || previous === "&") && REDIRECTIONS_BEFORE_MARK.has(tokens[start - 2] ?? "")) return false;
	}
	return isWrappedCommandWord(tokens, index) && !hasNonRunningOption(tokens, start, index);
}

export function normalizeSystemCommandWords(tokens: string[]): string[] {
	for (let i = 0; i < tokens.length; i++) {
		const name = systemPathCommandName(tokens[i]!);
		if (name === null || (name !== "p4" && !isKnownCommandWord(name))) continue;
		if (isGluedToPrevious(tokens, i) || isGluedToPrevious(tokens, i + 1) || !runsAsCommandWord(tokens, i)) continue;
		if (tokens.slice(simpleCommandStart(tokens, i), i).includes("parallel")) continue;
		tokens[i] = name;
	}
	return tokens;
}

const PLAIN_WORD = /^[A-Za-z0-9_./][A-Za-z0-9_./-]*$/;

function commandName(token: string): string {
	return token.slice(token.lastIndexOf("/") + 1);
}

function launchesAnotherCommand(tokens: readonly string[], head: number, target: number): boolean {
	const name = commandName(tokens[head]!);
	if (name === "find") return tokens.slice(head + 1, target).some((token) => FIND_EXEC_FLAGS.has(token));
	if (name !== "chroot") return COMMAND_LAUNCHERS.has(name);
	const root = tokens[head + 1] ?? "";
	const command = tokens[head + 2] ?? "";
	return (
		head + 2 >= target ||
		!PLAIN_WORD.test(root) ||
		!PLAIN_WORD.test(command) ||
		joinedWord(tokens, head + 1).end !== head + 2 ||
		COMMAND_LAUNCHERS.has(commandName(command))
	);
}

export function hasUnverifiableWrapperWords(tokens: readonly string[], index: number): boolean {
	let start = simpleCommandStart(tokens, index);
	let target = index;
	let afterSubstitution = false;
	if (tokens[start - 1] === ")") {
		const substitution = substitutionStart(tokens, start - 1);
		if (substitution !== null) {
			target = substitution;
			start = simpleCommandStart(tokens, target);
			afterSubstitution = true;
		}
	}
	const head = commandHeadAt(tokens, target);
	if (head === null) return true;
	if (head.index === target) return afterSubstitution;
	if (launchesAnotherCommand(tokens, head.index, target)) return true;
	const end = joinedWord(tokens, head.index).end;
	let scanStart = start;
	while (scanStart < head.index && ASSIGNMENT_PREFIX.test(tokens[scanStart]!)) scanStart = joinedWord(tokens, scanStart).end;
	for (let k = scanStart; k < end && k < target; k++) {
		const token = tokens[k]!;
		if (
			token === "" ||
			isAttachedValue(tokens, k) ||
			isGluedToPrevious(tokens, k) ||
			isExpandableToken(token) ||
			hasTokenShellVariable(token) ||
			(token.endsWith("$") && tokens[k + 1] === "(")
		) return true;
	}
	return afterSubstitution && WRAPPER_ARGUMENT_SPECS.has(head.word);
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

export function isKnownCommandWord(word: string): boolean {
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
		HTTP_CLIENT_COMMANDS.has(word) ||
		NETWORK_GUARD_CLIENTS.has(word) ||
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
	if (previous !== undefined && (WRITE_REDIRECT_OPERATORS.has(previous) || previous === "<" || previous === "<<")) return true;
	if (
		(previous === "|" || previous === "&") &&
		(tokens[index - 2] === ">" || tokens[index - 2] === "2>") &&
		!isEscapedOrQuotedOperator(tokens, index - 1) &&
		!isEscapedOrQuotedOperator(tokens, index - 2)
	) {
		if (previous === "&") {
			const word = joinedWord(tokens, index).word;
			if (/^\d+$/.test(word) || word === "-") return false;
		}
		return true;
	}
	return false;
}

function runsAsLineCommand(tokens: readonly string[], index: number): boolean {
	return !isRedirectTarget(tokens, index) && isRunAsCommand(tokens, index);
}

function hasLineDataExecutor(tokens: readonly string[], ignored?: number): boolean {
	return hasExecRedirect(tokens) || tokens.some((token, index) =>
		index !== ignored && (token === "." || LINE_EXECUTORS.has(commandName(token))),
	);
}

function isCatHereStringData(tokens: readonly string[], index: number): boolean {
	let start = index;
	while (start > 0 && isGluedToPrevious(tokens, start)) start--;
	const end = joinedWord(tokens, start).end;
	for (let k = start; k < end; k++) {
		if (isExpandableToken(tokens[k]!) || tokens[k]!.includes("`")) return false;
	}
	return tokens[start - 2] === "<<" &&
		tokens[start - 1] === "<" &&
		commandHeadAt(tokens, start)?.word === "cat" &&
		!hasLineDataExecutor(tokens) &&
		!textOutputIsCaptured(tokens, simpleCommandStart(tokens, start), start);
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
	return textConstructs(tokens)?.filter((construct) => construct.start < target && construct.close > target) ?? null;
}

function textConstructs(tokens: readonly string[]): TextConstruct[] | null {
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
	return closed;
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
	const first = token
		.split(/\s+/)
		.map((word) => word.replace(/["'\\]/g, ""))
		.find((word) => word.length > 0 && word !== "!" && !ASSIGNMENT_PREFIX.test(word));
	return first === undefined ? undefined : (systemPathCommandName(first) ?? first);
}

function startsWithKnownCommand(token: string): boolean {
	const first = leadingWord(token);
	return first !== undefined && isKnownCommandWord(first);
}

function reachedThroughSymbolicLink(resolvedFile: string, boundaryCwd: string): boolean {
	const boundary = boundaryCwd.replace(/\/+$/, "");
	const target = resolvedFile.replace(/\/+$/, "");
	if (!target.startsWith(`${boundary}/`)) return true;
	let prefix = boundary;
	for (const segment of target.slice(boundary.length + 1).split("/")) {
		prefix = `${prefix}/${segment}`;
		try {
			if (lstatSync(prefix).isSymbolicLink()) return true;
		} catch (error) {
			return (error as NodeJS.ErrnoException).code !== "ENOENT";
		}
	}
	return false;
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

	const { writeTargets, redirectTargets, outputOptionTargets, clusterOptionTargets } = collectWriteTargetIndices(tokens, xargsDelegate);
	const ddInputTargets = collectDdInputTargets(tokens, xargsDelegate);
	const gitMessageIndices = collectGitMessageIndices(tokens);
	const { endpointIndices, atFilePaths } = collectApiEndpointIndices(tokens);
	const depotSpecIndices = collectPerforceDepotSpecIndices(tokens);
	const nonFileScriptIndices = new Set<number>();
	const patternIndices = new Set<number>();
	const programIndices = new Map<number, ProgramLanguage>();
	const sqlInlineIndices = new Map<number, { client: string; text: string }>();
	const sqlInlineClients = new Set<number>();
	const writtenOperands = collectWrittenOperands(
		tokens,
		(words, target) => commandHeadAt(words, target, xargsDelegate),
		findPlaceholderCandidates,
	);
	const cursor = createCommandTokenCursor<CwdState<string>>(tokens, initialCwdState(cwd));
	/** Every directory a `cd`/`pushd` of this command line may have moved to: where `popd` can return. */
	let visited: readonly string[] = [cwd];
	const pushdStack: CwdState<string>[] = [];
	const checkedAsWord = new Set<number>();
	const findPlaceholderIndices = new Set<number>();
	const xargsPlaceholderIndices = new Set<number>();
	const literalAssignments = new Map<string, string>();
	let acceptsInitialAssignments = true;
	let tildeScope = { end: 0, relative: false };
	const consumedTexts = collectConsumedTexts(tokens);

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
		if (state.unresolved) return tooManyWorkingDirectories();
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
		const checkOperandPath = (p: string, access: WorkdirAccess, index: number): CheckResult => {
			const resolvesToNull = access === "read" && cwds.every((candidate) => {
				const resolved = resolvePath(p, candidate);
				return resolved !== null && isNullDevice(resolved);
			});
			if (resolvesToNull) {
				const head = commandHeadAt(tokens, index, xargsDelegate);
				if (head !== null && NULL_DEVICE_READ_COMMANDS.has(head.word)) return SAFE;
			}
			return checkPath(p, access);
		};
		const checkNested = (command: string, runsSubstitutions = true): CheckResult =>
			forEachCwd((candidate) => checkCommandWorkdir(command, candidate, depth + 1, runsSubstitutions));

		for (const path of writtenOperands.get(i) ?? []) {
			const result = checkPath(path, "write");
			if (result.dangerous && !checkPath(path, "read").dangerous) return result;
		}

		for (const { consumer, text } of consumedTexts.get(i) ?? []) {
			if (consumer === "shell") {
				const result = checkNested(text);
				if (result.dangerous && !checkNested(text.replace(ESCAPED_WORD, "_")).dangerous) return result;
				continue;
			}
			for (const word of unescapedConsumerWords(text, consumer)) {
				if (!looksLikePath(word) || (hasShellVariable(word) && !/^[/~]/.test(word))) continue;
				const result = checkPath(word, "read");
				if (result.dangerous) return result;
			}
		}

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

		if (startsCommand || (!suppressProgramMetadataRules && followsShellKeyword(tokens, i) && ["js", "python"].includes(interpreterLanguage(token) ?? ""))) {
			const operands = classifyProgramOperands(tokens, i);
			if (operands !== null) {
				for (const index of operands.patternIndices) patternIndices.add(index);
				for (const [index, language] of operands.programIndices) programIndices.set(index, language);
			}
		}
		if (SQL_CLIENTS[token] !== undefined && (isRunAsCommand(tokens, i) || isLaunchedSqlClient(tokens, i)) && !sqlInlineClients.has(i)) {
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
				for (const match of sqlInline.text.matchAll(GLUED_SQL_STRING)) {
					const path = match[1]!.replaceAll("''", "'");
					if (!isAbsolute(path)) continue;
					const gluedPath = forEachCwd((candidate) => checkCommandPath(path, candidate, boundaryCwd, "read"));
					if (gluedPath.dangerous) return gluedPath;
				}
				if (!result.dangerous) continue;
			}
		}

		const language = programIndices.get(i);
		if (language !== undefined && !expands) {
			const program = programText(token);
			if (language === "js" || language === "python") {
				const root = joinedProgramOutsideRoot(program, language);
				if (root !== null) return block(`inline program joins ${root} to a path outside the working directory`);
				if (!isGluedToPrevious(tokens, i) && isGluedToPrevious(tokens, i + 1)) {
					const wholeRoot = joinedProgramOutsideRoot(programText(joinedWord(tokens, i).word), language);
					if (wholeRoot !== null) return block(`inline program joins ${wholeRoot} to a path outside the working directory`);
				}
			}
			if (language === "js" || language === "python") {
				const result = forEachCwd((candidate) => checkProgramCalls(programText(joinedWord(tokens, i).word), language, candidate, boundaryCwd, depth));
				if (result.dangerous) return result;
			}
			const head = commandHeadAt(tokens, i);
			const literals = extractProgramLiterals(
				program,
				language,
				depth === 0 &&
					!hasLineDataExecutor(tokens, head?.index) &&
					!textOutputIsCaptured(tokens, simpleCommandStart(tokens, i), i),
			);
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
				return block(UNVERIFIABLE_SED_SCRIPT);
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
				const access = redirectTargets.has(i) ? "redirect" : written ? "write" : "read";
				const r = checkOperandPath(word, access, i);
				if (r.dangerous) return r;
				// The fragments are not paths of their own: `sr'c'/a.ts` does not name `/a.ts`.
				for (let k = i; k < end; k++) checkedAsWord.add(k);
			}
		}

		// An argument that merely reads `cd` (`echo cd a/b`) is not a directory change.
		if ((token === "cd" || token === "pushd") && isCommandPosition(tokens, i)) {
			const cd = parseCdOperands(tokens, i);
			const first = tokens[i + 1];
			const plainPushd = token !== "pushd" || (
				cd.target !== null &&
				cd.operands === 1 &&
				!cd.previous &&
				!cd.stackEntry &&
				first !== undefined &&
				!first.startsWith("-") &&
				joinedWord(tokens, i + 1).end === cd.end
			);
			if (token === "pushd" && !plainPushd) pushdStack.length = 0;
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
			if (token === "pushd" && plainPushd) pushdStack.push(state);
			const next = applyCd(tokens, i, cd.end, state, (candidate) => resolvePath(literalTarget, candidate) ?? candidate);
			if (next.unresolved) return tooManyWorkingDirectories();
			const mergedVisited = unionCandidates(visited, next.chain);
			if (mergedVisited === null) return tooManyWorkingDirectories();
			visited = mergedVisited;
			cursor.setCurrentCwd(next);
			cursor.skipTo(cd.end);
			continue;
		}

		if (token === "popd" && isCommandPosition(tokens, i)) {
			const popd = parseCdOperands(tokens, i);
			const before = controlOperatorBefore(tokens, i);
			const reached = before === null || before === ";" || before === "&&" || before === "(";
			const previous = reached && popd.end === i + 1 ? pushdStack.at(-1) : undefined;
			if (previous !== undefined) {
				pushdStack.pop();
				if (controlOperatorAfter(tokens, popd.end) === "&&") {
					const chain = unionCandidates(state.chain, previous.cwds);
					if (chain === null) return tooManyWorkingDirectories();
					cursor.setCurrentCwd({ cwds: previous.cwds, chain, unresolved: false });
					cursor.skipTo(popd.end);
					continue;
				}
			}
			const all = unionCandidates(cwds, visited);
			if (all === null) return tooManyWorkingDirectories();
			const chain = unionCandidates(state.chain, all);
			if (chain === null) return tooManyWorkingDirectories();
			cursor.setCurrentCwd({ cwds: all, chain, unresolved: false });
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

		// `make -C..`, `tar -C/`: the directory attached to `-C` is a path.
		const attachedDirectory = /^-C(.*\D.*)$/s.exec(token);
		if (attachedDirectory) {
			const r = checkPath(attachedDirectory[1]!, "read");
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
			if (depth === 0 && isCatHereStringData(tokens, i)) continue;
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
			if (!r.dangerous) continue;
		}

		// A write target is a path even when it has no `/` (`mv .git x`, `dd of=.git/index`): the
		// VCS metadata protection must see it. `of=` is dd's operand prefix, not part of the path.
		const expandedToken = expandLiteralAssignments(token, literalAssignments);
		const writeOperand = writeTargets.has(i) && (!hasShellVariable(token) || expandedToken !== token);
		let relativeQuotedTilde = false;
		if (depth === 0 && quotedTildeIsLiteral && startsWithQuotedTilde(tokens, i)) {
			if (i >= tildeScope.end) {
				const end = simpleCommandEnd(tokens, i);
				const relative = !simpleCommandHasExecutor(tokens, simpleCommandStart(tokens, i), end)
					&& !PATH_SENSITIVE_COMMANDS.has(commandHeadAt(tokens, i, xargsDelegate)?.word ?? "");
				tildeScope = { end, relative };
			}
			relativeQuotedTilde = tildeScope.relative;
		}
		const pathToken = writeOperand && expandedToken.startsWith("of=")
			? expandedToken.slice("of=".length)
			: relativeQuotedTilde
				? `./${expandedToken}`
				: expandedToken;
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
			const r = checkOperandPath(pathToken, access, i);
			if (r.dangerous) return r;
			continue;
		}
	}

	return SAFE;
}

const STDIN_SHELL_COMMANDS: ReadonlySet<string> = new Set([...SHELL_COMMANDS, "ash", "csh", "tcsh", "mksh", "rbash"]);

const CONSUMER_REDIRECT_OPERATORS: ReadonlySet<string> = new Set([">", ">>", "<", "<<", "2>", "2>>"]);

const ASSIGNMENT_BUILTINS: ReadonlySet<string> = new Set(["export", "declare", "typeset", "local", "readonly"]);

const MAX_CONSUMED_LENGTH = 100_000;

const STDIN_FILTERS: ReadonlyMap<string, number> = new Map([
	["cat", 0], ["sort", 0], ["uniq", 0], ["head", 0], ["tail", 0], ["grep", 1], ["sed", 1], ["tr", 2], ["tee", Infinity],
]);

const FIRST_SHELL_VARIABLE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/y;

const ESCAPED_WORD = /[^\s'"`;|&<>()\\]*\\[^][^\s'"`;|&<>()\\]*/g;

type Consumer = "shell" | "xargs" | "read";

interface ConsumedText {
	consumer: Consumer;
	text: string;
}

interface FirstShellText {
	text: string;
	usesVariable: boolean;
}

function consumerName(token: string): string {
	return commandName(token).toLowerCase().replace(/\.exe$/, "");
}

function firstShellText(tokens: readonly string[], index: number, variables: ReadonlyMap<string, string>): FirstShellText | null {
	const origin = tokenSource(tokens);
	const start = origin?.starts[index];
	if (origin === undefined || start === undefined) return null;
	const source = origin.text;
	let text = "";
	let usesVariable = false;
	let quote: "'" | '"' | "$'" | null = null;
	for (let i = start; i < source.length; i++) {
		const character = source[i]!;
		const next = source[i + 1] ?? "";
		if (quote === null && /[\s|&;<>()]/.test(character)) break;
		if (quote === "'" || quote === "$'") {
			if (character === "'") quote = null;
			else if (quote === "$'" && character === "\\" && (next === "\\" || next === "'")) text += source[++i];
			else text += character;
		} else if (character === "\\") {
			if (next !== "\n") text += quote === '"' && !/[$`"\\]/.test(next) ? character + next : next;
			i++;
		} else if (character === '"') {
			quote = quote === null ? '"' : null;
		} else if (quote === null && character === "'") {
			quote = "'";
		} else if (quote === null && character === "$" && next === "'") {
			quote = "$'";
			i++;
		} else if (character === "`" || (character === "$" && next === "(")) {
			return null;
		} else if (character === "$") {
			FIRST_SHELL_VARIABLE.lastIndex = i;
			const match = FIRST_SHELL_VARIABLE.exec(source);
			if (match === null) {
				text += character;
				continue;
			}
			const name = match[1] ?? match[2]!;
			const value = variables.get(name);
			usesVariable ||= value !== undefined;
			text += value ?? (name === "HOME" ? match[0] : "_");
			if (text.length > MAX_CONSUMED_LENGTH) return null;
			i = FIRST_SHELL_VARIABLE.lastIndex - 1;
		} else {
			text += character;
		}
	}
	return text.length > MAX_CONSUMED_LENGTH ? null : { text, usesVariable };
}

function isConsumerRedirectStart(tokens: readonly string[], index: number): boolean {
	const token = tokens[index]!;
	if (CONSUMER_REDIRECT_OPERATORS.has(token)) return true;
	return token === "&" && (tokens[index + 1] === ">" || tokens[index + 1] === ">>");
}

function skipConsumerRedirect(tokens: readonly string[], index: number): number {
	let cursor = tokens[index] === "&" ? index + 1 : index;
	cursor += tokens[cursor] === "<<" && tokens[cursor + 1] === "<" ? 2 : 1;
	if (tokens[cursor] === "&") cursor++;
	return cursor < tokens.length ? joinedWord(tokens, cursor).end : cursor;
}

function argumentIndices(tokens: readonly string[], head: number): number[] {
	const indices: number[] = [];
	const end = textCommandOutputEnd(tokens, head);
	for (let index = joinedWord(tokens, head).end; index < end;) {
		if (isConsumerRedirectStart(tokens, index)) {
			index = skipConsumerRedirect(tokens, index);
		} else if (/^\d+$/.test(tokens[index]!) && CONSUMER_REDIRECT_OPERATORS.has(tokens[index + 1] ?? "")) {
			index++;
		} else if (tokens[index] === "(") {
			let depth = 0;
			do {
				if (tokens[index] === "(") depth++;
				else if (tokens[index] === ")") depth--;
				index++;
			} while (index < end && depth > 0);
		} else {
			indices.push(index);
			index = joinedWord(tokens, index).end;
		}
	}
	return indices;
}

function shellReadsStdin(tokens: readonly string[], head: number): boolean {
	const args = argumentIndices(tokens, head);
	for (let k = 0; k < args.length; k++) {
		const word = tokens[args[k]!]!;
		if (/^-[A-Za-z]*c[A-Za-z]*$/.test(word)) return false;
		if (/^-[A-Za-z]*s[A-Za-z]*$/.test(word)) return true;
		if (/^-[A-Za-z]*[oO]$/.test(word)) k++;
		else if (!word.startsWith("-") || word === "--") return false;
	}
	return true;
}

function xargsKeepsBackslashes(tokens: readonly string[], head: number): boolean {
	const args = argumentIndices(tokens, head);
	const command = xargsCommandIndex(tokens, head + 1, textCommandOutputEnd(tokens, head));
	return args.some((index) => {
		if (command >= 0 && index >= command) return false;
		const cluster = /^-([^-aEeIiLnPsRSJd]*)(d?)/.exec(tokens[index]!);
		return /^--(?:null$|delimiter)/.test(tokens[index]!) || cluster?.[1]!.includes("0") === true || cluster?.[2] === "d";
	});
}

function readKeepsBackslashes(tokens: readonly string[], head: number): boolean {
	const args = argumentIndices(tokens, head);
	for (let k = 0; k < args.length; k++) {
		const word = tokens[args[k]!]!;
		if (!word.startsWith("-") || word === "--") return false;
		if (word.slice(1).split(/[adinNptu]/)[0]!.includes("r")) return true;
		if (shortOptionConsumesNext(word, "adinNptu")) k++;
	}
	return false;
}

function commandStart(tokens: readonly string[], index: number): number {
	let start = index;
	while (start > 0) {
		const redirects = tokens[start - 1] === "&" && (CONSUMER_REDIRECT_OPERATORS.has(tokens[start - 2] ?? "") || tokens[start]?.startsWith(">"));
		if (!redirects && isSimpleCommandSeparator(tokens, start - 1)) break;
		start--;
	}
	return start;
}

function redirectsStdin(tokens: readonly string[], from: number): boolean {
	const words = tokens.slice(from, textCommandOutputEnd(tokens, from));
	return words.includes("<") || words.includes("<<");
}

function passesStdinOn(tokens: readonly string[], start: number): boolean {
	const head = commandWordOf(tokens, start, textCommandOutputEnd(tokens, start));
	const name = consumerName(tokens[head] ?? "");
	const operands = STDIN_FILTERS.get(name);
	if (operands === undefined || redirectsStdin(tokens, start)) return false;
	const args = argumentIndices(tokens, head).map((index) => tokens[index]!);
	if (name === "grep" && args.some((word) => /^-[A-Za-z]*[rR]|recursive$/.test(word))) return false;
	return args.filter((word) => !/^(?:-.*|\d+)$/.test(word)).length <= operands;
}

function readsStdinOf(tokens: readonly string[], consumer: number, from: number, constructs: readonly TextConstruct[]): boolean {
	let current = commandStart(tokens, consumer);
	if (redirectsStdin(tokens, current)) return false;
	let bound = consumer;
	for (;;) {
		let stage = current;
		while (stage > from && (tokens[stage - 1] === "|" || (tokens[stage - 1] === "&" && tokens[stage - 2] === "|"))) {
			stage = commandStart(tokens, tokens[stage - 1] === "|" ? stage - 1 : stage - 2);
		}
		if (stage !== current && !passesStdinOn(tokens, stage)) return false;
		const construct = constructs
			.filter((candidate) => candidate.start > from && candidate.start < bound && candidate.close > consumer)
			.sort((a, b) => b.start - a.start)[0];
		if (construct === undefined) return true;
		if (tokens[construct.start - 1]?.endsWith("$") || redirectsStdin(tokens, construct.close + 1)) return false;
		current = bound = construct.start;
	}
}

function consumersBetween(tokens: readonly string[], from: number, to: number, constructs?: readonly TextConstruct[]): Consumer[] {
	const consumers: Consumer[] = [];
	for (let index = from; index < to; index++) {
		const name = consumerName(tokens[index]!);
		if (name !== "xargs" && name !== "read" && !STDIN_SHELL_COMMANDS.has(name)) continue;
		if (!isWrappedCommandWord(tokens, index)) continue;
		if (constructs !== undefined && !readsStdinOf(tokens, index, from, constructs)) continue;
		if (name === "xargs") {
			if (!xargsKeepsBackslashes(tokens, index)) consumers.push("xargs");
		} else if (name === "read") {
			if (!readKeepsBackslashes(tokens, index)) consumers.push("read");
		} else if (shellReadsStdin(tokens, index)) {
			consumers.push("shell");
		}
	}
	return consumers;
}

function pipeConsumers(tokens: readonly string[], head: number, constructs: readonly TextConstruct[]): Set<Consumer> {
	const consumers = new Set<Consumer>();
	const follow = (from: number) => {
		let end = textCommandOutputEnd(tokens, from);
		while (tokens[end] === "|") {
			const start = tokens[end + 1] === "&" ? end + 2 : end + 1;
			const construct = constructs.find((candidate) => candidate.start === start);
			const after = construct === undefined ? start : construct.close + 1;
			end = textCommandOutputEnd(tokens, after);
			if (construct !== undefined && redirectsStdin(tokens, after)) continue;
			for (const consumer of consumersBetween(tokens, start, construct?.close ?? end, constructs)) consumers.add(consumer);
		}
	};
	follow(head);
	const enclosing = constructs
		.filter((construct) => construct.start < head && construct.close > head)
		.sort((a, b) => b.start - a.start);
	for (const construct of enclosing) {
		follow(construct.close + 1);
		const opener = construct.start - 1;
		if (tokens[opener]?.endsWith("$") && simpleCommandStart(tokens, opener) !== opener) break;
	}
	return consumers;
}

function hereStringConsumers(tokens: readonly string[], redirect: number, constructs: readonly TextConstruct[]): Consumer[] {
	const start = commandStart(tokens, redirect);
	const close = tokens[start - 1] === ")" ? start - 1 : start;
	const construct = constructs.find((candidate) => candidate.close === close);
	if (construct === undefined) return consumersBetween(tokens, start, redirect);
	return consumersBetween(tokens, construct.start, construct.close, constructs);
}

function firstShellWords(tokens: readonly string[], indices: readonly number[], variables: ReadonlyMap<string, string>): FirstShellText[] {
	const words: FirstShellText[] = [];
	let length = 0;
	for (const index of indices) {
		const word = firstShellText(tokens, index, variables);
		if (word === null) continue;
		length += word.text.length + 1;
		if (length > MAX_CONSUMED_LENGTH) return [];
		words.push(word);
	}
	return words;
}

function printedText(tokens: readonly string[], head: number, variables: ReadonlyMap<string, string>): string {
	const words = firstShellWords(tokens, argumentIndices(tokens, head), variables).map((word) => word.text);
	const isPrintf = consumerName(tokens[head]!) === "printf";
	let interprets = isPrintf;
	while (!isPrintf && /^-[neE]+$/.test(words[0] ?? "")) interprets = words.shift()!.includes("e") || interprets;
	const plainFormat = isPrintf && words.length > 1 && /^(?:%[sb]|\\[nt]|\s)*$/.test(words[0]!);
	const text = plainFormat ? words.slice(1).join("\n") : words.join(" ");
	return interprets ? text.replace(/(?<!\\)\\n/g, "\n").replace(/(?<!\\)\\t/g, "\t") : text;
}

function collectConsumedTexts(tokens: readonly string[]): Map<number, ConsumedText[]> {
	const consumed = new Map<number, ConsumedText[]>();
	if (!tokenSource(tokens)?.text.includes("\\")) return consumed;
	let variables = new Map<string, string>();
	const scopes: Map<string, string>[] = [];
	const constructs = textConstructs(tokens) ?? [];
	const add = (index: number, consumers: Iterable<Consumer>, text: string) => {
		if (!text.includes("\\")) return;
		for (const consumer of new Set(consumers)) consumed.set(index, [...(consumed.get(index) ?? []), { consumer, text }]);
	};
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (token === "(" && isShellOperator(tokens, index)) scopes.push(new Map(variables));
		if (token === ")" && isShellOperator(tokens, index)) variables = scopes.pop() ?? variables;
		if (token === "for") variables.delete(tokens[index + 1] ?? "");
		if (ASSIGNMENT_PREFIX.test(token) && !isGluedToPrevious(tokens, index)) {
			const start = simpleCommandStart(tokens, index);
			const end = simpleCommandEnd(tokens, index);
			const command = commandWordOf(tokens, start, end);
			if (command < end && !ASSIGNMENT_BUILTINS.has(tokens[command]!)) continue;
			const word = firstShellText(tokens, index, variables);
			const name = ASSIGNMENT_PREFIX.exec(token)![1]!;
			if (word === null) {
				variables.delete(name);
				continue;
			}
			const value = word.text.slice(word.text.indexOf("=") + 1);
			const earlier = /^(?:&&|\|\|)$/.test(tokens[start - 1] ?? "") ? variables.get(name) : undefined;
			const kept = earlier === undefined ? value : `${earlier}\n${value}`;
			if (kept.length > MAX_CONSUMED_LENGTH) variables.delete(name);
			else variables.set(name, kept);
			continue;
		}
		if (token === "<<<" || (token === "<<" && tokens[index + 1] === "<")) {
			const target = index + (token === "<<<" ? 1 : 2);
			const word = firstShellText(tokens, target, variables);
			if (word !== null) add(target, hereStringConsumers(tokens, index, constructs), word.text);
			index = target - 1;
			continue;
		}
		const name = consumerName(token);
		if ((name === "read" || name === "unset") && isWrappedCommandWord(tokens, index)) {
			for (const arg of argumentIndices(tokens, index)) variables.delete(tokens[arg]!);
		}
		const isShell = STDIN_SHELL_COMMANDS.has(name);
		if (!isShell && name !== "eval" && !TEXT_COMMANDS.has(name)) continue;
		if (!isWrappedCommandWord(tokens, index) && !(name === "eval" && isCommandPosition(tokens, index))) continue;
		if (TEXT_COMMANDS.has(name)) {
			const consumers = pipeConsumers(tokens, index, constructs);
			if (consumers.size > 0) add(index, consumers, printedText(tokens, index, variables));
			continue;
		}
		const args = argumentIndices(tokens, index);
		const flag = isShell ? args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(tokens[arg]!)) : -1;
		if (isShell && flag < 0) continue;
		const script = tokens[args[flag + 1] ?? -1] === "--" ? flag + 2 : flag + 1;
		const known = firstShellWords(tokens, isShell ? args.slice(script, script + 1) : args, variables);
		if (known.some((word) => word.usesVariable)) add(index, ["shell"], known.map((word) => word.text).join(" "));
	}
	return consumed;
}

function unescapedConsumerWords(text: string, consumer: "xargs" | "read"): string[] {
	const words: string[] = [];
	let word = "";
	let escaped = false;
	let quote: string | null = null;
	const flush = () => {
		if (escaped) words.push(word);
		word = "";
		escaped = false;
	};
	for (let i = 0; i < text.length; i++) {
		const character = text[i]!;
		if (quote !== null) {
			if (character === quote) quote = null;
			else {
				escaped ||= character === "\\";
				word += character === "\\" ? "" : character;
			}
		} else if (character === "\\") {
			escaped = true;
			word += text[++i] ?? "";
		} else if (consumer === "xargs" && (character === "'" || character === '"')) {
			quote = character;
		} else if (/\s/.test(character)) {
			flush();
		} else {
			word += character;
		}
	}
	flush();
	return words;
}

const nestedVerdicts = new NestedVerdicts();

export function checkCommandWorkdir(
	command: string,
	cwd: string,
	depth = 0,
	runsSubstitutions = true,
	shellExpandsQuotedTilde = false,
): CheckResult {
	if (depth === 0) quotedTildeIsLiteral = !shellExpandsQuotedTilde && !lineMayExpandQuotedTilde(command);
	return nestedVerdicts.get(depth, `${cwd}\0${runsSubstitutions}\0${suppressProgramMetadataRules ? 1 : 0}\0${command}`, () =>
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
		(body, data = false) => {
			const previous = suppressProgramMetadataRules;
			suppressProgramMetadataRules = previous || data;
			try {
				return checkCommandWorkdir(body, cwd, depth + 1);
			} finally {
				suppressProgramMetadataRules = previous;
			}
		},
		undefined,
		(scan) => {
			for (const literal of scan.literals) {
				const r = checkProgramLiteral(literal, cwd, cwd, depth);
				if (r.dangerous) return r;
			}
			if (scan.scriptFile === null) {
				for (const specifier of scan.specifiers) {
					const r = checkProgramLiteral(specifier, cwd, cwd, depth);
					if (r.dangerous) return r;
				}
				return SAFE;
			}
			const resolved = resolvePath(scan.scriptFile, cwd);
			if (resolved === null || reachedThroughSymbolicLink(resolved, cwd)) {
				for (const specifier of scan.specifiers) {
					const r = checkProgramLiteral(specifier, cwd, cwd, depth);
					if (r.dangerous) return r;
				}
				return SAFE;
			}
			const scriptFolder = dirname(resolved);
			for (const specifier of scan.specifiers) {
				const r = checkPathInsideWorkdir(specifier, scriptFolder, cwd, "read");
				if (r.dangerous) return r;
			}
			return SAFE;
		},
		runsSubstitutions ? substitution : undefined,
		(program, language) => {
			const root = joinedProgramOutsideRoot(program, language);
			if (root !== null) return block(`interpreter program joins ${root} to a path outside the working directory`);
			return checkProgramCalls(program, language, cwd, cwd, depth);
		},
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
