/**
 * Token-scanning helpers shared by the rule handlers and the checker:
 * iterating positional arguments and matching longest subcommand prefixes.
 */

import { SHELL_OPERATORS } from "../config";
import { isAttachedValue, isEscapedOrQuotedOperator, isGluedToPrevious, joinedWord, tokenSource } from "../tokenizer";
import { scanShellWords, type ShellScan } from "./shell-words";

const REDIRECTIONS: ReadonlySet<string> = new Set([">", "<", ">>", "<<", "2>", "2>>"]);
const scannedShellWords = new WeakMap<object, ShellScan | null>();

function isRedirectionContinuation(tokens: readonly string[], index: number): boolean {
	const token = tokens[index];
	if (token === undefined || isEscapedOrQuotedOperator(tokens, index)) return false;
	return token === "&" || token === "|" || REDIRECTIONS.has(token);
}

function skipBalancedParentheses(tokens: readonly string[], openIndex: number): number {
	let depth = 0;
	let index = openIndex;
	while (index < tokens.length) {
		if (!isEscapedOrQuotedOperator(tokens, index) && tokens[index] === "(") depth++;
		else if (!isEscapedOrQuotedOperator(tokens, index) && tokens[index] === ")") {
			depth--;
			if (depth === 0) return index + 1;
		}
		index++;
	}
	return index;
}

function scannedRedirectionTargetEnd(tokens: readonly string[], index: number): number | null {
	const source = tokenSource(tokens);
	if (source === undefined) return null;
	const start = source.starts[index];
	if (start === undefined) return null;
	let scan = scannedShellWords.get(source);
	if (scan === undefined) {
		scan = scanShellWords(source.text);
		scannedShellWords.set(source, scan);
	}
	if (scan === null) return null;
	if (scan.wordIndexByCharacter[start] !== -1) return null;
	const command = scan.commandNumberByCharacter[start];
	let end = index;
	while (end < tokens.length) {
		const tokenStart = source.starts[end];
		if (tokenStart === undefined) break;
		if (scan.wordIndexByCharacter[tokenStart] !== -1) break;
		if (scan.commandNumberByCharacter[tokenStart] !== command) break;
		end++;
	}
	return end;
}

function skipRedirectionTarget(tokens: readonly string[], index: number): number {
	const scanned = scannedRedirectionTargetEnd(tokens, index);
	if (scanned !== null) return scanned;
	if (tokens[index] === "(" && !isEscapedOrQuotedOperator(tokens, index)) return skipBalancedParentheses(tokens, index);
	if (tokens[index] === "$" && tokens[index + 1] === "(" && !isEscapedOrQuotedOperator(tokens, index + 1)) return skipBalancedParentheses(tokens, index + 1);
	let end = index;
	while (end + 1 < tokens.length && isGluedToPrevious(tokens, end + 1)) end++;
	return end + 1;
}

export function argumentIndicesAroundRedirections(tokens: readonly string[], start: number): number[] {
	const indices: number[] = [];
	for (let k = start; k < tokens.length; k++) {
		const token = tokens[k]!;
		if (REDIRECTIONS.has(token) && !isEscapedOrQuotedOperator(tokens, k)) {
			while (k + 1 < tokens.length && isRedirectionContinuation(tokens, k + 1)) k++;
			k = skipRedirectionTarget(tokens, k + 1) - 1;
		} else if (
			token === "&" &&
			!isEscapedOrQuotedOperator(tokens, k) &&
			REDIRECTIONS.has(tokens[k + 1] ?? "") &&
			!isEscapedOrQuotedOperator(tokens, k + 1)
		) {
			continue;
		} else if (
			SHELL_OPERATORS.has(token) &&
			!(REDIRECTIONS.has(token) && isEscapedOrQuotedOperator(tokens, k))
		) {
			break;
		} else {
			indices.push(k);
		}
	}
	return indices;
}

export function argumentsAroundRedirections(tokens: readonly string[], start = 0): string[] {
	return argumentIndicesAroundRedirections(tokens, start).map((index) => tokens[index]!);
}

/**
 * Visits each positional (non-flag) argument after `tokens[i]`, in order.
 * Flags (tokens starting with `-`) are skipped; iteration stops at the first
 * shell operator, an empty token, or the end of the token list. `visit` may
 * return `false` to stop iteration early.
 */
