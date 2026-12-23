/**
 * Shell tokenizer (shlex-like).
 *
 * Port of the Claude plugin's tokenizer. Splits a shell command string into
 * individual tokens, respecting single quotes, double quotes, and backslash
 * escapes. Recognizes shell operators as separate tokens.
 *
 * The tokenizer must stay aligned with SHELL_OPERATORS in config.ts.
 */

import { SHELL_OPERATORS } from "./config";

/**
 * Token texts the shell expands before the program runs: unquoted or
 * double-quoted `$(`, `${` or a backtick (a single-quoted one is literal).
 * Cleared by `resetExpandableTokens()` at the start of each analysis.
 */
const expandableTokens = new Set<string>();

const variableTokens = new Set<string>();

const SHELL_VARIABLE = /\$[A-Za-z0-9_@*#?$!\-[]/;

export function resetExpandableTokens(): void {
	expandableTokens.clear();
	variableTokens.clear();
}

export function hasShellVariable(text: string): boolean {
	return variableTokens.has(text);
}

/** Whether a token with this text was seen unquoted or double-quoted with a shell expansion. */
export function isExpandableToken(text: string): boolean {
	return expandableTokens.has(text);
}

/** A double-quoted segment that is only a variable reference: `"$NAME"` or `"${NAME}"`. */
const QUOTED_VARIABLE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})$/;

/** Per token array: indices of quoted tokens attached to a preceding `--opt=` (`--include='*.ts'`). */
const attachedValues = new WeakMap<readonly string[], Set<number>>();

/** Whether `tokens[index]` is a quoted value written attached to the preceding `--opt=` token. */
export function isAttachedValue(tokens: readonly string[], index: number): boolean {
	return attachedValues.get(tokens)?.has(index) ?? false;
}

/** Per token array: indices of tokens written right after the previous one, with no whitespace or operator between (`.'.'`). */
const gluedTokens = new WeakMap<readonly string[], Set<number>>();

const escapedOrQuotedOperators = new WeakMap<readonly string[], Set<number>>();

const uncertainOperators = new WeakSet<readonly string[]>();

const redirectDescriptors = new WeakMap<readonly string[], Set<number>>();

const expansionContinuations = new WeakMap<readonly string[], Map<number, number>>();

export function expansionOpener(tokens: readonly string[], index: number): number | undefined {
	return expansionContinuations.get(tokens)?.get(index);
}

const REDIRECT_DESCRIPTOR = /^(?:\d+|\{[A-Za-z_]\w*\})$/;

export function isRedirectDescriptor(tokens: readonly string[], index: number): boolean {
	return redirectDescriptors.get(tokens)?.has(index) ?? false;
}

export function isEscapedOrQuotedOperator(tokens: readonly string[], index: number): boolean {
	return escapedOrQuotedOperators.get(tokens)?.has(index) ?? false;
}

export function isShellOperator(tokens: readonly string[], index: number): boolean {
	const token = tokens[index]!;
	if (!SHELL_OPERATORS.has(token)) return false;
	return !((token === "(" || token === ")") && isEscapedOrQuotedOperator(tokens, index));
}

export function hasUncertainOperators(tokens: readonly string[]): boolean {
	return uncertainOperators.has(tokens);
}

/** Whether `tokens[index]` continues the shell word of `tokens[index - 1]`. */
export function isGluedToPrevious(tokens: readonly string[], index: number): boolean {
	return gluedTokens.get(tokens)?.has(index) ?? false;
}

/**
 * The shell word starting at `tokens[index]`: the token joined with the tokens glued after it.
 * `end` is the index after the last token of the word.
 */
export function joinedWord(tokens: readonly string[], index: number): { word: string; end: number } {
	let word = tokens[index] ?? "";
	let end = index + 1;
	while (end < tokens.length && isGluedToPrevious(tokens, end)) {
		word += tokens[end];
		end++;
	}
	return { word, end };
}

/** `tokens.slice(start)`, keeping the attached-value and glued-token information of the source array. */
export function sliceTokens(tokens: readonly string[], start: number, end?: number): string[] {
	const result = tokens.slice(start, end);
	const limit = end ?? tokens.length;
	for (const map of [attachedValues, gluedTokens, escapedOrQuotedOperators, redirectDescriptors]) {
		const source = map.get(tokens);
		if (source !== undefined) {
			map.set(result, new Set([...source].filter((index) => index >= start && index < limit).map((index) => index - start)));
		}
	}
	return result;
}

