/** Detects package-registry removals (`npm unpublish`, `cargo yank`, `dotnet nuget delete`, ...). */

import { REGISTRY_DESTRUCTIVE_PATHS, REGISTRY_UNDO_COMMANDS, SHELL_OPERATORS } from "../config";
import { type CheckResult, SAFE, block } from "./types";

/** True for global options (`-f`, `--registry`) and cargo `+toolchain` selectors. */
function isOption(arg: string): boolean {
	return arg.startsWith("-") || arg.startsWith("+");
}

/**
 * Finds the index of the subcommand `verb` after `tokens[start]`, or -1.
 *
 * Which global options take a separate value is unknown, so a word right
 * after an option is read both ways: it may be the subcommand (matched
 * against `verb`) or the option's value (scanning continues). The first
 * word that is neither an option nor a possible option value is the real
 * subcommand; when it is not `verb`, scanning stops. Stops at shell operators.
 */
function findSubcommand(tokens: string[], start: number, verb: string): number {
	let afterOption = false;
	for (let j = start; j < tokens.length; j++) {
		const arg = tokens[j];
		if (!arg || SHELL_OPERATORS.has(arg)) return -1;
		if (isOption(arg)) {
			afterOption = !arg.includes("=");
			continue;
		}
		if (arg === verb) return j;
		if (!afterOption) return -1;
		afterOption = false;
	}
	return -1;
}

/** True when `--undo` appears among the command's own arguments after `start`. */
function hasUndoFlag(tokens: string[], start: number): boolean {
	for (let j = start; j < tokens.length; j++) {
		if (SHELL_OPERATORS.has(tokens[j])) return false;
		if (tokens[j] === "--undo") return true;
	}
	return false;
}

export function checkRegistry(tokens: string[], i: number): CheckResult {
	const command = tokens[i];
	const path = REGISTRY_DESTRUCTIVE_PATHS.get(command);
	if (!path) return SAFE;
	let position = i;
	for (const verb of path) {
		position = findSubcommand(tokens, position + 1, verb);
		if (position < 0) return SAFE;
	}
	if (REGISTRY_UNDO_COMMANDS.has(command) && hasUndoFlag(tokens, position + 1)) return SAFE;
	return block(
		`irreversible registry removal: ${command} ${path.join(" ")} removes or yanks a published version from the public registry`,
	);
}