export function forEachPositionalArg(
	tokens: string[],
	i: number,
	visit: (arg: string, j: number) => boolean | void,
): void {
	let j = i + 1;
	while (j < tokens.length) {
		const arg = tokens[j];
		if (!arg || SHELL_OPERATORS.has(arg)) break;
		if (arg.startsWith("-")) {
			j++;
			continue;
		}
		if (visit(arg, j) === false) break;
		j++;
	}
}

/**
 * Collects up to `max` consecutive non-flag tokens starting at `start`.
 * Stops at the end of the list, at a flag, or once `max` parts are gathered.
 */
export function collectPositionalParts(tokens: string[], start: number, max: number): string[] {
	const parts: string[] = [];
	let j = start;
	while (j < tokens.length && tokens[j] && !tokens[j].startsWith("-") && parts.length < max) {
		parts.push(tokens[j]);
		j++;
	}
	return parts;
}

/**
 * Matches the longest prefix of `parts` present in `table`, longest first.
 * Returns the matched subcommand string, or `null` when nothing matches.
 */
export function matchLongestSubcommand(parts: string[], table: ReadonlySet<string>): string | null {
	for (let length = parts.length; length > 0; length--) {
		const sub = parts.slice(0, length).join(" ");
		if (table.has(sub)) return sub;
	}
	return null;
}

function shellWordsScan(tokens: readonly string[]) {
	const source = tokenSource(tokens);
	if (source === undefined) return null;
	let scan = scannedShellWords.get(source);
	if (scan === undefined) {
		scan = scanShellWords(source.text);
		scannedShellWords.set(source, scan);
	}
	return scan === null ? null : { source, scan };
}

function shellWordEnd(tokens: readonly string[], index: number, end: number): number {
	const source = tokenSource(tokens);
	const start = source?.starts[index];
	if (source !== undefined && start !== undefined) {
		let scan = scannedShellWords.get(source);
		if (scan === undefined) {
			scan = scanShellWords(source.text);
			scannedShellWords.set(source, scan);
		}
		if (scan !== null) {
			const wordIndex = scan.wordIndexByCharacter[start];
			if (wordIndex !== -1) {
				const wordEnd = scan.words[wordIndex]!.end;
				let next = index + 1;
				while (next < end && source.starts[next] !== undefined && source.starts[next]! < wordEnd) next++;
				return next;
			}
		}
	}
	return Math.min(joinedWord(tokens, index).end, end);
}

function isBoundaryToken(tokens: readonly string[], index: number, end: number): boolean {
	if (index >= end) return true;
	const token = tokens[index]!;
	return SHELL_OPERATORS.has(token) && !isEscapedOrQuotedOperator(tokens, index);
}

export interface SubcommandCandidate {
	start: number;
	firstEnd: number;
	parts: string[];
}

function skipOptionsForValue(
	tokens: readonly string[],
	valueStart: number,
	end: number,
	valueOptions: ReadonlySet<string>,
	shortValueLetters: string,
): number {
	const scanned = shellWordsScan(tokens);
	let j = valueStart;
	while (j < end) {
		const token = tokens[j]!;
		if (REDIRECTIONS.has(token) && !isEscapedOrQuotedOperator(tokens, j)) {
			j = Math.min(skipRedirectionTarget(tokens, j + 1), end);
			continue;
		}
		if (SHELL_OPERATORS.has(token) && !isEscapedOrQuotedOperator(tokens, j)) {
			break;
		}
		const wordEnd = shellWordEnd(tokens, j, end);
		const word = tokens.slice(j, wordEnd).join("");
		if (word !== "--" && word.startsWith("-") && word !== "-") {
			if (valueOptions.has(word) || (!word.startsWith("--") && /^-[A-Za-z][^=-]*$/.test(word) && word.length === 2 && shortValueLetters.includes(word[1]!))) {
				j = wordEnd;
				continue;
			}
			if (word.includes("=")) {
				j = wordEnd;
				continue;
			}
			const following = Math.min(wordEnd, end);
			if (scanned !== null) {
				const followingStart = scanned.source.starts[following];
				if (followingStart !== undefined && scanned.scan.wordIndexByCharacter[followingStart] === -1) {
					j = Math.min(skipRedirectionTarget(tokens, following), end);
					continue;
				}
			}
			return following;
		}
		return Math.min(wordEnd, end);
	}
	return j;
}

