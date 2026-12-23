/** Detects path-sensitive commands (`rm`, `rmdir`, ...) targeting paths outside the cwd. */

import { SHELL_OPERATORS } from "../config";
import {
	createGlobBudget,
	createGlobScanState,
	findGlobDirectory,
	globBudgetShare,
	isGlobBudgetExhausted,
	isOutsideCwd,
	isRepositoryRoot,
	isSystemTempRoot,
	isVcsMetadataBlock,
	resolvePath,
	type GlobBudget,
	type GlobScanResult,
	type GlobScanState,
	type GlobTargetScan,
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


function countExpansions(args: readonly string[]): number {
	let expansions = 0;
	for (const arg of args) {
		if (hasGlobMagic(arg) || hasBraceList(arg)) {
			const braces = expandBraces(arg);
			expansions += braces === null ? 1 : braces.filter((expansion) => hasGlobMagic(expansion)).length;
		}
	}
	return expansions;
}

export function countDeleteExpansions(targets: readonly string[]): number {
	return countExpansions(targets);
}

function globMatchesRepositoryRoot(
	token: string,
	expansion: string,
	resolveCwd: string,
	boundaryCwd: string,
	budget: GlobBudget,
	state: GlobScanState,
): CheckResult {
	const match = findGlobDirectory(
		expansion,
		resolveCwd,
		(directory) => isWithinBoundary(directory, boundaryCwd) || isWithinBoundary(boundaryCwd, directory),
		(directory) => isWithinBoundary(directory, boundaryCwd) && isRepositoryRoot(directory),
		budget,
		state,
	);
	if (match === null) return SAFE;
	return block(
		`${JSON.stringify(token)} targets ${repositoryRootReason(expansion)} — it expands to ${JSON.stringify(match)}`,
	);
}

export function collectDeleteExpansions(operands: readonly string[], includeBareBraces: boolean): string[] {
	const targets: string[] = [];
	for (const operand of operands) {
		if (operand === "") continue;
		if (!hasGlobMagic(operand) && !hasBraceList(operand)) {
			if (includeBareBraces) targets.push(operand);
			continue;
		}
		const braces = expandBraces(operand);
		if (braces === null) {
			targets.push(operand);
			continue;
		}
		for (const expansion of braces) {
			if (expansion === "") continue;
			if (hasGlobMagic(expansion) || includeBareBraces) targets.push(expansion);
		}
	}
	return targets;
}

export function scanDeleteTargets(
	token: string,
	operands: readonly string[],
	resolveCwd: string,
	boundaryCwd: string,
	budget: GlobBudget,
): CheckResult {
	return scanDeleteExpansions(token, operands, resolveCwd, boundaryCwd, budget).result;
}

export function scanDeleteExpansions(
	token: string,
	operands: readonly string[],
	resolveCwd: string,
	boundaryCwd: string,
	budget: GlobBudget,
): GlobScanResult {
	for (const target of collectDeleteExpansions(operands, true)) {
		if (hasGlobMagic(target)) continue;
		const literal = checkRepositoryRootDeletion(token, target, resolveCwd, boundaryCwd);
		if (literal.dangerous) return { result: literal, remaining: [] };
	}
	const pending: GlobTargetScan[] = collectDeleteExpansions(operands, true)
		.filter((target) => hasGlobMagic(target))
		.map((target) => ({ target, state: createGlobScanState() }));
	let remaining = pending.length;
	for (const scan of pending) {
		const share = globBudgetShare(budget, remaining);
		const r = globMatchesRepositoryRoot(token, scan.target, resolveCwd, boundaryCwd, share.budget, scan.state);
		share.refund(share.budget);
		if (r.dangerous) return { result: r, remaining: [] };
		remaining--;
	}
	let cutShort = pending.filter((scan) => scan.state.offset > 0 && !scan.state.done);
	while (cutShort.length > 0 && !isGlobBudgetExhausted(budget)) {
		const stillCut: GlobTargetScan[] = [];
		for (const scan of cutShort) {
			const before = scan.state.offset;
			const r = globMatchesRepositoryRoot(token, scan.target, resolveCwd, boundaryCwd, budget, scan.state);
			if (r.dangerous) return { result: r, remaining: [] };
			if (scan.state.offset > before) stillCut.push(scan);
			if (isGlobBudgetExhausted(budget)) break;
		}
		cutShort = stillCut;
	}
	return { result: SAFE, remaining: pending.filter((scan) => scan.state.offset > 0 && !scan.state.done) };
}

export function checkDeleteRepositoryRoot(
	token: string,
	target: string,
	resolveCwd: string,
	boundaryCwd: string,
	globBudget: GlobBudget,
): CheckResult {
	const literal = checkRepositoryRootDeletion(token, target, resolveCwd, boundaryCwd);
	if (literal.dangerous) return literal;
	if (!hasGlobMagic(target) && !hasBraceList(target)) return SAFE;
	return scanDeleteTargets(token, [target], resolveCwd, boundaryCwd, globBudget);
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
	const repositoryTargets = protectRepositoryRoot ? collectDeleteExpansions(commandArgs.filter((arg) => arg && arg !== "--" && !arg.startsWith("-")), true) : [];
	const globScans: GlobTargetScan[] = repositoryTargets.filter((target) => hasGlobMagic(target)).map((target) => ({ target, state: createGlobScanState() }));
	let globBlock: CheckResult | null = null;
	if (protectRepositoryRoot && globScans.length > 0) {
		let remaining = globScans.length;
		for (const scan of globScans) {
			const share = globBudgetShare(globBudget, remaining);
			const r = globMatchesRepositoryRoot(token, scan.target, resolveCwd, boundaryCwd, share.budget, scan.state);
			share.refund(share.budget);
			if (r.dangerous) { globBlock = r; break; }
			remaining--;
		}
		if (globBlock === null) {
			let cutShort = globScans.filter((scan) => scan.state.offset > 0 && !scan.state.done);
			while (cutShort.length > 0 && !isGlobBudgetExhausted(globBudget)) {
				const stillCut: GlobTargetScan[] = [];
				for (const scan of cutShort) {
					const before = scan.state.offset;
					const r = globMatchesRepositoryRoot(token, scan.target, resolveCwd, boundaryCwd, globBudget, scan.state);
					if (r.dangerous) { globBlock = r; break; }
					if (scan.state.offset > before) stillCut.push(scan);
					if (isGlobBudgetExhausted(globBudget)) break;
				}
				cutShort = stillCut;
			}
		}
	}
	if (globBlock !== null) return globBlock;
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
		if (!r.dangerous && protectRepositoryRoot && hasBraceList(arg)) {
			for (const expansion of collectDeleteExpansions([arg], true)) {
				const resolvedExpansion = resolvePath(expansion, resolveCwd);
				if (resolvedExpansion !== null && isWithinBoundary(resolvedExpansion, boundaryCwd) && isRepositoryRoot(resolvedExpansion)) {
					return block(`${JSON.stringify(token)} targets ${repositoryRootReason(expansion)}`);
				}
			}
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
