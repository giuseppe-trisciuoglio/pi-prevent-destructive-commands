/** Detects path-sensitive commands (`rm`, `rmdir`, ...) targeting paths outside the cwd. */

import { SHELL_OPERATORS } from "../config";
import { isOutsideCwd, isRepositoryRoot, isSystemTempRoot, isVcsMetadataBlock, resolvePath } from "./path-utils";
import { type CheckResult, SAFE, block } from "./types";

/** `true` when `resolved` is the working directory or below it. */
function isWithinBoundary(resolved: string, boundaryCwd: string): boolean {
	const root = boundaryCwd.length > 1 ? boundaryCwd.replace(/\/+$/, "") : boundaryCwd;
	return resolved === root || resolved.startsWith(root === "/" ? "/" : `${root}/`);
}

/**
 * @param resolveCwd Directory relative targets resolve against (tracks a preceding `cd`).
 * @param boundaryCwd Fixed real working directory targets must stay inside.
 * @param stdinArgs When `true`, this command was reached through `xargs`/`parallel`
 *   delegation: if no explicit target token is found, the real arguments arrive via
 *   stdin at runtime and can't be statically verified, so that case is blocked too
 *   instead of being treated as a harmless no-op.
 * @param protectRepositoryRoot Block deleting a directory that directly contains `.git`, `.hg`
 *   or `.svn`. `find -delete` opts out: whether its expression excludes the VCS directory cannot
 *   be decided statically (see ADR 0018).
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
	let j = i + 1;
	let hasExplicitTarget = false;
	while (j < tokens.length) {
		const arg = tokens[j];
		if (!arg || SHELL_OPERATORS.has(arg)) break;
		if (arg === "--") {
			j++;
			continue;
		}
		if (arg.startsWith("-")) {
			j++;
			continue;
		}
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
			return block(
				`${JSON.stringify(token)} targets ${JSON.stringify(arg)}, a repository root that directly contains VCS metadata (.git, .hg or .svn) — VCS metadata directories are read-only for the agent because deleting them loses repository history`,
			);
		}
		if (r.dangerous) {
			return block(
				`${JSON.stringify(token)} targets a path outside the working directory — ${r.reason}`,
			);
		}
		j++;
	}
	if (!hasExplicitTarget && stdinArgs) {
		return block(
			`${JSON.stringify(token)} receives its arguments via a pipe/xargs — the actual targets are not visible as tokens and cannot be verified against the working directory`,
		);
	}
	return SAFE;
}
