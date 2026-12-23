import {
	DELEGATION_COMMANDS,
	FILE_READING_COMMANDS,
	FIND_EXEC_FLAGS,
	HEREDOC_EXECUTOR_COMMANDS,
	HTTP_CLIENT_COMMANDS,
	NETWORK_GUARD_CLIENTS,
	PATH_SENSITIVE_COMMANDS,
	POWER_COMMANDS,
	QUOTED_COMMAND_WRAPPERS,
	SHELL_COMMANDS,
	SQL_CLIENT_COMMANDS,
	STRING_EXECUTOR_COMMANDS,
	WRAPPER_COMMANDS,
} from "../config";
import { COMMAND_SEPARATORS } from "../token-segments";
import { isEscapedOrQuotedOperator, isGluedToPrevious, isShellOperator, joinedWord, sliceTokens } from "../tokenizer";
import { systemPathCommandName } from "../system-path-command";
import { interpreterLanguage, isClassifiedToolCommand } from "./program-operands";
import { redirectionEndAt } from "./args";

export const ASSIGNMENT_PREFIX = /^([A-Za-z_][A-Za-z0-9_]*)=/;

export const TEXT_COMMANDS: ReadonlySet<string> = new Set(["echo", "printf"]);

export const XARGS_VALUE_OPTIONS: ReadonlySet<string> = new Set([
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

export const COMMAND_WORD_PREFIXES: ReadonlySet<string> = new Set([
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

export function isSimpleCommandSeparator(tokens: readonly string[], index: number): boolean {
	return COMMAND_SEPARATORS.has(tokens[index]!) && isShellOperator(tokens, index);
}

export function simpleCommandStart(tokens: readonly string[], index: number): number {
	let start = index;
	while (start > 0 && !isSimpleCommandSeparator(tokens, start - 1) && tokens[start - 1] !== ">" && tokens[start - 1] !== ">>") start--;
	return start;
}

export function simpleCommandEnd(tokens: readonly string[], index: number): number {
	let end = index;
	while (end < tokens.length && !isSimpleCommandSeparator(tokens, end)) end++;
	return end;
}

interface WrapperArgumentSpec {
	shortValueLetters: string;
	longValueOptions: ReadonlySet<string>;
	durationBeforeCommand: boolean;
	operandsBeforeCommand?: number;
}

const WRAPPER_DURATION = /^(?:[0-9]*\.?[0-9]+[smhd]?|infinity|inf)$/;

const WRAPPER_VARIABLE_DURATION = /[$`]/;

const SUDO_LONG_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--user", "--group", "--host", "--prompt", "--close-from", "--role", "--type",
	"--command-timeout", "--other-user", "--chdir", "--chroot", "--auth-type", "--login-class",
]);

export const WRAPPER_ARGUMENT_SPECS: ReadonlyMap<string, WrapperArgumentSpec> = new Map([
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

export function shortOptionConsumesNext(token: string, valueLetters: string): boolean {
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

export function xargsCommandIndex(tokens: readonly string[], start: number, end: number): number {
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

function isFindExecTerminator(token: string): boolean {
	return token === ";" || token === "\\;" || token === "+";
}

export interface CommandHead {
	word: string;
	index: number;
	end: number;
	implicitFiles: boolean;
}

export function commandHeadAt(tokens: readonly string[], target: number, xargsDelegate = false, acrossFindTerminators = false): CommandHead | null {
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
				if (spec.durationBeforeCommand && (WRAPPER_DURATION.test(option) || WRAPPER_VARIABLE_DURATION.test(option))) {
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

export function substitutionStart(tokens: readonly string[], close: number): number | null {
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

export function hasNonRunningOption(tokens: readonly string[], start: number, end: number): boolean {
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

const COMMAND_RUNNERS: ReadonlySet<string> = new Set(["doas", "busybox", "chroot"]);

const DIRECTORY_COMMANDS: ReadonlySet<string> = new Set([
	"ls", "dir", "tree", "du", "df", "stat", "file", "tar", "zip",
	"rsync", "make", "chown", "chgrp", "chmod", "mount", "open", "code",
]);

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

function firstWordAfterRedirections(tokens: readonly string[], from: number): number {
	let cursor = from;
	for (;;) {
		const after = redirectionEndAt(tokens, cursor);
		if (after === cursor) return cursor;
		cursor = after;
	}
}

function segmentStart(tokens: readonly string[], index: number): number {
	let start = index;
	while (start > 0 && !isSimpleCommandSeparator(tokens, start - 1)) start--;
	return start;
}

const REDIRECTION_OPERATORS: ReadonlySet<string> = new Set([">", ">>", "<", "<<", "2>", "2>>"]);

function redirectionStartBefore(tokens: readonly string[], index: number): number {
	for (let start = index - 1; start >= 0 && !isSimpleCommandSeparator(tokens, start); start--) {
		if (!REDIRECTION_OPERATORS.has(tokens[start]!) || isEscapedOrQuotedOperator(tokens, start)) continue;
		if (redirectionEndAt(tokens, start) > index) return start;
	}
	return -1;
}

export function isCommandWordBehindPrefixes(tokens: readonly string[], index: number, xargsDelegate = false): boolean {
	if (index >= tokens.length) return false;
	let view = tokens;
	let target = index;
	for (let steps = 0; steps <= tokens.length; steps++) {
		if (firstWordAfterRedirections(view, segmentStart(view, target)) === target) return true;
		const head = commandHeadAt(view, target, xargsDelegate);
		if (head === null || head.index > target) return false;
		if (head.index === target) return redirectionStartBefore(view, target) < 0;
		const redirect = REDIRECTION_OPERATORS.has(view[head.index]!) && !isEscapedOrQuotedOperator(view, head.index)
			? head.index
			: redirectionStartBefore(view, head.index);
		if (redirect < 0) return false;
		const next = firstWordAfterRedirections(view, redirect);
		if (next <= redirect || next > target) return false;
		view = sliceTokens(view, next);
		target -= next;
	}
	return false;
}
