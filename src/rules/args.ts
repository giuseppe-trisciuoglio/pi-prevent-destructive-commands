/**
 * Token-scanning helpers shared by the rule handlers and the checker:
 * iterating positional arguments and matching longest subcommand prefixes.
 */

import { SHELL_OPERATORS } from "../config";
import { isAttachedToParenthesis, isAttachedValue, isEscapedOrQuotedOperator, isGluedToPrevious, isShellOperator, joinedWord, tokenSource } from "../tokenizer";
import { scanShellWords, type ShellScan } from "./shell-words";

const REDIRECTIONS: ReadonlySet<string> = new Set([">", "<", ">>", "<<", "2>", "2>>"]);
const scannedShellWords = new WeakMap<object, ShellScan | null>();

function isRedirectionContinuation(tokens: readonly string[], index: number): boolean {
	const token = tokens[index];
	if (token === undefined || isEscapedOrQuotedOperator(tokens, index)) return false;
	return token === "&" || token === "|" || REDIRECTIONS.has(token);
}

export function expansionEnd(tokens: readonly string[], headIndex: number): number {
	const head = tokens[headIndex]!;
	const gluedHead = head.endsWith("$") || head === "<" || head === ">";
	if (!gluedHead || headIndex + 1 >= tokens.length) return headIndex + 1;
	const inner = tokens[headIndex + 1]!;
	if (!isShellOperator(tokens, headIndex + 1) || (inner !== "(" && inner !== "<" && inner !== ">")) return headIndex + 1;
	let depth = 0;
	let cursor = headIndex + 1;
	while (cursor < tokens.length) {
		const token = tokens[cursor]!;
		if (isShellOperator(tokens, cursor) && (token === "(" || token === "<" || token === ">")) depth++;
		else if (isShellOperator(tokens, cursor) && token === ")") {
			depth--;
			cursor++;
			if (depth === 0) return cursor;
			continue;
		}
		cursor++;
	}
	return cursor;
}

export function wordExpansionsEnd(tokens: readonly string[], index: number): number {
	let end = expansionEnd(tokens, index);
	while (end < tokens.length && isGluedToPrevious(tokens, end)) {
		end = expansionEnd(tokens, end);
	}
	return end;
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
	const scanned = shellWordsScan(tokens);
	if (scanned === null) return null;
	const { source, scan } = scanned;
	const start = source.starts[index];
	if (start === undefined) return null;
	if (scan.wordIndexByCharacter[start] !== -1) return null;
	const command = scan.commandNumberByCharacter[start];
	let end = index;
	while (end < tokens.length) {
		const tokenStart = source.starts[end];
		if (tokenStart === undefined) break;
		if (scan.wordIndexByCharacter[tokenStart] !== -1) break;
		if (scan.commandNumberByCharacter[tokenStart] !== command) break;
		if (end > index && REDIRECTIONS.has(tokens[end]!) && !isEscapedOrQuotedOperator(tokens, end)) break;
		end++;
	}
	return end;
}

function skipRedirectionTarget(tokens: readonly string[], index: number): number {
	const scanned = scannedRedirectionTargetEnd(tokens, index);
	if (scanned !== null) return scanned;
	if (index >= tokens.length) return index + 1;
	let end = tokens[index] === "(" && !isEscapedOrQuotedOperator(tokens, index) ? skipBalancedParentheses(tokens, index) : expansionEnd(tokens, index);
	while (end < tokens.length && (isGluedToPrevious(tokens, end) || (isAttachedToParenthesis(tokens, end) && !isShellOperator(tokens, end)))) {
		end = expansionEnd(tokens, end);
	}
	return end;
}

function isUnquotedDigits(tokens: readonly string[], index: number): boolean {
	if (!/^\d+$/.test(tokens[index] ?? "")) return false;
	const source = tokenSource(tokens);
	const start = source?.starts[index];
	if (source === undefined || start === undefined) return false;
	return source.text[start] === tokens[index]![0];
}

function startsGluedRedirection(tokens: readonly string[], index: number): boolean {
	const starts = tokenSource(tokens)?.starts;
	const touchesNext = starts !== undefined && starts[index]! + tokens[index]!.length === starts[index + 1];
	return touchesNext && REDIRECTIONS.has(tokens[index + 1] ?? "") && !isEscapedOrQuotedOperator(tokens, index + 1);
}

