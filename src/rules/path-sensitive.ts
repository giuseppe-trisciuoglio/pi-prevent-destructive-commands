/** Detects path-sensitive commands (`rm`, `rmdir`, ...) targeting paths outside the cwd. */

import { SHELL_OPERATORS } from "../config";
import {
	checkBraceExpansions,
	createGlobBudget,
	findGlobDirectory,
	globBudgetShare,
	isOutsideCwd,
	isRepositoryRoot,
	isSystemTempRoot,
	isVcsMetadataBlock,
	resolvePath,
	type GlobBudget,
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

function checkGlobRepositoryRootDeletion(
	token: string,
	operand: string,
	resolveCwd: string,
	boundaryCwd: string,
	globBudget: GlobBudget,
	remainingExpansions: number,
): { result: CheckResult; remainingExpansions: number } {
	let remaining = remainingExpansions;
	const result = checkBraceExpansions(operand, (expansion) => {
		remaining--;
		const share = globBudgetShare(globBudget, remaining + 1);
		const match = findGlobDirectory(
			expansion,
			resolveCwd,
			(directory) => isWithinBoundary(directory, boundaryCwd) || isWithinBoundary(boundaryCwd, directory),
			(directory) => isWithinBoundary(directory, boundaryCwd) && isRepositoryRoot(directory),
			share.budget,
		);
		share.refund(share.budget);
		if (match === null) return SAFE;
		return block(
			`${JSON.stringify(token)} targets ${repositoryRootReason(expansion)} — it expands to ${JSON.stringify(match)}`,
		);
	});
	return { result, remainingExpansions: remaining };
}

function countExpansions(args: readonly string[]): number {
	let expansions = 0;
	for (const arg of args) {
		if (hasGlobMagic(arg) || hasBraceList(arg)) {
			const braces = expandBraces(arg);
			expansions += braces === null ? 1 : braces.length;
		}
	}
	return expansions;
}

export function countDeleteExpansions(targets: readonly string[]): number {
	return countExpansions(targets);
}

export function checkDeleteRepositoryRoot(
	token: string,
	target: string,
	resolveCwd: string,
	boundaryCwd: string,
	globBudget: GlobBudget,
	remainingExpansions: number,
): CheckResult {
	const literal = checkRepositoryRootDeletion(token, target, resolveCwd, boundaryCwd);
	if (literal.dangerous) return literal;
	if (!hasGlobMagic(target) && !hasBraceList(target)) return SAFE;
	return checkGlobRepositoryRootDeletion(token, target, resolveCwd, boundaryCwd, globBudget, remainingExpansions).result;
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
	const globBudget = createGlobBudget();
	const commandArgs = argumentsAroundRedirections(tokens, i + 1);
	let remainingExpansions = protectRepositoryRoot ? countExpansions(commandArgs.filter((arg) => arg && arg !== "--" && !arg.startsWith("-"))) : 0;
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
		if (!r.dangerous && protectRepositoryRoot && resolvedTarget !== null && isWithinBoundary(resolvedTarget, boundaryCwd) && isRepositoryRoot(resolvedTarget)) {
			return block(`${JSON.stringify(token)} targets ${repositoryRootReason(arg)}`);
		}
		if (!r.dangerous && protectRepositoryRoot && (hasGlobMagic(arg) || hasBraceList(arg))) {
			const checked = checkGlobRepositoryRootDeletion(token, arg, resolveCwd, boundaryCwd, globBudget, Math.max(1, remainingExpansions));
			remainingExpansions = checked.remainingExpansions;
			if (checked.result.dangerous) return checked.result;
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
