import { type CheckResult, SAFE, block } from "./rules/types";
import { isShellCommentStart } from "./tokenizer";

const MAX_COMBINATIONS = 200;

const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LITERAL_VALUE = /^[A-Za-z0-9._\-+@%:/=]+$/;
const UNSAFE_WORD_CHARACTERS = /[$`*?[\]{}~]/;
const BARE_REFERENCE = /^\$([A-Za-z_][A-Za-z0-9_]*)/;
const ASSIGNMENT_TARGET = /^([A-Za-z_][A-Za-z0-9_]*)\+?=/;
const FUNCTION_DEFINITION = /^[A-Za-z_][A-Za-z0-9_]*\(\)$/;
const FUNCTION_NAME = /^[^\s$`'"=]+$/;
const PRINTF_ASSIGNMENT_FLAG = /^-[A-Za-z]*v/;

const MUTATING_WORDS: ReadonlySet<string> = new Set([
	"read",
	"eval",
	"unset",
	"export",
	"local",
	"declare",
	"typeset",
	"readonly",
	"mapfile",
	"readarray",
	"source",
	".",
	"let",
	"cd",
	"pushd",
	"popd",
	"function",
	"getopts",
	"select",
]);

const LINE_DEFINITION_WORDS: ReadonlySet<string> = new Set(["function", "alias", "trap", "eval", "enable"]);
const LINE_SOURCING_WORDS: ReadonlySet<string> = new Set(["source", "."]);

const UNSUPPORTED_STRUCTURE_WORDS: ReadonlySet<string> = new Set(["case", "esac", "select"]);
const COMMAND_PREFIX_WORDS: ReadonlySet<string> = new Set(["do", "then", "else", "elif", "!", "{"]);
const OPERATORS: readonly string[] = ["&&", "||", ";;", "&>", ">>", "<<", "|", "&", ";", "(", ")", "<", ">"];

interface ScanToken {
	text: string;
	start: number;
	end: number;
	kind: "word" | "operator";
	plain: boolean;
}

interface Scan {
	tokens: ScanToken[];
	literal: Uint8Array;
	escaped: Uint8Array;
	sound: boolean;
}

interface Loop {
	name: string;
	values: string[];
	bodyStart: number;
	bodyEnd: number;
	tokenStart: number;
}

interface Binding {
	name: string;
	value: string;
	bodyStart: number;
	bodyEnd: number;
}

export interface LoopValueExpansion {
	command: string;
	bindings: { name: string; value: string }[];
}

function dequote(raw: string): string {
	return raw.replace(/\\(.)/gs, "$1").replace(/\\$/g, "").replace(/["']/g, "");
}

function scanShell(text: string): Scan {
	const length = text.length;
	const literal = new Uint8Array(length);
	const escaped = new Uint8Array(length);
	const tokens: ScanToken[] = [];
	let sound = true;
	let index = 0;
	let wordStart = -1;
	let plain = true;

	const flush = (end: number): void => {
		if (wordStart < 0) return;
		tokens.push({ text: text.slice(wordStart, end), start: wordStart, end, kind: "word", plain });
		wordStart = -1;
		plain = true;
	};

	const pushOperator = (start: number, end: number): void => {
		flush(start);
		tokens.push({ text: text.slice(start, end), start, end, kind: "operator", plain: true });
	};

	const startWord = (at: number, unquoted: boolean): void => {
		if (wordStart < 0) {
			wordStart = at;
			plain = unquoted;
		} else if (!unquoted) {
			plain = false;
		}
	};

	while (index < length) {
		const character = text[index]!;

		if (character === "\\") {
			const next = text[index + 1];
			if (next === undefined) {
				sound = false;
				break;
			}
			if (next !== "\n") {
				startWord(index, false);
				escaped[index + 1] = 1;
			}
			index += 2;
			continue;
		}

		if (character === "#" && wordStart < 0 && isShellCommentStart(text, index)) {
			while (index < length && text[index] !== "\n") {
				literal[index] = 1;
				index++;
			}
			continue;
		}

		if (character === "'") {
			const close = text.indexOf("'", index + 1);
			if (close < 0) {
				sound = false;
				break;
			}
			startWord(index, false);
			for (let k = index; k <= close; k++) literal[k] = 1;
			index = close + 1;
			continue;
		}

		if (character === '"') {
			startWord(index, false);
			let cursor = index + 1;
			let closed = false;
			while (cursor < length) {
				const current = text[cursor]!;
				if (current === "\\" && cursor + 1 < length) {
					const next = text[cursor + 1]!;
					if (next === "$" || next === "`" || next === '"' || next === "\\") escaped[cursor + 1] = 1;
					cursor += 2;
					continue;
				}
				if (current === '"') {
					closed = true;
					break;
				}
				if (current === "`" || (current === "$" && text[cursor + 1] === "(")) sound = false;
				cursor++;
			}
			if (!closed) {
				sound = false;
				break;
			}
			index = cursor + 1;
			continue;
		}

		if (character === "`" || (character === "$" && text[index + 1] === "(")) {
			sound = false;
		}

		if (/\s/.test(character)) {
			flush(index);
			if (character === "\n") {
				tokens.push({ text: "\n", start: index, end: index + 1, kind: "operator", plain: true });
			}
			index++;
			continue;
		}

		const pair = text.slice(index, index + 2);
		if (OPERATORS.includes(pair)) {
			if (pair === "<<") sound = false;
			pushOperator(index, index + 2);
			index += 2;
			continue;
		}
		if (OPERATORS.includes(character)) {
			pushOperator(index, index + 1);
			index++;
			continue;
		}

		startWord(index, true);
		index++;
	}

	if (wordStart >= 0) flush(length);

	for (const token of tokens) {
		if (token.kind === "word" && token.plain && UNSUPPORTED_STRUCTURE_WORDS.has(token.text)) sound = false;
	}

	return { tokens, literal, escaped, sound };
}

function isCommandPosition(tokens: readonly ScanToken[], index: number, from: number): boolean {
	if (index <= from) return true;
	const previous = tokens[index - 1]!;
	if (previous.kind === "operator") return true;
	return previous.plain && COMMAND_PREFIX_WORDS.has(previous.text);
}

function matchingDone(tokens: readonly ScanToken[], from: number, to: number): number {
	let depth = 1;
	for (let index = from; index < to; index++) {
		const token = tokens[index]!;
		if (token.kind !== "word" || !token.plain) continue;
		if (!isCommandPosition(tokens, index, from)) continue;
		if (token.text === "do") depth++;
		if (token.text === "done") {
			depth--;
			if (depth === 0) return index;
		}
	}
	return -1;
}

function literalValue(token: ScanToken): string | null {
	if (/\s/.test(token.text)) return null;
	if (UNSAFE_WORD_CHARACTERS.test(token.text)) return null;
	const value = dequote(token.text);
	return LITERAL_VALUE.test(value) ? value : null;
}

function flattenedWords(tokens: readonly ScanToken[]): string[] {
	const words: string[] = [];
	for (const token of tokens) {
		if (token.kind !== "word") continue;
		for (const part of dequote(token.text).split(/\s+/)) {
			if (part.length > 0) words.push(part);
		}
	}
	return words;
}

function mentionsName(content: string, name: string): boolean {
	const boundaries = new RegExp(`(^|[^A-Za-z0-9_])${name}([^A-Za-z0-9_]|$)`);
	return boundaries.test(content);
}

function bodyIsSound(
	command: string,
	scan: Scan,
	bodyTokens: readonly ScanToken[],
	name: string,
	enclosing: readonly string[],
	bodyStart: number,
	bodyEnd: number,
): boolean {
	const words = flattenedWords(bodyTokens);
	for (let index = 0; index < bodyTokens.length; index++) {
		if (definesFunctionAt(bodyTokens, index)) return false;
		if (opensArithmeticAt(bodyTokens, index)) return false;
	}
	for (let index = 0; index < words.length; index++) {
		const word = words[index]!;
		if (MUTATING_WORDS.has(word)) return false;
		if (word.startsWith("((")) return false;
		if (FUNCTION_DEFINITION.test(word)) return false;
		if (ASSIGNMENT_TARGET.exec(word)?.[1] === name) return false;
		if (word === "printf" && words.slice(index + 1).some((other) => PRINTF_ASSIGNMENT_FLAG.test(other))) return false;
		if (word === "wait" && words.slice(index + 1).some((other) => /^-[A-Za-z]*p$/.test(other))) return false;
		if (word === "for" && words[index + 1] === name) return false;
	}

	const names = [name, ...enclosing];
	for (let position = bodyStart; position < bodyEnd; position++) {
		if (command[position] !== "$" || scan.literal[position] === 1 || scan.escaped[position] === 1) continue;
		if (command[position + 1] === "{") {
			const close = command.indexOf("}", position + 2);
			if (close < 0 || close > bodyEnd) return false;
			const content = command.slice(position + 2, close);
			if (content === name) {
				position = close;
				continue;
			}
			if (names.some((candidate) => mentionsName(content, candidate))) return false;
			position = close;
			continue;
		}
		const bare = BARE_REFERENCE.exec(command.slice(position));
		if (bare !== null) position += bare[0].length - 1;
	}

	return true;
}

function collectLoops(
	command: string,
	scan: Scan,
	from: number,
	to: number,
	enclosing: readonly string[],
	loops: Loop[],
): boolean {
	const tokens = scan.tokens;
	let index = from;
	while (index < to) {
		const token = tokens[index]!;
		if (token.kind !== "word" || !token.plain || token.text !== "for" || !isCommandPosition(tokens, index, from)) {
			index++;
			continue;
		}

		const nameToken = tokens[index + 1];
		const inToken = tokens[index + 2];
		if (nameToken === undefined || inToken === undefined) return false;
		if (nameToken.kind !== "word" || !nameToken.plain || !IDENTIFIER.test(nameToken.text)) return false;
		if (inToken.kind !== "word" || !inToken.plain || inToken.text !== "in") return false;

		const words: ScanToken[] = [];
		let cursor = index + 3;
		while (cursor < to) {
			const word = tokens[cursor]!;
			if (word.kind === "operator") {
				if (word.text === ";" || word.text === "\n") {
					cursor++;
					break;
				}
				return false;
			}
			if (word.plain && word.text === "do" && isCommandPosition(tokens, cursor, from)) break;
			words.push(word);
			cursor++;
		}

		const doToken = tokens[cursor];
		if (doToken === undefined || doToken.kind !== "word" || !doToken.plain || doToken.text !== "do") return false;
		if (words.length === 0) return false;
		const values: string[] = [];
		for (const word of words) {
			const value = literalValue(word);
			if (value === null) return false;
			values.push(value);
		}

		const doneIndex = matchingDone(tokens, cursor + 1, to);
		if (doneIndex < 0 || doneIndex === cursor + 1) return false;
		const doneToken = tokens[doneIndex]!;
		const bodyTokens = tokens.slice(cursor + 1, doneIndex);
		if (!bodyIsSound(command, scan, bodyTokens, nameToken.text, enclosing, doToken.end, doneToken.start)) return false;

		loops.push({
			name: nameToken.text,
			values,
			bodyStart: doToken.end,
			bodyEnd: doneToken.start,
			tokenStart: index,
		});
		if (!collectLoops(command, scan, cursor + 1, doneIndex, [nameToken.text, ...enclosing], loops)) return false;
		index = doneIndex + 1;
	}
	return true;
}

function referenceAt(command: string, position: number): { name: string; end: number } | null {
	if (command[position + 1] === "{") {
		const close = command.indexOf("}", position + 2);
		if (close < 0) return null;
		const content = command.slice(position + 2, close);
		return IDENTIFIER.test(content) ? { name: content, end: close + 1 } : null;
	}
	const bare = BARE_REFERENCE.exec(command.slice(position));
	return bare === null ? null : { name: bare[1]!, end: position + bare[0].length };
}

function render(command: string, scan: Scan, loops: readonly Loop[], choice: readonly number[]): string {
	const bindings: Binding[] = loops.map((loop, index) => ({
		name: loop.name,
		value: loop.values[choice[index]!]!,
		bodyStart: loop.bodyStart,
		bodyEnd: loop.bodyEnd,
	}));

	let output = "";
	let position = 0;
	while (position < command.length) {
		const reference =
			command[position] === "$" && scan.literal[position] !== 1 && scan.escaped[position] !== 1
				? referenceAt(command, position)
				: null;
		if (reference === null) {
			output += command[position];
			position++;
			continue;
		}
		let binding: Binding | null = null;
		for (const candidate of bindings) {
			if (candidate.name !== reference.name) continue;
			if (position < candidate.bodyStart || position >= candidate.bodyEnd) continue;
			if (binding === null || candidate.bodyStart > binding.bodyStart) binding = candidate;
		}
		output += binding === null ? command.slice(position, reference.end) : binding.value;
		position = reference.end;
	}
	return output;
}

function commandPositionWordIs(tokens: readonly ScanToken[], index: number, from: number, words: ReadonlySet<string>): boolean {
	const token = tokens[index]!;
	return token.kind === "word" && token.plain && isCommandPosition(tokens, index, from) && words.has(token.text);
}

function definesFunctionAt(tokens: readonly ScanToken[], index: number): boolean {
	const token = tokens[index]!;
	return (
		token.kind === "word" &&
		FUNCTION_NAME.test(token.text) &&
		tokens[index + 1]?.kind === "operator" && tokens[index + 1]?.text === "(" &&
		tokens[index + 2]?.kind === "operator" && tokens[index + 2]?.text === ")"
	);
}

function opensArithmeticAt(tokens: readonly ScanToken[], index: number): boolean {
	const token = tokens[index]!;
	const next = tokens[index + 1];
	return token.kind === "operator" && token.text === "(" && next?.text === "(" && next.start === token.end;
}

function rangeIsSound(tokens: readonly ScanToken[], from: number, to: number, words: ReadonlySet<string>): boolean {
	for (let index = from; index < to; index++) {
		if (commandPositionWordIs(tokens, index, from, words)) return false;
		if (definesFunctionAt(tokens, index)) return false;
	}
	return true;
}

export function literalForLoopExpansions(command: string): LoopValueExpansion[] | null {
	const scan = scanShell(command);
	if (!scan.sound) return null;
	const tokens = scan.tokens;
	if (!rangeIsSound(tokens, 0, tokens.length, LINE_DEFINITION_WORDS)) return null;
	const loops: Loop[] = [];
	if (!collectLoops(command, scan, 0, tokens.length, [], loops)) return null;
	if (loops.length === 0) return null;

	let segmentStart = 0;
	for (let index = 0; index <= tokens.length; index++) {
		const segmentEnds = index === tokens.length || (tokens[index]!.kind === "operator" && tokens[index]!.text === "\n");
		if (!segmentEnds) continue;
		if (loops.some((loop) => loop.tokenStart >= segmentStart && loop.tokenStart < index)) {
			if (!rangeIsSound(tokens, segmentStart, index, LINE_SOURCING_WORDS)) return null;
		}
		segmentStart = index + 1;
	}

	let combinations = 1;
	for (const loop of loops) {
		combinations *= loop.values.length;
		if (combinations > MAX_COMBINATIONS) return null;
	}

	const choice = loops.map(() => 0);
	const expansions: LoopValueExpansion[] = [];
	for (let count = 0; count < combinations; count++) {
		expansions.push({
			command: render(command, scan, loops, choice),
			bindings: loops.map((loop, index) => ({ name: loop.name, value: loop.values[choice[index]!]! })),
		});
		for (let index = loops.length - 1; index >= 0; index--) {
			choice[index] = (choice[index]! + 1) % loops[index]!.values.length;
			if (choice[index] !== 0) break;
		}
	}
	return expansions;
}

export function resolveLoopValues(
	command: string,
	present: CheckResult,
	analyze: (candidate: string) => CheckResult,
): CheckResult {
	const expansions = literalForLoopExpansions(command);
	if (expansions === null) return present;
	for (const expansion of expansions) {
		const result = analyze(expansion.command);
		if (result.dangerous) {
			const values = expansion.bindings.map((binding) => `${binding.name}=${JSON.stringify(binding.value)}`).join(", ");
			return block(`${result.reason} — for loop value ${values}`, result.kind);
		}
	}
	return SAFE;
}
