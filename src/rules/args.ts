/**
 * Token-scanning helpers shared by the rule handlers and the checker:
 * iterating positional arguments and matching longest subcommand prefixes.
 */

import { SHELL_OPERATORS } from "../config";
import { isAttachedValue } from "../tokenizer";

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
