/** Detects destructive IaC and cloud CLI commands (`terraform destroy`, `kubectl delete`, `gcloud ... delete`, ...). */

import { CLOUD_RULES, type CloudRule, SHELL_OPERATORS } from "../config";
import { findSubcommandIndex, forEachPositionalArg } from "./args";
import { type CheckResult, SAFE, block } from "./types";

const APPLY: ReadonlySet<string> = new Set(["apply"]);

/** True when `-destroy` / `--destroy` appears among the command's own arguments after `start`. */
function hasDestroyFlag(tokens: string[], start: number): boolean {
	for (let j = start; j < tokens.length; j++) {
		if (SHELL_OPERATORS.has(tokens[j])) return false;
		if (tokens[j] === "-destroy" || tokens[j] === "--destroy") return true;
	}
	return false;
}

/** True when the word `delete` is one of the command's own non-flag words (a flag value counts too). */
function hasDeleteWord(tokens: string[], i: number): boolean {
	let found = false;
	forEachPositionalArg(tokens, i, (arg) => {
		found = arg === "delete";
		return !found;
	});
	return found;
}

/** True for `terraform apply -destroy`, the documented long form of `terraform destroy`. */
function isApplyDestroy(tokens: string[], i: number, rule: CloudRule): boolean {
	if (!rule.applyDestroyFlag) return false;
	const apply = findSubcommandIndex(tokens, i + 1, APPLY);
	return apply >= 0 && hasDestroyFlag(tokens, apply + 1);
}

/** True when every stage of the rule's subcommand path is found in order. */
function matchesPath(tokens: string[], i: number, rule: CloudRule): boolean {
	if (rule.path.length === 0) return false;
	let position = i;
	for (const verbs of rule.path) {
		position = findSubcommandIndex(tokens, position + 1, verbs);
		if (position < 0) return false;
	}
	return true;
}

export function checkCloud(tokens: string[], i: number): CheckResult {
	const command = tokens[i];
	const rule = CLOUD_RULES.get(command);
	if (!rule) return SAFE;
	if (rule.deleteWord ? hasDeleteWord(tokens, i) : matchesPath(tokens, i, rule) || isApplyDestroy(tokens, i, rule)) {
		const verb = rule.deleteWord ? "... delete" : isApplyDestroy(tokens, i, rule) ? "apply -destroy" : describePath(rule);
		return block(`destructive cloud command: ${command} ${verb} ${rule.effect}`);
	}
	return SAFE;
}

/** Human-readable verb of a subcommand path, e.g. `apps destroy` or `uninstall/delete/un/del`. */
function describePath(rule: CloudRule): string {
	return rule.path.map((verbs) => [...verbs].join("/")).join(" ");
}