/** Tokens after which a newline does not end the command (or would only repeat a separator). */
const NEWLINE_CONTINUES_AFTER: ReadonlySet<string> = new Set(["&&", "||", "|", ";", "(", "&"]);

/**
 * Tokenizes a shell command string into an array of tokens.
 *
 * - Single-quoted strings ('...') are preserved as-is (no escaping inside).
 * - Double-quoted strings ("...") support \ escapes.
 * - Unquoted tokens are split on whitespace.
 * - Shell operators (|, &&, ||, ;, etc.) are always separate tokens.
 * - An unquoted newline ends the command and becomes a `;` token, unless the
 *   line ends with an operator; backslash-newline is a line continuation.
 *
 * @param input - The raw shell command string.
 * @returns Array of tokens, preserving quotes and structure.
 */
export function tokenize(input: string): string[] {
	const tokens: string[] = [];
	const attached = new Set<number>();
	attachedValues.set(tokens, attached);
	const glued = new Set<number>();
	gluedTokens.set(tokens, glued);
	const escapedOrQuoted = new Set<number>();
	escapedOrQuotedOperators.set(tokens, escapedOrQuoted);
	const descriptors = new Set<number>();
	redirectDescriptors.set(tokens, descriptors);
	const continuations = new Map<number, number>();
	expansionContinuations.set(tokens, continuations);
	const openExpansions: string[] = [];
	let expansionStart = 0;
	let current = "";
	let i = 0;
	/** Whether the last pushed token ends exactly at `input[i]`. */
	let adjacent = false;
	let currentGlued = false;

	function flush(): boolean {
		if (current.length > 0) {
			if (/`|\$[({]/.test(current)) expandableTokens.add(current);
			if (SHELL_VARIABLE.test(current)) variableTokens.add(current);
			if (currentGlued) glued.add(tokens.length);
			if (SHELL_OPERATORS.has(current)) {
				escapedOrQuoted.add(tokens.length);
				uncertainOperators.add(tokens);
			}
			tokens.push(current);
			current = "";
			return true;
		}
		return false;
	}

	function append(text: string) {
		if (current === "") currentGlued = adjacent;
		current += text;
	}

	function markRedirectDescriptor() {
		if (input[i] !== "<" && input[i] !== ">" && !input.startsWith("2>", i)) return;
		if (currentGlued || !REDIRECT_DESCRIPTOR.test(current)) return;
		const start = i - current.length;
		if (input.slice(start, i) !== current || !/^[\s;&|()]?$/.test(input[start - 1] ?? "")) return;
		descriptors.add(tokens.length);
	}

	function trackExpansion(ch: string) {
		const top = openExpansions[openExpansions.length - 1];
		const opensBrace = ch === "{" && input[i - 1] === "$" && input[i - 2] !== "\\";
		if ((ch === "`" && top === "`") || (ch === "}" && top === "}")) {
			openExpansions.pop();
			if (openExpansions.length > 0) return;
			for (let k = expansionStart + 1; k <= tokens.length; k++) continuations.set(k, expansionStart);
		} else if (ch === "`" || opensBrace) {
			if (openExpansions.length === 0) expansionStart = tokens.length;
			openExpansions.push(ch === "`" ? "`" : "}");
		}
	}

	function readOperator(): boolean {
		// Try multi-char operators first (order matters: && before &, || before |)
		const twoChar = input.slice(i, i + 2);
		if (SHELL_OPERATORS.has(twoChar)) {
			if (twoChar === "2>" && (current !== "" || adjacent || input[i - 1] === ")")) uncertainOperators.add(tokens);
			markRedirectDescriptor();
			flush();
			tokens.push(twoChar);
			i += 2;
			adjacent = false;
			return true;
		}
		const oneChar = input[i];
		if (SHELL_OPERATORS.has(oneChar)) {
			markRedirectDescriptor();
			flush();
			tokens.push(oneChar);
			i++;
			adjacent = false;
			return true;
		}
		return false;
	}

	function startsOperator(): boolean {
		return SHELL_OPERATORS.has(input.slice(i, i + 2)) || SHELL_OPERATORS.has(input[i]!);
	}

	function characterAfter(index: number): string {
		let next = index + 1;
		while (input.startsWith("\\\n", next)) next += 2;
		return input[next] ?? "";
	}

	/**
	 * Reads one quoted segment starting at `input[i]` (a `'` or `"`) and moves past its closing quote.
	 * Single quotes keep everything literally; double quotes honour `\` escapes and may expand.
	 */
	function readQuoted(): { text: string; expands: boolean; variable: boolean } {
		const quote = input[i];
		i++;
		let text = "";
		let expands = false;
		let variable = false;
		while (i < input.length && input[i] !== quote) {
			if (quote === '"' && input[i] === "\\" && i + 1 < input.length) {
				const next = input[i + 1];
				if (next === "\n") {
					i += 2;
					continue;
				}
				if (next === "$" || next === "`" || next === '"' || next === "\\") {
					text += next;
					i += 2;
					continue;
				}
			}
			if (quote === '"' && (input[i] === "`" || (input[i] === "$" && (input[i + 1] === "(" || input[i + 1] === "{")))) expands = true;
			if (quote === '"' && input[i] === "$" && SHELL_VARIABLE.test(`$${characterAfter(i)}`)) variable = true;
			text += input[i];
			i++;
		}
		if (i < input.length) i++; // skip closing quote
		return { text, expands, variable };
	}

	while (i < input.length) {
		const ch = input[i];

		// Shell operators are always separate tokens
		if (readOperator()) {
			continue;
		}

		// Single-quoted string: everything until closing quote, no escaping
		if (ch === "'" || ch === '"') {
			const isAttached = /^-.*=$/.test(current);
			const startsWord = current === "";
			if (isAttached) attached.add(tokens.length + 1);
			if (flush()) adjacent = true;
			let segment = readQuoted();
			let value = segment.text;
			let expands = segment.expands;
			let variable = segment.variable;
			// `"$TMPDIR"/*.pid` is one word: a quoted variable is the prefix of what follows, not a separate path.
			const isQuotedVariable = ch === '"' && startsWord && QUOTED_VARIABLE.test(value);
			if (isAttached || isQuotedVariable) {
				// `--opt=''/etc/x` is one shell word: the attached value is everything up to the
				// next whitespace or operator, quoted or not, so the path is not split off.
				while (i < input.length && !/\s/.test(input[i]!) && !startsOperator()) {
					if (input[i] === "'" || input[i] === '"') {
						segment = readQuoted();
						value += segment.text;
						expands ||= segment.expands;
						variable ||= segment.variable;
					} else if (input[i] === "\\" && i + 1 < input.length) {
						value += input[i + 1];
						i += 2;
					} else {
						if (input[i] === "`" || (input[i] === "$" && (input[i + 1] === "(" || input[i + 1] === "{"))) expands = true;
						if (SHELL_VARIABLE.test(input.slice(i, i + 2))) variable = true;
						value += input[i];
						i++;
					}
				}
			}
			if (expands) expandableTokens.add(value);
			if (variable) variableTokens.add(value);
			if (adjacent) glued.add(tokens.length);
			if (SHELL_OPERATORS.has(value)) {
				escapedOrQuoted.add(tokens.length);
				uncertainOperators.add(tokens);
			}
			tokens.push(value);
			adjacent = true;
			continue;
		}

		// Backslash escape outside quotes
		if (ch === "\\" && i + 1 < input.length) {
			// Backslash-newline is a line continuation: both characters disappear.
			if (input[i + 1] !== "\n") append(input[i + 1]!);
			i += 2;
			continue;
		}

		// Whitespace separates tokens; a newline also ends the command.
		if (/\s/.test(ch)) {
			flush();
			adjacent = false;
			if (ch === "\n" && tokens.length > 0 && !(NEWLINE_CONTINUES_AFTER.has(tokens[tokens.length - 1]!) && isShellOperator(tokens, tokens.length - 1))) {
				tokens.push(";");
			}
			i++;
			continue;
		}

		// Regular character
		append(ch);
		trackExpansion(ch);
		i++;
	}

	flush();
	return tokens;
}