export function isRedirectionDescriptorAt(tokens: readonly string[], index: number): boolean {
	return isUnquotedDigits(tokens, index) && !isGluedToPrevious(tokens, index) && startsGluedRedirection(tokens, index);
}

export function redirectionEndAt(tokens: readonly string[], index: number): number {
	if (isRedirectionDescriptorAt(tokens, index)) return redirectionEndAt(tokens, index + 1);
	if (tokens[index] === "&" && !isEscapedOrQuotedOperator(tokens, index) && (tokens[index + 1] === ">" || tokens[index + 1] === ">>") && startsGluedRedirection(tokens, index)) {
		return redirectionEndAt(tokens, index + 1);
	}
	if (!REDIRECTIONS.has(tokens[index] ?? "") || isEscapedOrQuotedOperator(tokens, index)) return index;
	let k = index;
	while (k + 1 < tokens.length && isRedirectionContinuation(tokens, k + 1)) k++;
	return skipRedirectionTarget(tokens, k + 1);
}

export function argumentIndicesAroundRedirections(tokens: readonly string[], start: number, skipExpansions = false): number[] {
	const indices: number[] = [];
	for (let k = start; k < tokens.length; k++) {
		const token = tokens[k]!;
		const afterRedirect = redirectionEndAt(tokens, k);
		if (afterRedirect !== k) {
			k = afterRedirect - 1;
		} else if (
			token === "&" &&
			!isEscapedOrQuotedOperator(tokens, k) &&
			REDIRECTIONS.has(tokens[k + 1] ?? "") &&
			!isEscapedOrQuotedOperator(tokens, k + 1)
		) {
			continue;
		} else if (
			SHELL_OPERATORS.has(token) &&
			!(REDIRECTIONS.has(token) && isEscapedOrQuotedOperator(tokens, k)) &&
			!(skipExpansions && !isShellOperator(tokens, k))
		) {
			break;
		} else {
			indices.push(k);
			if (skipExpansions) k = expansionEnd(tokens, k) - 1;
		}
	}
	return indices;
}

export function argumentsAroundRedirections(tokens: readonly string[], start = 0, skipExpansions = false): string[] {
	return argumentIndicesAroundRedirections(tokens, start, skipExpansions).map((index) => tokens[index]!);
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
	const scanned = shellWordsScan(tokens);
	const start = scanned?.source.starts[index];
	if (scanned !== null && start !== undefined) {
		const wordIndex = scanned.scan.wordIndexByCharacter[start];
		if (wordIndex !== -1) {
			const wordEnd = scanned.scan.words[wordIndex]!.end;
			let next = index + 1;
			while (next < end && scanned.source.starts[next] !== undefined && scanned.source.starts[next]! < wordEnd) next++;
			return next;
		}
	}
	return Math.min(joinedWord(tokens, index).end, end);
}

