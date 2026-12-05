/** Detects package-registry removals (`npm unpublish`, `cargo yank`, `dotnet nuget delete`, ...). */

import { REGISTRY_DESTRUCTIVE_PATHS, REGISTRY_UNDO_COMMANDS, SHELL_OPERATORS } from "../config";
import { findSubcommandIndex } from "./args";
import { type CheckResult, SAFE, block } from "./types";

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
		position = findSubcommandIndex(tokens, position + 1, verb);
		if (position < 0) return SAFE;
	}
	if (REGISTRY_UNDO_COMMANDS.has(command) && hasUndoFlag(tokens, position + 1)) return SAFE;
	return block(
		`irreversible registry removal: ${command} ${path.join(" ")} removes or yanks a published version from the public registry`,
	);
}
