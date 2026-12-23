/**
 * Path resolution helpers used to decide whether a path-sensitive command
 * (e.g. `rm`) targets a location outside the working directory.
 */

import { type Dir, existsSync, lstatSync, opendirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { SKILL_ROOT_RELATIVE_PATHS, VCS_METADATA_DIRECTORIES } from "../config";
import { expandBraces, globLeavesPrefix, hasBraceList, hasGlobMagic, hasShellVariable, splitGlobPattern } from "./glob";
import { type CheckResult, SAFE, block } from "./types";

export type PathAccess = "read" | "write" | "redirect";

function expandTilde(p: string): string {
	if (p === "~") return homedir();
	if (p.startsWith("~/")) return homedir() + p.slice(1);
	if (p.startsWith("~")) {
		const username = p.slice(1).split("/")[0];
		return `/home/${username}`;
	}
	return p;
}

function stripTrailingSlashes(p: string): string {
	const trimmed = p.replace(/\/+$/, "");
	return trimmed.length > 0 ? trimmed : "/";
}

function canonicalDir(directory: string): string {
	const trimmed = stripTrailingSlashes(directory);
	try {
		return stripTrailingSlashes(realpathSync(trimmed));
	} catch {
		return trimmed;
	}
}

const SYSTEM_TEMP_ROOT_SET: ReadonlySet<string> = new Set(
	[tmpdir(), "/tmp", "/private/tmp"].flatMap((directory) => [
		stripTrailingSlashes(directory),
		canonicalDir(directory),
	]),
);

const SYSTEM_TEMP_ROOTS: readonly string[] = [...SYSTEM_TEMP_ROOT_SET];

const NULL_DEVICE_PATH = "/dev/null";

export function isNullDevice(resolvedPath: string): boolean {
	return resolvedPath === NULL_DEVICE_PATH;
}

export function isSystemTempPath(resolvedPath: string): boolean {
	const target = stripTrailingSlashes(resolvedPath);
	return SYSTEM_TEMP_ROOTS.some((root) => root === "/" || target === root || target.startsWith(`${root}/`));
}

export function isSystemTempRoot(resolvedPath: string): boolean {
	return SYSTEM_TEMP_ROOT_SET.has(stripTrailingSlashes(resolvedPath));
}

const SKILL_ROOT_SET: ReadonlySet<string> = new Set(
	SKILL_ROOT_RELATIVE_PATHS.flatMap((p) => {
		const expanded = stripTrailingSlashes(expandTilde(p));
		return [expanded, canonicalDir(expanded)];
	}),
);

const SKILL_ROOTS: readonly string[] = [...SKILL_ROOT_SET];

export function isSkillPath(resolvedPath: string): boolean {
	const target = stripTrailingSlashes(resolvedPath);
	return SKILL_ROOTS.some((root) => target === root || target.startsWith(`${root}/`));
}

/**
 * Resolves `p` to an absolute path. `resolveCwd` is the directory relative
 * paths are resolved against — this is the *dynamic* cwd, which may have
 * been shifted by a preceding `cd` in the same command chain (see
 * `checker.ts`'s `currentCwd` tracking).
 */
export function resolvePath(p: string, resolveCwd: string): string | null {
	const expanded = expandTilde(p);
	if (hasShellVariable(expanded) || hasGlobMagic(expanded)) return null;
	if (isAbsolute(expanded)) return normalize(expanded);
	return normalize(resolve(resolveCwd, expanded));
}

function isInsideBoundary(resolved: string, boundaryCwd: string): boolean {
	const boundaryRoot = stripTrailingSlashes(boundaryCwd);
	const boundaryPrefix = `${boundaryRoot}/`;
	return resolved === boundaryRoot || `${resolved}/`.startsWith(boundaryPrefix);
}

function vcsMetadataBlock(p: string, name: string): CheckResult {
	return block(
		`${JSON.stringify(p)} is inside a VCS metadata directory (${name}) — VCS metadata directories are read-only for the agent because deleting or altering them loses repository history`,
		"vcs-metadata",
	);
}

/** `true` when `result` is a block produced by the VCS-metadata protection. */
export function isVcsMetadataBlock(result: CheckResult): boolean {
	return result.dangerous && result.kind === "vcs-metadata";
}

/** Path segments of `resolved` below `boundaryCwd` (empty when outside or equal to it). */
function segmentsBelowBoundary(resolved: string, boundaryCwd: string): string[] {
	if (!isInsideBoundary(resolved, boundaryCwd)) return [];
	const root = stripTrailingSlashes(boundaryCwd);
	const relative = resolved === root ? "" : resolved.slice(root === "/" ? 1 : root.length + 1);
	return relative.split("/").filter((segment) => segment !== "");
}

/** Case-insensitive on purpose: `.GIT` is `.git` on case-insensitive file systems (macOS, Windows). */
function isVcsMetadataName(segment: string): boolean {
	const lower = segment.toLowerCase();
	return VCS_METADATA_DIRECTORIES.includes(lower);
}

function globClassEnd(segment: string, open: number): number {
	let i = open + 1;
	if (segment[i] === "!" || segment[i] === "^") i++;
	if (segment[i] === "]") i++;
	for (; i < segment.length; i++) {
		if (segment[i] === "]") return i;
		if (segment[i] === "[" && segment[i + 1] === ":") {
			const end = segment.indexOf(":]", i + 2);
			if (end !== -1) i = end + 1;
		}
	}
	return -1;
}

/** Converts one shell glob segment into an anchored regular expression. */
function globSegmentToRegExp(segment: string, flags = "i"): RegExp {
	let source = "";
	for (let i = 0; i < segment.length; i++) {
		const c = segment[i]!;
		if (c === "*") source += ".*";
		else if (c === "?") source += ".";
		else if (c === "[") {
			const close = globClassEnd(segment, i);
			if (close === -1) {
				source += "\\[";
				continue;
			}
			let body = segment.slice(i + 1, close);
			const negated = body[0] === "!" || body[0] === "^";
			if (negated) body = body.slice(1);
			const classSource = `[${negated ? "^" : ""}${body.replace(/[\\\]^]/g, "\\$&")}]`;
			try {
				new RegExp(classSource);
				source += body.includes("[:") ? "." : classSource;
			} catch {
				source += ".";
			}
			i = close;
		} else source += c.replace(/[.+(){}|^$\\]/g, "\\$&");
	}
	return new RegExp(`^${source}$`, flags);
}

/** Whether the glob `segment` can expand to the VCS metadata directory `name`. */
function globSegmentMatches(segment: string, name: string): boolean {
	try {
		const pattern = globSegmentToRegExp(segment);
		// Without `dotglob`, a wildcard or class at the start of a segment never matches a dot-file,
		// unless the class names the dot itself (`[.]git`), which is treated as a possible match.
		const startsWithMagic = /^[*?[]/.test(segment);
		if (startsWithMagic && !(segment.startsWith("[") && segment.slice(0, segment.indexOf("]") + 1).includes("."))) {
			return false;
		}
		return pattern.test(name);
	} catch {
		return true;
	}
}

/** The VCS metadata name a glob segment can expand to, or `null`. */
function vcsNameMatchedByGlobSegment(segment: string): string | null {
	return VCS_METADATA_DIRECTORIES.find((name) => globSegmentMatches(segment, name)) ?? null;
}

function globSegmentMatchesEntry(segment: string, entry: string): boolean {
	const startsWithMagic = /^[*?[]/.test(segment);
	if (entry.startsWith(".") && startsWithMagic && !(segment.startsWith("[") && segment.slice(0, segment.indexOf("]") + 1).includes("."))) {
		return false;
	}
	try {
		return globSegmentToRegExp(segment, "").test(entry);
	} catch {
		return true;
	}
}

/**
 * Blocks non-read access to a path with a VCS metadata segment (`.git`, `.hg`, `.svn`) below
 * `boundaryCwd`. `globRest` holds the glob segments after the resolved prefix. Paths outside the
 * boundary (including temp clones) are not covered: the protection is for the working directory.
 */
function checkVcsMetadata(
	original: string,
	resolvedPrefix: string,
	globRest: string,
	boundaryCwd: string,
	access: PathAccess,
): CheckResult {
	if (access === "read") return SAFE;
	const literal = segmentsBelowBoundary(resolvedPrefix, boundaryCwd).find(isVcsMetadataName);
	if (literal !== undefined) return vcsMetadataBlock(original, literal);
	if (!isInsideBoundary(resolvedPrefix, boundaryCwd)) return SAFE;
	for (const segment of globRest.split("/")) {
		const name = segment === "" ? null : vcsNameMatchedByGlobSegment(segment);
		if (name !== null) return vcsMetadataBlock(original, name);
	}
	return SAFE;
}

/**
 * `true` when `resolved` is an existing directory directly containing `.git`, `.hg` or `.svn`
 * (a repository root). Only the directory itself is inspected, never its descendants.
 */
export function isRepositoryRoot(resolved: string): boolean {
	return VCS_METADATA_DIRECTORIES.some((name) => existsSync(join(resolved, name)));
}

const MAX_GLOB_DIRECTORIES = 4096;
const MAX_GLOB_ENTRIES = 100_000;

export interface GlobBudget {
	directories: number;
	entries: number;
}

export function createGlobBudget(): GlobBudget {
	return { directories: MAX_GLOB_DIRECTORIES, entries: MAX_GLOB_ENTRIES };
}

export function isGlobBudgetExhausted(budget: GlobBudget): boolean {
	return budget.directories <= 0 || budget.entries <= 0;
}

function isDirectoryEntry(path: string, followSymlink: boolean): boolean {
	try {
		return (followSymlink ? statSync(path) : lstatSync(path)).isDirectory();
	} catch {
		return false;
	}
}

function* matchingDirectories(
	base: string,
	segment: string,
	followSymlinks: boolean,
	budget: GlobBudget,
): Generator<string> {
	if (!hasGlobMagic(segment)) {
		const path = join(base, segment);
		if (isDirectoryEntry(path, followSymlinks)) yield path;
		return;
	}
	let directory: Dir;
	try {
		directory = opendirSync(base);
	} catch {
		return;
	}
	try {
		while (budget.entries > 0) {
			const entry = directory.readSync();
			if (entry === null) return;
			budget.entries--;
			yield "tick";
			if (!globSegmentMatchesEntry(segment, entry.name)) continue;
			const path = join(base, entry.name);
			if (entry.isDirectory() || (followSymlinks && entry.isSymbolicLink() && isDirectoryEntry(path, true))) yield path;
		}
	} finally {
		directory.closeSync();
	}
}

function* walkGlobDirectory(
	base: string,
	segments: readonly string[],
	depth: number,
	trailingSlash: boolean,
	canContain: (directory: string) => boolean,
	matches: (directory: string) => boolean,
	budget: GlobBudget,
): Generator<string> {
	const last = depth === segments.length - 1;
	for (const path of matchingDirectories(base, segments[depth]!, !last || trailingSlash, budget)) {
		if (path === "tick") {
			yield "tick";
			continue;
		}
		if (!canContain(path)) continue;
		if (budget.directories <= 0) return;
		budget.directories--;
		if (last) {
			if (matches(path)) {
				yield path;
				return;
			}
			yield "tick";
			continue;
		}
		yield* walkGlobDirectory(path, segments, depth + 1, trailingSlash, canContain, matches, budget);
		if (budget.directories <= 0 || budget.entries <= 0) return;
	}
}

export function globWalk(
	p: string,
	resolveCwd: string,
	canContain: (directory: string) => boolean,
	matches: (directory: string) => boolean,
	budget: GlobBudget,
): Generator<string> {
	return (function* (): Generator<string> {
		const { prefix, rest } = splitGlobPattern(expandTilde(p));
		const resolvedPrefix = resolvePath(prefix, resolveCwd);
		if (resolvedPrefix === null || !canContain(resolvedPrefix)) {
			yield "tick";
			return;
		}
		const segments = rest.split("/").filter((segment) => segment !== "" && segment !== ".");
		if (segments.length === 0) {
			if (matches(resolvedPrefix)) yield resolvedPrefix;
			yield "tick";
			return;
		}
		yield* walkGlobDirectory(resolvedPrefix, segments, 0, rest.endsWith("/"), canContain, matches, budget);
	})();
}

export function findGlobDirectory(
	p: string,
	resolveCwd: string,
	canContain: (directory: string) => boolean,
	matches: (directory: string) => boolean,
	budget: GlobBudget,
): string | null {
	const walk = globWalk(p, resolveCwd, canContain, matches, budget);
	try {
		for (const value of walk) {
			if (value !== "tick") return value;
			if (isGlobBudgetExhausted(budget)) return null;
		}
		return null;
	} finally {
		walk.return(null);
	}
}

function checkGlobBoundary(
	p: string,
	resolveCwd: string,
	boundaryCwd: string,
	access: PathAccess,
): CheckResult {
	const expanded = expandTilde(p);
	const { prefix } = splitGlobPattern(expanded);
	if (globLeavesPrefix(expanded)) {
		return block(
			`glob pattern ${JSON.stringify(p)} leaves the directory it expands from and cannot be verified against the working directory`,
		);
	}
	const resolvedPrefix = resolvePath(prefix, resolveCwd);
	if (resolvedPrefix === null) {
		return block(`cannot safely resolve path: ${JSON.stringify(p)}`);
	}
	const vcs = checkVcsMetadata(p, resolvedPrefix, splitGlobPattern(expanded).rest, boundaryCwd, access);
	if (vcs.dangerous) return vcs;
	if (isSystemTempPath(resolvedPrefix)) {
		return SAFE;
	}
	if (isSkillPath(resolvedPrefix)) {
		if (access !== "read") {
			return block(
				`${JSON.stringify(p)} expands inside an installed skills directory (${resolvedPrefix}) — skills are read-only for the agent`,
			);
		}
		return SAFE;
	}
	if (isInsideBoundary(resolvedPrefix, boundaryCwd)) {
		return SAFE;
	}
	return block(
		`${JSON.stringify(p)} expands from ${JSON.stringify(resolvedPrefix)}, which is outside the working directory ${JSON.stringify(boundaryCwd)}`,
	);
}

/**
 * Runs `check` on every word the comma brace lists of `p` expand to
 * (`{..,}/x` is `../x` and `/x`), and blocks when one of them is unsafe.
 */
export function checkBraceExpansions(p: string, check: (expansion: string) => CheckResult): CheckResult {
	const expansions = expandBraces(p);
	if (expansions === null) {
		return block(`brace expansion ${JSON.stringify(p)} is too large to verify against the working directory`);
	}
	for (const expansion of expansions) {
		const r = check(expansion);
		if (r.dangerous) {
			return block(`${JSON.stringify(p)} expands to ${JSON.stringify(expansion)} — ${r.reason}`);
		}
	}
	return SAFE;
}

/**
 * Checks whether `p` falls outside the safe boundary directory.
 *
 * `resolveCwd` is used only to turn a relative `p` into an absolute path
 * (it tracks `cd` within the command being analyzed); `boundaryCwd` is the
 * fixed, real working directory the resulting absolute path must stay
 * inside. They default to the same value when the command never `cd`s.
 */
export function isOutsideCwd(
	p: string,
	resolveCwd: string,
	boundaryCwd: string = resolveCwd,
	access: PathAccess = "read",
): CheckResult {
	if (hasShellVariable(p)) {
		return block(
			`path contains a variable that cannot be resolved statically: ${JSON.stringify(p)}`,
			"unresolved-variable",
		);
	}
	if (hasBraceList(p)) {
		return checkBraceExpansions(p, (expansion) => isOutsideCwd(expansion, resolveCwd, boundaryCwd, access));
	}
	if (hasGlobMagic(p)) {
		return checkGlobBoundary(p, resolveCwd, boundaryCwd, access);
	}
	const resolved = resolvePath(p, resolveCwd);
	if (resolved === null) {
		return block(`cannot safely resolve path: ${JSON.stringify(p)}`);
	}
	if (access === "redirect" && isNullDevice(resolved)) {
		return SAFE;
	}
	const vcs = checkVcsMetadata(p, resolved, "", boundaryCwd, access);
	if (vcs.dangerous) return vcs;
	if (isSystemTempPath(resolved)) {
		return SAFE;
	}
	if (isSkillPath(resolved)) {
		if (access !== "read") {
			return block(
				`${JSON.stringify(p)} is inside an installed skills directory (${resolved}) — skills are read-only for the agent`,
			);
		}
		return SAFE;
	}
	if (isInsideBoundary(resolved, boundaryCwd)) {
		return SAFE;
	}
	return block(
		`${JSON.stringify(resolved)} is outside the working directory ${JSON.stringify(boundaryCwd)}`,
	);
}
