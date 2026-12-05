/** Detects destructive subcommands of non-git version control CLIs (`svn`, `hg`, `p4`, `fossil`). */

import { VCS_DESTRUCTIVE_SUBCOMMANDS, VCS_SUBCOMMAND_ALIASES, VCS_SUBCOMMAND_EFFECTS } from "../config";
import { findSubcommandIndex } from "./args";
import { type CheckResult, SAFE, block } from "./types";

/** What is lost by `<command> <subcommand>`, resolving aliases to their canonical subcommand. */
function describeEffect(command: string, subcommand: string): string {
	const key = `${command} ${subcommand}`;
	return VCS_SUBCOMMAND_EFFECTS.get(VCS_SUBCOMMAND_ALIASES.get(key) ?? key) ?? "data is lost";
}

export function checkVcs(tokens: string[], i: number): CheckResult {
	const command = tokens[i];
	const verbs = VCS_DESTRUCTIVE_SUBCOMMANDS.get(command);
	if (!verbs) return SAFE;
	const position = findSubcommandIndex(tokens, i + 1, verbs);
	if (position < 0) return SAFE;
	const subcommand = tokens[position];
	return block(`destructive VCS command: ${command} ${subcommand} (${describeEffect(command, subcommand)})`);
}
