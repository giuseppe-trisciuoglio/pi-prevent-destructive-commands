/**
 * Tracking of the working directory across `cd` in a command line.
 *
 * A `cd` cannot be assumed to take effect: it may fail, run in a pipeline or
 * in the background, or be skipped by `||`. The tracker therefore keeps a set
 * of *candidate* directories; a path is safe only when it is safe for every
 * candidate. A `cd` replaces the candidates only for the `&&` chain that
 * follows it (the next command runs only when it succeeded); when that chain
 * ends, the directories it started from become candidates again.
 */

import { WRAPPER_COMMANDS } from "./config";
import { runsAsCommandWord } from "./rules/workdir-guard";
import { COMMAND_SEPARATORS } from "./token-segments";
import { isEscapedOrQuotedOperator, isGluedToPrevious, isShellOperator, joinedWord, tokenSource } from "./tokenizer";
import { scanShellWords, type ShellScan } from "./rules/shell-words";

export const MAX_CANDIDATE_DIRECTORIES = 4096;

export interface CwdState<T> {
	/** Directories the shell may be in at this point. */
	readonly cwds: readonly T[];
	/** Every directory the current `&&` chain may have been in, `cwds` included. */
	readonly chain: readonly T[];
	readonly unresolved: boolean;
}

export function initialCwdState<T>(cwd: T): CwdState<T> {
	return { cwds: [cwd], chain: [cwd], unresolved: false };
}

export function unionCandidates<T>(...lists: readonly (readonly T[])[]): readonly T[] | null {
	const result = new Set<T>();
	for (const list of lists) {
		for (const item of list) {
			if (!result.has(item) && result.size >= MAX_CANDIDATE_DIRECTORIES) return null;
			result.add(item);
		}
	}
	return [...result];
}

const REDIRECT_OPERATORS: ReadonlySet<string> = new Set([">", "<", ">>", "<<", "2>", "2>>"]);

/** Whether `tokens[index]` separates commands; the `&` of `2>&1` and `&>` does not. */
export function isControlOperator(tokens: readonly string[], index: number): boolean {
	const token = tokens[index]!;
	if (!COMMAND_SEPARATORS.has(token) || !isShellOperator(tokens, index)) return false;
	if (token === "&") {
		if (REDIRECT_OPERATORS.has(tokens[index - 1] ?? "")) return false;
		if (tokens[index + 1] === ">" || tokens[index + 1] === ">>") return false;
	}
	return true;
}

/** The nearest command separator before `index`, or `null` at the start of the line. */
export function controlOperatorBefore(tokens: readonly string[], index: number): string | null {
	for (let i = index - 1; i >= 0; i--) {
		if (isControlOperator(tokens, i)) return tokens[i]!;
	}
	return null;
}

/** The nearest command separator at or after `index`, or `null` at the end of the line. */
export function controlOperatorAfter(tokens: readonly string[], index: number): string | null {
	for (let i = index; i < tokens.length; i++) {
		if (isControlOperator(tokens, i)) return tokens[i]!;
	}
	return null;
}

