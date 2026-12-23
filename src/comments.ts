import { UNVERIFIABLE_SED_SCRIPT, nestedHeredocEnd } from "./command-analysis";
import { resolveLoopValues } from "./for-loops";
import type { CheckResult } from "./rules/types";

const CERTAIN_WORD_BREAKS = " \t\n;&|";
const CERTAIN_STOPS = "\\`()";
const WORD_BREAKS = " \t\n;&|()<>";
const MAX_SCAN_DEPTH = 100;
const FAILED = -1;

const VARIABLE = /\$[A-Za-z_][A-Za-z0-9_]*/y;
const KEPT_FROM_COMMENT = /\\*['"`]|<<-?[ \t]*[^\s;|&<>()]+/g;
const KEYWORD = /[A-Za-z!{]+(?=[\s;|&<>()]|$)/y;
const PREFIX_WORDS: ReadonlySet<string> = new Set(["!", "{", "if", "then", "elif", "else", "while", "until", "do", "time", "for"]);
const DELIMITER_PART = /'([^'\n]*)'|"([^"\n\\$`]*)"|\\([^\n])|([^\s;|&<>()'"`$\\]+)/y;

interface Heredoc {
	delimiter: string;
	stripTabs: boolean;
}

function lineEnd(source: string, start: number, limit: number): number {
	const newline = source.indexOf("\n", start);
	return newline < 0 || newline > limit ? limit : newline;
}

