const GLOB_MAGIC = /[*?[]/;
const SHELL_VARIABLE = /\$[{(]?/;

export function hasGlobMagic(p: string): boolean {
	return GLOB_MAGIC.test(p);
}

export function hasShellVariable(p: string): boolean {
	return SHELL_VARIABLE.test(p) || p === "{}";
}

export interface GlobPattern {
	prefix: string;
	rest: string;
}

function firstMagicIndex(pattern: string): number {
	for (let i = 0; i < pattern.length; i++) {
		if (GLOB_MAGIC.test(pattern[i]!)) return i;
	}
	return -1;
}

export function splitGlobPattern(pattern: string): GlobPattern {
	const magicIndex = firstMagicIndex(pattern);
	if (magicIndex === -1) return { prefix: pattern, rest: "" };
	const slashIndex = pattern.lastIndexOf("/", magicIndex);
	if (slashIndex === -1) return { prefix: "", rest: pattern };
	const prefix = pattern.slice(0, slashIndex);
	return {
		prefix: prefix === "" && pattern.startsWith("/") ? "/" : prefix,
		rest: pattern.slice(slashIndex + 1),
	};
}

export function globLeavesPrefix(pattern: string): boolean {
	const { rest } = splitGlobPattern(pattern);
	return rest.split("/").includes("..");
}


/** Upper bound on the words one brace expression may expand to before it is refused. */
const MAX_BRACE_EXPANSIONS = 64;

/**
 * Expands comma brace lists the way the shell does (`a{b,c}d` gives `abd`,
 * `acd`; nested lists too). A word without a comma list is returned alone;
 * sequences (`{1..3}`) cannot produce `..` or `/` and are left as written.
 * Returns `null` when the expansion is too large to enumerate.
 */
export function expandBraces(word: string): string[] | null {
	const open = findBraceList(word);
	if (open === null) return [word];
	const { start, end, parts } = open;
	const results: string[] = [];
	for (const part of parts) {
		const expanded = expandBraces(word.slice(0, start) + part + word.slice(end + 1));
		if (expanded === null) return null;
		results.push(...expanded);
		if (results.length > MAX_BRACE_EXPANSIONS) return null;
	}
	return results;
}

/** The first `{a,b}` list of `word` that has a top-level comma, with its alternatives. */
function findBraceList(word: string): { start: number; end: number; parts: string[] } | null {
	for (let start = 0; start < word.length; start++) {
		if (word[start] !== "{") continue;
		let depth = 0;
		let partStart = start + 1;
		const parts: string[] = [];
		for (let i = start; i < word.length; i++) {
			const character = word[i];
			if (character === "{") depth++;
			else if (character === "," && depth === 1) {
				parts.push(word.slice(partStart, i));
				partStart = i + 1;
			} else if (character === "}") {
				depth--;
				if (depth === 0) {
					if (parts.length === 0) break;
					parts.push(word.slice(partStart, i));
					return { start, end: i, parts };
				}
			}
		}
	}
	return null;
}

export function hasBraceList(word: string): boolean {
	return findBraceList(word) !== null;
}