export function candidateSubcommandParts(
	tokens: readonly string[],
	start: number,
	end: number,
	max: number,
	valueOptions: ReadonlySet<string>,
	shortValueLetters = "",
): SubcommandCandidate[] {
	const starts = new Set<number>();
	const pending: number[] = [start];
	const seen = new Set<number>();
	while (pending.length > 0) {
		let j = pending.pop()!;
		if (seen.has(j)) continue;
		seen.add(j);
		while (j < end) {
			const token = tokens[j]!;
			if (REDIRECTIONS.has(token) && !isEscapedOrQuotedOperator(tokens, j)) {
				j = Math.min(skipRedirectionTarget(tokens, j + 1), end);
				continue;
			}
			if (SHELL_OPERATORS.has(token) && !isEscapedOrQuotedOperator(tokens, j)) break;
			const wordEnd = shellWordEnd(tokens, j, end);
			const word = tokens.slice(j, wordEnd).join("");
			if (word === "--") {
				starts.add(Math.min(wordEnd, end));
				break;
			}
			if (word.startsWith("-") && word !== "-") {
				if (word.includes("=")) {
					j = wordEnd;
					continue;
				}
				const shortLetter = !word.startsWith("--") && /^-[A-Za-z]/.test(word) ? word[1]! : "";
				const knownShort = shortLetter !== "" && shortValueLetters.includes(shortLetter);
				if (valueOptions.has(word) || (knownShort && word.length === 2)) {
					j = isBoundaryToken(tokens, wordEnd, end) ? wordEnd : skipOptionsForValue(tokens, wordEnd, end, valueOptions, shortValueLetters);
					continue;
				}
				if (knownShort && word.length > 2) {
					j = wordEnd;
					continue;
				}
				pending.push(wordEnd);
				pending.push(isBoundaryToken(tokens, wordEnd, end) ? wordEnd : skipOptionsForValue(tokens, wordEnd, end, valueOptions, shortValueLetters));
				break;
			}
			starts.add(j);
			break;
		}
	}
	const candidates: SubcommandCandidate[] = [];
	for (const candidateStart of starts) {
		const parts: string[] = [];
		let firstEnd = candidateStart;
		let j = candidateStart;
		while (j < end && parts.length < max) {
			const token = tokens[j]!;
			if (REDIRECTIONS.has(token) && !isEscapedOrQuotedOperator(tokens, j)) {
				j = Math.min(skipRedirectionTarget(tokens, j + 1), end);
				continue;
			}
			if (SHELL_OPERATORS.has(token) && !isEscapedOrQuotedOperator(tokens, j)) break;
			const wordEnd = shellWordEnd(tokens, j, end);
			const word = tokens.slice(j, wordEnd).join("");
			if (word.startsWith("-")) break;
			if (parts.length === 0 && isBoundaryToken(tokens, j, end) && tokens[j] === "--") break;
			if (parts.length === 0 && SHELL_OPERATORS.has(token)) break;
			parts.push(word);
			if (parts.length === 1) firstEnd = wordEnd;
			j = wordEnd;
		}
		candidates.push({ start: candidateStart, firstEnd, parts });
	}
	return candidates;
}

/** True for global options (`-f`, `--registry`) and cargo `+toolchain` selectors. */
export function isOption(arg: string): boolean {
	return arg.startsWith("-") || arg.startsWith("+");
}

/**
 * Finds the index of the subcommand after `tokens[start]` that equals `verbs` (a single
 * verb or any member of a set), or -1.
 *
 * Which global options take a separate value is unknown, so a word right
 * after an option is read both ways: it may be the subcommand (matched
 * against `verbs`) or the option's value (scanning continues). The first
 * word that is neither an option nor a possible option value is the real
 * subcommand; when it is not one of `verbs`, scanning stops. Stops at shell operators.
 */
export function findSubcommandIndex(tokens: string[], start: number, verbs: ReadonlySet<string> | string): number {
	let afterOption = false;
	for (let j = start; j < tokens.length; j++) {
		const arg = tokens[j];
		if (!arg || SHELL_OPERATORS.has(arg)) return -1;
		if (isOption(arg)) {
			afterOption = !arg.includes("=");
			continue;
		}
		if (typeof verbs === "string" ? arg === verbs : verbs.has(arg)) return j;
		if (isAttachedValue(tokens, j)) {
			afterOption = false;
			continue;
		}
		if (!afterOption) return -1;
		afterOption = false;
	}
	return -1;
}