export function removeCertainComments(command: string): string {
	let output = "";
	let copied = 0;
	let index = 0;
	while (index < command.length) {
		const character = command[index]!;
		if (character === "#" && (index === 0 || CERTAIN_WORD_BREAKS.includes(command[index - 1]!))) {
			const end = lineEnd(command, index, command.length);
			const kept = command.slice(index, end).match(KEPT_FROM_COMMENT)?.join("") ?? "";
			output += command.slice(copied, index) + kept;
			copied = index = end;
			continue;
		}
		if (character === "'" || character === '"') {
			const close = command.indexOf(character, index + 1);
			if (close < 0 || (character === '"' && /[\\$`]/.test(command.slice(index, close)))) break;
			index = close + 1;
			continue;
		}
		if (character === "$") {
			VARIABLE.lastIndex = index;
			if (!VARIABLE.test(command)) break;
			index = VARIABLE.lastIndex;
			continue;
		}
		if (CERTAIN_STOPS.includes(character) || command.startsWith("<<", index) || command.startsWith("=~", index)) break;
		if (character === "[" && /\w/.test(command[index - 1] ?? "")) break;
		index++;
	}
	return output + command.slice(copied);
}

interface Span {
	start: number;
	end: number;
}

class CommentScanner {
	readonly comments: Span[] = [];
	readonly neutral: Span[] = [];
	readonly quoted: Span[] = [];
	private steps: number;
	private depth = 0;

	constructor(
		private readonly source: string,
		private readonly collectNeutral = false,
		private readonly collectQuoted = false,
	) {
		this.steps = source.length * 4 + 1000;
	}

	command(start: number, limit: number, parenthesized: boolean): number {
		const source = this.source;
		const heredocs: Heredoc[] = [];
		const openCases: number[] = [];
		let parentheses = 0;
		let index = start;
		let startsWord = true;
		let startsCommand = true;
		while (index < limit) {
			if (this.steps-- <= 0) return FAILED;
			const character = source[index]!;
			if (character === "\\") {
				if (source[index + 1] !== "\n") startsWord = startsCommand = false;
				index += 2;
				continue;
			}
			if (character === "#" && startsWord) {
				const end = lineEnd(source, index, limit);
				this.comments.push({ start: index, end });
				index = end;
				continue;
			}
			if (character === "\n") {
				for (const heredoc of heredocs.splice(0)) {
					const end = nestedHeredocEnd(source, index + 1, heredoc);
					if (end === null || end > limit) return FAILED;
					index = end;
				}
				if (source[index] === "\n") index++;
				startsWord = startsCommand = true;
				continue;
			}
			if (source.startsWith("((", index) && startsCommand) {
				const end = this.tryArithmetic(index + 2, limit);
				if (end !== FAILED) {
					index = end;
					startsWord = true;
					startsCommand = false;
					continue;
				}
			}
			const nested = this.nested(index, limit, false);
			if (nested !== null) {
				if (nested === FAILED || (heredocs.length > 0 && source.slice(index, nested).includes("\n"))) return FAILED;
				index = nested;
				startsWord = startsCommand = false;
				continue;
			}
			if (source.startsWith("<<<", index)) {
				index += 3;
				startsWord = true;
				continue;
			}
			if (source.startsWith("<<", index)) {
				index = this.heredocRedirect(index + 2, heredocs);
				if (index === FAILED) return FAILED;
				startsWord = startsCommand = false;
				continue;
			}
			if (startsWord) {
				KEYWORD.lastIndex = index;
				const word = KEYWORD.exec(source)?.[0];
				if (word !== undefined) {
					if (startsCommand && word === "case") openCases.push(parentheses);
					if (startsCommand && word === "esac") openCases.pop();
					index += word.length;
					startsWord = false;
					startsCommand = startsCommand && PREFIX_WORDS.has(word);
					continue;
				}
			}
			if (character === "(") parentheses++;
			if (character === ")" && openCases.at(-1) !== parentheses) {
				if (parentheses === 0 && parenthesized) return heredocs.length > 0 ? FAILED : index + 1;
				parentheses--;
			}
			index++;
			startsWord = WORD_BREAKS.includes(character);
			startsCommand = ";&|()".includes(character) || (startsCommand && startsWord && character !== "<" && character !== ">");
		}
		return parenthesized ? FAILED : limit;
	}

	private heredocRedirect(start: number, heredocs: Heredoc[]): number {
		const source = this.source;
		let index = start;
		const stripTabs = source[index] === "-";
		if (stripTabs) index++;
		while (source[index] === " " || source[index] === "\t") index++;
		let delimiter = "";
		let found = false;
		for (;;) {
			DELIMITER_PART.lastIndex = index;
			const part = DELIMITER_PART.exec(source);
			if (part === null) break;
			delimiter += part[1] ?? part[2] ?? part[3] ?? part[4]!;
			index = DELIMITER_PART.lastIndex;
			found = true;
		}
		if (!found || (index < source.length && !WORD_BREAKS.includes(source[index]!))) return FAILED;
		heredocs.push({ delimiter, stripTabs });
		return index;
	}

	private nested(index: number, limit: number, quoted: boolean): number | null {
		const source = this.source;
		const character = source[index]!;
		if (character === "$") {
			if (source[index + 1] === "$") return index + 2;
			if (source.startsWith("$((", index)) {
				const end = this.tryArithmetic(index + 3, limit);
				if (end !== FAILED) return end;
			}
			if (source[index + 1] === "(") return this.deeper(() => this.command(index + 2, limit, true));
			if (source[index + 1] === "{") return this.deeper(() => this.parameter(index + 2, limit, quoted));
			if (source[index + 1] === "'" && !quoted) return this.ansiQuoted(index + 2, limit);
			return null;
		}
		if (character === "`") return this.deeper(() => this.backticks(index + 1, limit));
		if (quoted) return null;
		if (character === "'") {
			const close = source.indexOf("'", index + 1);
			if (close < 0 || close >= limit) return FAILED;
			if (this.collectQuoted) this.quoted.push({ start: index, end: close + 1 });
			return close + 1;
		}
		if (character === '"') return this.deeper(() => this.doubleQuoted(index + 1, limit));
		if ((character === "<" || character === ">") && source[index + 1] === "(") {
			return this.deeper(() => this.command(index + 2, limit, true));
		}
		return null;
	}

	private deeper(scan: () => number): number {
		if (this.depth >= MAX_SCAN_DEPTH) return FAILED;
		this.depth++;
		const end = scan();
		this.depth--;
		return end;
	}

	private ansiQuoted(start: number, limit: number): number {
		const span = this.collectQuoted ? { start: start - 2, end: FAILED } : null;
		if (span !== null) this.quoted.push(span);
		let index = start;
		while (index < limit) {
			if (this.source[index] === "'") {
				if (this.collectNeutral) this.neutral.push({ start: start - 2, end: index + 1 });
				if (span !== null) span.end = index + 1;
				return index + 1;
			}
			index += this.source[index] === "\\" ? 2 : 1;
		}
		return FAILED;
	}

	private backticks(start: number, limit: number): number {
		let close = start;
		while (close < limit && this.source[close] !== "`") close += this.source[close] === "\\" ? 2 : 1;
		if (close >= limit || this.command(start, close, false) === FAILED) return FAILED;
		return close + 1;
	}

	private doubleQuoted(start: number, limit: number): number {
		const span = this.collectQuoted ? { start: start - 1, end: FAILED } : null;
		if (span !== null) this.quoted.push(span);
		let index = start;
		let replaceable = false;
		while (index < limit) {
			if (this.steps-- <= 0) return FAILED;
			const character = this.source[index]!;
			if (character === '"') {
				if (replaceable && this.collectNeutral) this.neutral.push({ start: start - 1, end: index + 1 });
				if (span !== null) span.end = index + 1;
				return index + 1;
			}
			if (character === "\\") {
				index += 2;
				continue;
			}
			const nested = this.nested(index, limit, true);
			if (nested === FAILED) return FAILED;
			if (this.source.startsWith("$(", index) || (nested !== null && this.source.slice(index, nested).includes('"'))) replaceable = true;
			index = nested ?? index + 1;
		}
		return FAILED;
	}

	private parameter(start: number, limit: number, quoted: boolean): number {
		let index = start;
		while (index < limit) {
			if (this.steps-- <= 0) return FAILED;
			const character = this.source[index]!;
			if (character === "}") return index + 1;
			if (character === "\\") {
				index += 2;
				continue;
			}
			if (quoted && character === "'") return FAILED;
			const nested = character === '"' ? this.deeper(() => this.doubleQuoted(index + 1, limit)) : this.nested(index, limit, quoted);
			if (nested === FAILED) return FAILED;
			index = nested ?? index + 1;
		}
		return FAILED;
	}

	private tryArithmetic(start: number, limit: number): number {
		const found = this.comments.length;
		const foundQuoted = this.quoted.length;
		const depth = this.depth;
		const end = this.deeper(() => this.arithmetic(start, limit));
		if (end === FAILED) {
			this.comments.length = found;
			this.quoted.length = foundQuoted;
			this.depth = depth;
		}
		return end;
	}

	private arithmetic(start: number, limit: number): number {
		let parentheses = 0;
		let index = start;
		while (index < limit) {
			if (this.steps-- <= 0) return FAILED;
			const character = this.source[index]!;
			if (character === "\\") {
				index += 2;
				continue;
			}
			if (character === ")" && parentheses === 0) return this.source[index + 1] === ")" ? index + 2 : FAILED;
			if (character === "(") parentheses++;
			if (character === ")") parentheses--;
			const nested = character === "<" || character === ">" ? null : this.nested(index, limit, false);
			if (nested === FAILED) return FAILED;
			index = nested ?? index + 1;
		}
		return FAILED;
	}
}

export function removeComments(command: string): string {
	if (!command.includes("#")) return command;
	const scanner = new CommentScanner(command);
	scanner.command(0, command.length, false);
	let output = "";
	let copied = 0;
	for (const comment of scanner.comments.sort((a, b) => a.start - b.start)) {
		if (comment.start < copied) continue;
		output += command.slice(copied, comment.start);
		copied = comment.end;
	}
	return output + command.slice(copied);
}

export function neutralizeQuotedTexts(command: string, keepNewlines = false): string | null {
	if (!/[$`]/.test(command)) return null;
	const scanner = new CommentScanner(command, true);
	if (scanner.command(0, command.length, false) === FAILED || scanner.neutral.length === 0) return null;
	let output = "";
	let copied = 0;
	for (const span of scanner.neutral.sort((a, b) => a.start - b.start)) {
		if (span.start < copied) continue;
		const newline = keepNewlines && /^\$'.*\\n/s.test(command.slice(span.start, span.end));
		output += command.slice(copied, span.start) + (newline ? "'\n'" : "x");
		copied = span.end;
	}
	return output + command.slice(copied);
}

export function unescapeQuotedTexts(command: string, shouldUnescape: (start: number) => boolean = () => true): string | null {
	if (!command.includes("\\")) return command;
	const scanner = new CommentScanner(command, false, true);
	if (scanner.command(0, command.length, false) === FAILED) return null;
	let output = "";
	let copied = 0;
	for (const span of scanner.quoted) {
		if (span.end < 0 || span.start < copied) continue;
		const text = command.slice(span.start, span.end);
		output += command.slice(copied, span.start) + (shouldUnescape(span.start) ? text.replaceAll("\\", "") : text);
		copied = span.end;
	}
	return output + command.slice(copied);
}

export function checkReadings(command: string, depth: number, analyze: (text: string) => CheckResult): CheckResult {
	const resolve = (text: string, read: (candidate: string) => CheckResult): CheckResult => {
		const result = read(text);
		if (depth > 0 || !result.dangerous) return result;
		return resolveLoopValues(text, result, read);
	};
	const readPresent = depth > 0 ? analyze : (text: string) => analyze(removeCertainComments(text));
	const present = resolve(command, readPresent);
	if (present.dangerous) return present;
	const stripped = removeComments(command);
	if (stripped !== (depth > 0 ? command : removeCertainComments(command))) {
		const second = resolve(stripped, analyze);
		if (second.dangerous) return second;
	}
	const neutral = neutralizeQuotedTexts(stripped);
	if (neutral === null || neutral === stripped) return present;
	let third = resolve(neutral, analyze);
	if (third.reason?.startsWith(UNVERIFIABLE_SED_SCRIPT)) third = resolve(neutralizeQuotedTexts(stripped, true)!, analyze);
	return third.dangerous ? third : present;
}

export class NestedVerdicts {
	private verdicts: Map<string, CheckResult> | null = null;

	reset(): void {
		this.verdicts?.clear();
	}

	get(depth: number, key: string, compute: () => CheckResult): CheckResult {
		if (depth === 0) {
			this.verdicts = new Map();
			try {
				return compute();
			} finally {
				this.verdicts = null;
			}
		}
		const id = `${depth}\0${key}`;
		const known = this.verdicts?.get(id);
		if (known !== undefined) return known;
		const result = compute();
		this.verdicts?.set(id, result);
		return result;
	}
}
