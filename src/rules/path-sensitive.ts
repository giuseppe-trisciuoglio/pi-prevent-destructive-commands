/** Detects path-sensitive commands (`rm`, `rmdir`, ...) targeting paths outside the cwd. */

import { SHELL_OPERATORS } from "../config";
import {
	createGlobBudget,
	globWalk,
	isGlobBudgetExhausted,
	isOutsideCwd,
	isRepositoryRoot,
	isSystemTempRoot,
	isVcsMetadataBlock,
	resolvePath,
} from "./path-utils";
import { type CheckResult, SAFE, block } from "./types";
import { argumentsAroundRedirections } from "./args";
import { expandBraces, hasBraceList, hasGlobMagic } from "./glob";

/** `true` when `resolved` is the working directory or below it. */
function isWithinBoundary(resolved: string, boundaryCwd: string): boolean {
	const root = boundaryCwd.length > 1 ? boundaryCwd.replace(/\/+$/, "") : boundaryCwd;
	return resolved === root || resolved.startsWith(root === "/" ? "/" : `${root}/`);
}

function repositoryRootReason(target: string): string {
	return `${JSON.stringify(target)}, a repository root that directly contains VCS metadata (.git, .hg or .svn) — VCS metadata directories are read-only for the agent because deleting them loses repository history`;
}

export function checkRepositoryRootDeletion(
	token: string,
	target: string,
	resolveCwd: string,
	boundaryCwd: string = resolveCwd,
): CheckResult {
	const resolved = resolvePath(target, resolveCwd);
	if (resolved === null) return SAFE;
	if (!isWithinBoundary(resolved, boundaryCwd)) return SAFE;
	if (!isRepositoryRoot(resolved)) return SAFE;
	return block(`${JSON.stringify(token)} targets ${repositoryRootReason(target)}`);
}




function collectDeleteExpansions(operands: readonly string[]): string[] {
	const targets: string[] = [];
	for (const operand of operands) {
		if (operand === "") continue;
		if (!hasGlobMagic(operand) && !hasBraceList(operand)) {
			targets.push(operand);
			continue;
		}
		const braces = expandBraces(operand);
		if (braces === null) {
			targets.push(operand);
			continue;
		}
		for (const expansion of braces) {
			if (expansion === "") continue;
			targets.push(expansion);
		}
	}
	return targets;
}

export function scanDeleteExpansions(
	token: string,
	operands: readonly string[],
	resolveCwd: string,
	boundaryCwd: string,
): CheckResult {
	const targets = collectDeleteExpansions(operands);
	for (const target of targets) {
		if (hasGlobMagic(target)) continue;
		const literal = checkRepositoryRootDeletion(token, target, resolveCwd, boundaryCwd);
		if (literal.dangerous) return literal;
	}
	const budget = createGlobBudget();
	let active = targets.filter((target) => hasGlobMagic(target)).map((target) => ({
		target,
		walk: globWalk(
			target,
			resolveCwd,
			(directory) => isWithinBoundary(directory, boundaryCwd) || isWithinBoundary(boundaryCwd, directory),
			(directory) => isWithinBoundary(directory, boundaryCwd) && isRepositoryRoot(directory),
			budget,
		),
	}));
	const all = [...active];
	let result: CheckResult = SAFE;
	try {
		while (active.length > 0 && !isGlobBudgetExhausted(budget) && !result.dangerous) {
			const next: typeof active = [];
			for (const entry of active) {
				const share = Math.max(1, Math.ceil(budget.directories / active.length));
				let finished = false;
				let steps = 0;
				while (!finished && steps < share && budget.directories > 0 && budget.entries > 0) {
					const step = entry.walk.next();
					steps++;
					if (step.done) finished = true;
					else if (step.value !== "tick") result = block(`${JSON.stringify(token)} targets ${repositoryRootReason(entry.target)} — it expands to ${JSON.stringify(step.value)}`);
				}
				if (result.dangerous) break;
				if (!finished) next.push(entry);
			}
			active = next;
		}
	} finally {
		for (const entry of all) entry.walk.return(null);
	}
	return result;
}

/**
 * @param resolveCwd Directory relative targets resolve against (tracks a preceding `cd`).
 * @param boundaryCwd Fixed real working directory targets must stay inside.
 * @param stdinArgs When `true`, this command was reached through `xargs`/`parallel`
 *   delegation: if no explicit target token is found, the real arguments arrive via
 *   stdin at runtime and can't be statically verified, so that case is blocked too
 *   instead of being treated as a harmless no-op.
 */
export function checkPathSensitive(
	tokens: string[],
	i: number,
	token: string,
	resolveCwd: string,
	boundaryCwd: string = resolveCwd,
	stdinArgs = false,
	protectRepositoryRoot = true,
): CheckResult {
	let hasExplicitTargetBeforeOperator = false;
	for (let j = i + 1; j < tokens.length; j++) {
		const prior = tokens[j];
		if (!prior || SHELL_OPERATORS.has(prior)) break;
		if (prior === "--" || prior.startsWith("-")) continue;
		hasExplicitTargetBeforeOperator = true;
		break;
	}
	let hasExplicitTarget = false;
	const commandArgs = argumentsAroundRedirections(tokens, i + 1);
	if (protectRepositoryRoot) {
		const targets = collectDeleteExpansions(commandArgs.filter((arg) => arg && arg !== "--" && !arg.startsWith("-")));
		const globBlock = scanDeleteExpansions(token, targets, resolveCwd, boundaryCwd);
		if (globBlock.dangerous) return globBlock;
	}
	for (const arg of commandArgs) {
		if (!arg) break;
		if (arg === "--") continue;
		if (arg.startsWith("-")) continue;
		hasExplicitTarget = true;
		const resolvedTarget = resolvePath(arg, resolveCwd);
		if (resolvedTarget !== null && isSystemTempRoot(resolvedTarget)) {
			return block(
				`${JSON.stringify(token)} targets the system temp directory root itself — temp files are allowed, the temp root is not`,
			);
		}
		const r = isOutsideCwd(arg, resolveCwd, boundaryCwd, "write");
		if (isVcsMetadataBlock(r)) return block(`${JSON.stringify(token)} targets ${r.reason}`);
		if (!r.dangerous && protectRepositoryRoot && resolvedTarget !== null && isWithinBoundary(resolvedTarget, boundaryCwd) && isRepositoryRoot(resolvedTarget) && arg !== "") {
			return block(`${JSON.stringify(token)} targets ${repositoryRootReason(arg)}`);
		}
		if (r.dangerous) {
			return block(
				`${JSON.stringify(token)} targets a path outside the working directory — ${r.reason}`,
				r.kind === "unresolved-variable" ? "unresolved-variable" : r.kind,
			);
		}
	}
	if (stdinArgs && (!hasExplicitTarget || !hasExplicitTargetBeforeOperator)) {
		return block(
			`${JSON.stringify(token)} receives its arguments via a pipe/xargs — the actual targets are not visible as tokens and cannot be verified against the working directory`,
		);
	}
	return SAFE;
}
