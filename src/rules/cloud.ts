import { CLOUD_RULES, type CloudRule, type CloudSubcommandPath } from "../config";
import { argumentIndicesAroundRedirections, findSubcommandIndex } from "./args";
import { type CheckResult, SAFE, block } from "./types";

const APPLY: ReadonlySet<string> = new Set(["apply"]);

function hasDestroyFlag(tokens: string[], start: number): boolean {
	for (const j of argumentIndicesAroundRedirections(tokens, start)) {
		if (tokens[j] === "-destroy" || tokens[j] === "--destroy") return true;
	}
	return false;
}

function triggerWordIn(tokens: string[], i: number, words: readonly string[] | undefined): string | null {
	if (!words || words.length === 0) return null;
	for (const j of argumentIndicesAroundRedirections(tokens, i + 1)) {
		const arg = tokens[j]!;
		if (!arg) break;
		if (arg.startsWith("-")) continue;
		if (words.includes(arg)) return arg;
	}
	return null;
}

function isApplyDestroy(tokens: string[], i: number, rule: CloudRule): boolean {
	if (!rule.applyDestroyFlag) return false;
	const apply = findSubcommandIndex(tokens, i + 1, APPLY);
	return apply >= 0 && hasDestroyFlag(tokens, apply + 1);
}

function matchesStages(tokens: string[], start: number, stages: CloudSubcommandPath["stages"], stageIndex: number): boolean {
	if (stageIndex >= stages.length) return true;
	const verbs = stages[stageIndex];
	let position = findSubcommandIndex(tokens, start, verbs);
	while (position >= 0) {
		if (matchesStages(tokens, position + 1, stages, stageIndex + 1)) return true;
		position = findSubcommandIndex(tokens, position + 1, verbs);
	}
	return false;
}

function matchesPath(tokens: string[], i: number, path: CloudSubcommandPath): boolean {
	if (path.stages.length === 0) return false;
	return matchesStages(tokens, i + 1, path.stages, 0);
}

function describePath(path: CloudSubcommandPath): string {
	return path.stages.map((verbs) => [...verbs].join("/")).join(" ");
}

export function checkCloud(tokens: string[], i: number): CheckResult {
	const command = tokens[i];
	const rule = CLOUD_RULES.get(command);
	if (!rule) return SAFE;
	const word = triggerWordIn(tokens, i, rule.triggerWords);
	if (word) return block(`destructive cloud command: ${command} ... ${word} ${rule.effect}`);
	if (isApplyDestroy(tokens, i, rule)) {
		return block(`destructive cloud command: ${command} apply -destroy ${rule.effect}`);
	}
	for (const path of rule.paths) {
		if (matchesPath(tokens, i, path)) {
			return block(`destructive cloud command: ${command} ${describePath(path)} ${path.effect}`);
		}
	}
	return SAFE;
}
