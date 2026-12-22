/**
 * Shared result type for the recursive checker and its per-category rule
 * handlers (git, docker, aws, file-reading, path-sensitive).
 */

export interface CheckResult {
	dangerous: boolean;
	reason: string;
	/** Machine-readable category of a block, for callers that must not depend on the reason wording. */
	kind?: "vcs-metadata" | "unresolved-variable" | "in-substitution" | "heredoc-substitution";
}

export const SAFE: CheckResult = { dangerous: false, reason: "" };

export function block(reason: string, kind?: CheckResult["kind"]): CheckResult {
	return kind === undefined ? { dangerous: true, reason } : { dangerous: true, reason, kind };
}