export function subcommandSegmentEnd(tokens: readonly string[], start: number): number {
	const scanned = shellWordsScan(tokens);
	if (scanned === null) return tokens.length;
	const startCharacter = scanned.source.starts[start];
	if (startCharacter === undefined) return tokens.length;
	const command = scanned.scan.commandNumberByCharacter[startCharacter];
	for (let j = start; j < tokens.length; j++) {
		const character = scanned.source.starts[j];
		if (character !== undefined && scanned.scan.commandNumberByCharacter[character] !== command) return j;
	}
	return tokens.length;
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

function skipOneValueWord(tokens: readonly string[], start: number, end: number): number {
	let j = start;
	while (j < end) {
		const token = tokens[j]!;
		const afterRedirect = redirectionEndAt(tokens, j);
		if (afterRedirect !== j) {
			j = Math.min(afterRedirect, end);
			continue;
		}
		if (SHELL_OPERATORS.has(token) && !isEscapedOrQuotedOperator(tokens, j)) return j;
		return shellWordEnd(tokens, j, end);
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
	table?: ReadonlySet<string>,
): SubcommandCandidate[] {
	const cap = table === undefined ? max : Math.min(max, Math.max(1, ...[...table].map((entry) => entry.split(" ").length)));
	type Found = Map<string, Set<number>>;
	type AtIndex = Map<number, Found>;
	const pending = new Map<number, AtIndex>();
	const addState = (index: number, found: number, prefix: string, starts: Iterable<number>): void => {
		let atIndex = pending.get(index);
		if (atIndex === undefined) {
			atIndex = new Map<number, Found>();
			pending.set(index, atIndex);
		}
		let byPrefix = atIndex.get(found);
		if (byPrefix === undefined) {
			byPrefix = new Map<string, Set<number>>();
			atIndex.set(found, byPrefix);
		}
		let set = byPrefix.get(prefix);
		if (set === undefined) {
			set = new Set<number>();
			byPrefix.set(prefix, set);
		}
		for (const s of starts) set.add(s);
	};
	const carryAll = (states: AtIndex, index: number): void => {
		for (const [found, byPrefix] of states) for (const [prefix, starts] of byPrefix) addState(index, found, prefix, starts);
	};
	const record = new Map<string, { prefix: string; starts: Set<number> }>();
	const consume = (states: AtIndex, word: string, tokenIndex: number, nextIndex: number): void => {
		for (const [found, byPrefix] of states) {
			if (found >= cap) continue;
			for (const [prefix, starts] of byPrefix) {
				const next = prefix === "" ? word : `${prefix} ${word}`;
				if (table !== undefined && !tableHasPrefix(table, next)) continue;
				const nextStarts = found === 0 ? new Set([tokenIndex]) : new Set(starts);
				if (nextStarts.size === 0) continue;
				addState(nextIndex, found + 1, next, nextStarts);
				const key = next;
				let entry = record.get(key);
				if (entry === undefined) {
					entry = { prefix: next, starts: new Set<number>() };
					record.set(key, entry);
				}
				for (const s of nextStarts) entry.starts.add(s);
			}
		}
	};
	addState(start, 0, "", []);
	for (let j = start; j < end; j++) {
		const states = pending.get(j);
		if (states === undefined || states.size === 0) continue;
		pending.delete(j);
		const token = tokens[j]!;
		const afterRedirect = redirectionEndAt(tokens, j);
		if (afterRedirect !== j) {
			const next = Math.min(afterRedirect, end);
			carryAll(states, next);
			j = next - 1;
			continue;
		}
		if (SHELL_OPERATORS.has(token) && !isEscapedOrQuotedOperator(tokens, j)) break;
		const wordEnd = shellWordEnd(tokens, j, end);
		const word = tokens.slice(j, wordEnd).join("");
		if (word === "--") {
			const next = Math.min(wordEnd, end);
			if (next >= end) break;
			const followingEnd = shellWordEnd(tokens, next, end);
			const following = tokens.slice(next, followingEnd).join("");
			if (following.startsWith("-")) break;
			consume(states, following, next, followingEnd);
			j = followingEnd - 1;
			continue;
		}
		if (word.startsWith("-") && word !== "-") {
			if (word.includes("=")) {
				carryAll(states, wordEnd);
				j = wordEnd - 1;
				continue;
			}
			const shortLetter = !word.startsWith("--") && /^-[A-Za-z]/.test(word) ? word[1]! : "";
			const knownShort = shortLetter !== "" && shortValueLetters.includes(shortLetter);
			if (valueOptions.has(word) || (knownShort && word.length === 2)) {
				const next = Math.min(skipOneValueWord(tokens, wordEnd, end), end);
				carryAll(states, next);
				j = next - 1;
				continue;
			}
			if (knownShort && word.length > 2) {
				carryAll(states, wordEnd);
				j = wordEnd - 1;
				continue;
			}
			carryAll(states, wordEnd);
			carryAll(states, Math.min(skipOneValueWord(tokens, wordEnd, end), end));
			j = wordEnd - 1;
			continue;
		}
		consume(states, word, j, wordEnd);
		j = wordEnd - 1;
	}
	const candidates: SubcommandCandidate[] = [];
	for (const entry of record.values()) {
		for (const firstStart of entry.starts) {
			candidates.push({ start: firstStart, firstEnd: shellWordEnd(tokens, firstStart, end), parts: entry.prefix.split(" ") });
		}
	}
	return candidates;
}

function tableHasPrefix(table: ReadonlySet<string>, prefix: string): boolean {
	for (const entry of table) {
		if (entry === prefix || entry.startsWith(`${prefix} `)) return true;
	}
	return false;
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
	for (const j of argumentIndicesAroundRedirections(tokens, start)) {
		const arg = tokens[j]!;
		if (!arg) return -1;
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
