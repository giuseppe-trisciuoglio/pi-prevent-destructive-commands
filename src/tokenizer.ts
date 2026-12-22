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
	for (const map of [attachedValues, gluedTokens, escapedOrQuotedOperators]) {
		const source = map.get(tokens);
		if (source !== undefined) {
			map.set(result, new Set([...source].filter((index) => index >= start && index < limit).map((index) => index - start)));
		}
	}
	return result;
}

/** Tokens after which a newline does not end the command (or would only repeat a separator). */
const NEWLINE_CONTINUES_AFTER: ReadonlySet<string> = new Set(["&&", "||", "|", ";", "(", "&"]);

function trailingBackslashRun(source: string, index: number): number {
	let length = 0;
	while (index >= 0 && source[index] === "\\") {
		length++;
		index--;
	}
	return length;
}

function closesCommandSubstitution(source: string, closeIndex: number): boolean {
	let depth = 0;
	let index = closeIndex;
	while (index >= 0) {
		const character = source[index]!;
		if (character === ")") depth++;
		else if (character === "(") {
			depth--;
			if (depth === 0) {
				const before = source[index - 1];
				return before === "$" || before === "<";
			}
		} else if (character === "'" || character === '"') {
			const opening = source.lastIndexOf(character, index - 1);
			if (opening < 0) return false;
			index = opening;
		}
		index--;
	}
	return false;
}

export function isShellCommentStart(source: string, index: number): boolean {
	if (source[index] !== "#") return false;
	if (index === 0) return true;
	const previous = source[index - 1]!;
	if (previous === "\n") return trailingBackslashRun(source, index - 2) % 2 === 0;
	if (previous === "'" || previous === '"' || previous === "`" || previous === "}") return false;
	if (previous === " " || previous === "\t") return trailingBackslashRun(source, index - 2) % 2 === 0;
	if (";&|()<>".includes(previous)) {
		if (previous === ")") return !closesCommandSubstitution(source, index - 1);
		return true;
	}
	return false;
}

function backtickEndFrom(source: string, start: number): number | null {
	let index = start;
	while (index < source.length) {
		if (source[index] === "`") return index + 1;
		index += source[index] === "\\" ? 2 : 1;
	}
	return null;
}

function skipSingleQuotes(source: string, start: number): number | null {
	const end = source.indexOf("'", start);
	return end < 0 ? null : end + 1;
}

function skipBraceExpansion(source: string, start: number): number | null {
	let depth = 1;
	let index = start;
	while (index < source.length) {
		const character = source[index]!;
		if (character === "\\") {
			index += 2;
			continue;
		}
		if (character === "'") {
			const end = skipSingleQuotes(source, index + 1);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === '"') {
			const end = doubleQuoteEndFrom(source, index + 1);
			if (end === null) return null;
			index = end + 1;
			continue;
		}
		if (character === "`") {
			const end = backtickEndFrom(source, index + 1);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === "{") depth++;
		if (character === "}") {
			depth--;
			if (depth === 0) return index + 1;
		}
		if (character === "$" && source[index + 1] === "(") {
			const end = substitutionEndFrom(source, index + 2);
			if (end === null) return null;
			index = end;
			continue;
		}
		index++;
	}
	return null;
}

function substitutionEndFrom(source: string, start: number): number | null {
	let depth = 0;
	let index = start;
	while (index < source.length) {
		const character = source[index]!;
		if (character === "\\") {
			index += 2;
			continue;
		}
		if (character === "'") {
			const end = skipSingleQuotes(source, index + 1);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === '"') {
			const end = doubleQuoteEndFrom(source, index + 1);
			if (end === null) return null;
			index = end + 1;
			continue;
		}
		if (character === "`") {
			const end = backtickEndFrom(source, index + 1);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === "$" && source[index + 1] === "(") {
			const end = substitutionEndFrom(source, index + 2);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === "$" && source[index + 1] === "{") {
			const end = skipBraceExpansion(source, index + 2);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === "(") depth++;
		if (character === ")") {
			if (depth === 0) return index + 1;
			depth--;
		}
		index++;
	}
	return null;
}

function doubleQuoteEndFrom(source: string, start: number): number | null {
	let index = start;
	while (index < source.length) {
		const character = source[index]!;
		if (character === "\\") {
			index += 2;
			continue;
		}
		if (character === '"') return index;
		if (character === "`") {
			const end = backtickEndFrom(source, index + 1);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === "$" && source[index + 1] === "{") {
			const end = skipBraceExpansion(source, index + 2);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === "$" && source[index + 1] === "(") {
			const end = substitutionEndFrom(source, index + 2);
			if (end === null) return null;
			index = end;
			continue;
		}
		index++;
	}
	return null;
}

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
	let current = "";
	let i = 0;
	/** Whether the last pushed token ends exactly at `input[i]`. */
	let adjacent = false;
	let currentGlued = false;
	let parameterDepth = 0;
	let arithmeticDepth = 0;
	let commentSuppressedUntil = -1;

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

	function readOperator(): boolean {
		// Try multi-char operators first (order matters: && before &, || before |)
		const twoChar = input.slice(i, i + 2);
		if (SHELL_OPERATORS.has(twoChar)) {
			if (twoChar === "2>" && (current !== "" || adjacent || input[i - 1] === ")")) uncertainOperators.add(tokens);
			flush();
			tokens.push(twoChar);
			i += 2;
			adjacent = false;
			return true;
		}
		const oneChar = input[i];
		if (SHELL_OPERATORS.has(oneChar)) {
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
		const quoteStart = i;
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
		if (quote === '"') {
			const trueEnd = doubleQuoteEndFrom(input, quoteStart + 1);
			if (trueEnd === null || trueEnd !== i - 1) commentSuppressedUntil = trueEnd ?? input.length;
		}
		return { text, expands, variable };
	}

	while (i < input.length) {
		const ch = input[i];

		if (input.startsWith("${", i)) parameterDepth++;
		if (input.startsWith("$((", i)) arithmeticDepth++;
		else if (
			arithmeticDepth === 0 &&
			input.startsWith("((", i) &&
			input[i - 1] !== "$" &&
			(i === 0 || /[\s;&|()<>]/.test(input[i - 1]!))
		)
			arithmeticDepth++;
		if (arithmeticDepth > 0 && input.startsWith("))", i)) arithmeticDepth--;
		if (ch === "}" && parameterDepth > 0) parameterDepth--;

		if (
			ch === "#" &&
			arithmeticDepth === 0 &&
			parameterDepth === 0 &&
			i >= commentSuppressedUntil &&
			isShellCommentStart(input, i)
		) {
			while (i < input.length && input[i] !== "\n") i++;
			continue;
		}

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
		i++;
	}

	flush();
	return tokens;
}