export const SHELL_COMMAND_KEYWORDS: ReadonlySet<string> = new Set([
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

export const ANY_WORD_WRAPPERS: ReadonlySet<string> = new Set(["sudo", "env", "nice", "nohup", "timeout", "ionice", "time"]);

const SHELL_PREFIX_WORDS: readonly string[] = [...SHELL_COMMAND_KEYWORDS, "builtin", "command", "eval", "exec"];

/** Words that may precede a command name without being the command themselves. */
const COMMAND_PREFIX_WORDS: ReadonlySet<string> = new Set([...WRAPPER_COMMANDS, ...SHELL_PREFIX_WORDS]);

const ANY_WORD_WRAPPER_PREFIXES: ReadonlySet<string> = new Set([...ANY_WORD_WRAPPERS, ...SHELL_PREFIX_WORDS]);

const KEYWORD_PREFIXES: ReadonlySet<string> = new Set([...SHELL_COMMAND_KEYWORDS, "time"]);

export function followsShellKeyword(tokens: readonly string[], index: number): boolean {
	const previous = tokens[index - 1];
	if (previous === undefined || !KEYWORD_PREFIXES.has(previous)) return false;
	return (previous === "{" && tokens[index - 3] === "function") || isCommandPosition(tokens, index, KEYWORD_PREFIXES);
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;

const REDIRECT_OPERATOR_WORDS: ReadonlySet<string> = new Set([">", "<", ">>", "<<", "2>", "2>>"]);

const scannedShellWords = new WeakMap<object, ShellScan | null>();

function scannedWords(tokens: readonly string[]): ShellScan | null {
	const source = tokenSource(tokens);
	if (source === undefined) return null;
	let scan = scannedShellWords.get(source);
	if (scan === undefined) {
		scan = scanShellWords(source.text);
		scannedShellWords.set(source, scan);
	}
	return scan;
}

function startsOf(tokens: readonly string[]): readonly number[] | undefined {
	return tokenSource(tokens)?.starts;
}

const redirectTargetWords = new WeakMap<object, Uint8Array>();

function isRedirectTargetWord(tokens: readonly string[], index: number): boolean {
	const source = tokenSource(tokens);
	if (source === undefined) return false;
	let marks = redirectTargetWords.get(source);
	if (marks === undefined) {
		marks = new Uint8Array(tokens.length);
		redirectTargetWords.set(source, marks);
		const scan = scannedWords(tokens);
		if (scan !== null) {
			const starts = source.starts;
			let segmentStart = 0;
			let segmentHasWord = false;
			let seenOperator = false;
			let pending: number[] = [];
			const flushPending = (value: number) => {
				for (const p of pending) marks![p] = value;
				pending = [];
			};
			for (let k = 0; k < tokens.length; k++) {
				const start = starts[k];
				if (start === undefined) continue;
				const cmd = scan.commandNumberByCharacter[start];
				const token = tokens[k]!;
				const isWord = scan.wordIndexByCharacter[start] !== -1;
				if (k === segmentStart || cmd !== scan.commandNumberByCharacter[starts[segmentStart]!]) {
					segmentStart = k;
					segmentHasWord = false;
					seenOperator = false;
					flushPending(0);
				}
				if (isWord) {
					if (segmentHasWord || !seenOperator) flushPending(0);
					else flushPending(1);
					segmentHasWord = true;
					seenOperator = false;
					continue;
				}
				if ((token === "&" || token === "|") && !isEscapedOrQuotedOperator(tokens, k)) {
					if (isRedirectOperatorWord(tokens, k - 1) && gluedToPrevious(tokens, k)) continue;
					if (isRedirectOperatorWord(tokens, k + 1) && isGluedToNext(tokens, k)) continue;
				}
				if (isRedirectOperatorWord(tokens, k)) {
					seenOperator = true;
					continue;
				}
				if (isShellOperator(tokens, k)) {
					flushPending(segmentHasWord && seenOperator ? 1 : 0);
					segmentStart = k;
					segmentHasWord = false;
					seenOperator = false;
					continue;
				}
				pending.push(k);
			}
			flushPending(segmentHasWord && seenOperator ? 1 : 0);
		}
	}
	return marks[index] === 1;
}

function isGluedToNext(tokens: readonly string[], index: number): boolean {
	const starts = startsOf(tokens);
	const start = starts?.[index];
	const next = starts?.[index + 1];
	return start !== undefined && next !== undefined && start + tokens[index]!.length === next;
}

function isRedirectOperatorWord(tokens: readonly string[], index: number): boolean {
	return REDIRECT_OPERATOR_WORDS.has(tokens[index] ?? "") && !isEscapedOrQuotedOperator(tokens, index);
}

function gluedToPrevious(tokens: readonly string[], index: number): boolean {
	const starts = startsOf(tokens);
	const start = starts?.[index];
	const prev = starts?.[index - 1];
	return start !== undefined && prev !== undefined && prev + tokens[index - 1]!.length === start;
}

/**
 * Whether `tokens[index]` is a command name: the first word of a command, or
 * preceded only by keywords, wrappers and variable assignments. An argument
 * that merely reads `cd` (`echo cd a/b`) is not.
 */
const PREVIOUS_DECISIVE = new WeakMap<object, Int32Array>();

function previousDecisiveDefault(tokens: readonly string[]): Int32Array {
	const source: object = tokenSource(tokens) ?? tokens;
	{
		const cached = PREVIOUS_DECISIVE.get(source);
		if (cached !== undefined) return cached;
	}
	const result = new Int32Array(tokens.length).fill(-1);
	let current = -1;
	for (let i = 0; i < tokens.length; i++) {
		result[i] = current;
		const token = tokens[i]!;
		if (isRedirectTargetWord(tokens, i)) continue;
		if (isShellOperator(tokens, i)) {
			if (isRedirectOperatorWord(tokens, i)) continue;
			if (token === "&" && isRedirectOperatorWord(tokens, i - 1) && gluedToPrevious(tokens, i)) continue;
			if (token === "&" && tokens[i + 1] === ">" && isGluedToNext(tokens, i)) continue;
			current = i;
			continue;
		}
		if (COMMAND_PREFIX_WORDS.has(token)) continue;
		if (ASSIGNMENT.test(token)) continue;
		if (i > 0 && ASSIGNMENT.test(tokens[i - 1]!) && tokens[i - 1]!.endsWith("=")) continue;
		current = i;
	}
	PREVIOUS_DECISIVE.set(source, result);
	return result;
}

export function isCommandPosition(tokens: readonly string[], index: number, prefixes: ReadonlySet<string> = COMMAND_PREFIX_WORDS): boolean {
	if (prefixes !== COMMAND_PREFIX_WORDS) {
		for (let i = index - 1; i >= 0; i--) {
			const token = tokens[i]!;
			if (isRedirectTargetWord(tokens, i)) continue;
			if (isShellOperator(tokens, i)) {
				if (isRedirectOperatorWord(tokens, i)) continue;
				if (tokens[i] === "&" && isRedirectOperatorWord(tokens, i - 1) && gluedToPrevious(tokens, i)) continue;
				if (tokens[i] === "&" && tokens[i + 1] === ">" && isGluedToNext(tokens, i)) continue;
				return true;
			}
			if (prefixes.has(token)) continue;
			if (ASSIGNMENT.test(token)) continue;
			if (i > 0 && ASSIGNMENT.test(tokens[i - 1]!) && tokens[i - 1]!.endsWith("=")) continue;
			return false;
		}
		return true;
	}
	const decisive = previousDecisiveDefault(tokens)[index]!;
	if (decisive === -1) return true;
	const token = tokens[decisive]!;
	return isShellOperator(tokens, decisive) && !isRedirectOperatorWord(tokens, decisive);
}

/**
 * Whether `tokens[i]` is run as a command: either the command word of its simple
 * command, anywhere after one of `ANY_WORD_WRAPPERS` (`sudo -u root poweroff`),
 * or the word the option tables of the other wrappers find (`doas -u bob poweroff`).
 */
export function isRunAsCommand(tokens: readonly string[], i: number): boolean {
	if (isCommandPosition(tokens, i)) return true;
	let followsParsedWrapper = false;
	for (let k = i - 1; k >= 0 && !isShellOperator(tokens, k); k--) {
		if (ANY_WORD_WRAPPERS.has(tokens[k]!) && isCommandPosition(tokens, k, ANY_WORD_WRAPPER_PREFIXES)) return true;
		followsParsedWrapper ||= WRAPPER_COMMANDS.has(tokens[k]!) && !ANY_WORD_WRAPPERS.has(tokens[k]!);
	}
	return followsParsedWrapper && runsAsCommandWord(tokens, i);
}

export interface CdOperands {
	/** The directory operand as one shell word, or `null` when there is none. */
	target: string | null;
	/** Number of non-option operands. */
	operands: number;
	/** `cd -`. */
	previous: boolean;
	/** `cd +N` / `cd -N`: an entry of the directory stack. */
	stackEntry: boolean;
	/** Index after the last operand. */
	end: number;
}

/** Parses the operands of the `cd`/`pushd` at `tokens[index]`, up to the next operator. */
export function parseCdOperands(tokens: readonly string[], index: number): CdOperands {
	let j = index + 1;
	let target: string | null = null;
	let operands = 0;
	let previous = false;
	let stackEntry = false;
	while (j < tokens.length) {
		const arg = tokens[j];
		if (arg === undefined || isShellOperator(tokens, j)) break;
		const { word, end } = joinedWord(tokens, j);
		j = end;
		if (word === "") continue;
		if (word === "-") {
			previous = true;
			operands++;
			continue;
		}
		if (/^[+-]\d+$/.test(word)) {
			stackEntry = true;
			operands++;
			continue;
		}
		if (word.startsWith("-")) continue;
		if (target === null) target = word;
		operands++;
	}
	return { target, operands, previous, stackEntry, end: j };
}

/**
 * Called at the first word of every command: when the previous `&&` chain has
 * ended, the directories it may have been in become candidates again.
 */
export function atCommandStart<T>(tokens: readonly string[], index: number, state: CwdState<T>): CwdState<T> {
	if (state.unresolved) return state;
	const operator = controlOperatorBefore(tokens, index);
	// A pipeline is part of its `&&` chain: `cd a && x | y` runs `y` only after the `cd`.
	if (operator === null || operator === "&&" || operator === "|") return state;
	if (operator === "(") return { cwds: state.cwds, chain: state.cwds, unresolved: false };
	const cwds = unionCandidates(state.cwds, state.chain);
	if (cwds === null) return { ...state, unresolved: true };
	return { cwds, chain: cwds, unresolved: false };
}

/** Whether the command ending at `end` is followed by `|| exit [n]` or `|| return [n]`. */
function isFollowedByExit(tokens: readonly string[], end: number): boolean {
	let i = end;
	while (i < tokens.length && !isControlOperator(tokens, i)) i++;
	if (tokens[i] !== "||") return false;
	if (tokens[i + 1] !== "exit" && tokens[i + 1] !== "return") return false;
	const after = tokens[i + 2];
	if (after === undefined || isShellOperator(tokens, i + 2)) return true;
	const last = tokens[i + 3];
	return /^\d+$/.test(after) && (last === undefined || isShellOperator(tokens, i + 3));
}

/**
 * The state after the `cd` at `tokens[index]` whose operands end at `end`.
 * `resolve` maps one candidate directory to the directory `cd` would move to.
 */
export function applyCd<T>(
	tokens: readonly string[],
	index: number,
	end: number,
	state: CwdState<T>,
	resolve: (cwd: T) => T,
): CwdState<T> {
	if (state.unresolved) return state;
	const moved = unionCandidates(state.cwds.map(resolve));
	if (moved === null) return { ...state, unresolved: true };
	const before = controlOperatorBefore(tokens, index);
	const reached = before === null || before === ";" || before === "&&" || before === "(";
	// `cd dir || exit`: the shell does not go on when the `cd` failed.
	if (reached && isFollowedByExit(tokens, end)) return { cwds: moved, chain: moved, unresolved: false };
	const certain = reached && controlOperatorAfter(tokens, end) === "&&";
	const cwds = certain ? moved : unionCandidates(state.cwds, moved);
	if (cwds === null) return { ...state, unresolved: true };
	const chain = unionCandidates(state.chain, moved);
	if (chain === null) return { ...state, unresolved: true };
	return { cwds, chain, unresolved: false };
}
