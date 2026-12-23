const MAX_DEPTH = 100;
const FAILED = -1;
const DESCRIPTOR = /^(?:\d+|\{[A-Za-z_]\w*\})$/;
const SEPARATORS = "\n;&|()";

export interface ShellWord {
	start: number;
	end: number;
}

export interface ShellScan {
	words: ShellWord[];
	wordIndexByCharacter: Int32Array;
	commandNumberByCharacter: Int32Array;
}

function endOfEnclosure(text: string, start: number, close: string, depth: number): number {
	if (depth > MAX_DEPTH) return FAILED;
	let parentheses = 0;
	let index = start;
	while (index < text.length) {
		const character = text[index]!;
		if (character === "\\") {
			index += 2;
			continue;
		}
		if (close === "}" && character === "'") {
			index++;
			continue;
		}
		if (character === close && parentheses === 0) return index + 1;
		if (close === ")" && character === "#" && /[\s;&|(]/.test(text[index - 1]!)) {
			const newline = text.indexOf("\n", index);
			index = newline < 0 ? text.length : newline;
			continue;
		}
		const nested = close === "`" ? null : endOfQuoteOrExpansion(text, index, close === '"', depth + 1);
		if (nested === FAILED) return FAILED;
		if (nested !== null) {
			index = nested;
			continue;
		}
		if (close === ")" && character === "(") parentheses++;
		if (close === ")" && character === ")") parentheses--;
		index++;
	}
	return FAILED;
}

function endOfQuoteOrExpansion(text: string, index: number, quoted: boolean, depth: number): number | null {
	const character = text[index]!;
	const next = text[index + 1];
	if (character === "`") return endOfEnclosure(text, index + 1, "`", depth);
	if (character === "$") {
		if (next === "$") return index + 2;
		if (next === "(") return endOfEnclosure(text, index + 2, ")", depth);
		if (next === "{") return endOfEnclosure(text, index + 2, "}", depth);
		if (next === "'" && !quoted) {
			let end = index + 2;
			while (end < text.length && text[end] !== "'") end += text[end] === "\\" ? 2 : 1;
			return end < text.length ? end + 1 : FAILED;
		}
		return null;
	}
	if (quoted) return null;
	if (character === '"') return endOfEnclosure(text, index + 1, '"', depth);
	if (character === "'") {
		const end = text.indexOf("'", index + 1);
		return end < 0 ? FAILED : end + 1;
	}
	if ((character === "<" || character === ">") && next === "(") return endOfEnclosure(text, index + 2, ")", depth);
	return null;
}

function scanShellWordsUncached(text: string): ShellScan | null {
	const words: ShellWord[] = [];
	const wordIndexByCharacter = new Int32Array(text.length).fill(-1);
	const commandNumberByCharacter = new Int32Array(text.length);
	let command = 0;
	let start = -1;
	let redirectTarget = false;
	let index = 0;

	const endWord = () => {
		if (start === -1) return;
		if (!redirectTarget) {
			wordIndexByCharacter.fill(words.length, start, index);
			words.push({ start, end: index });
		}
		redirectTarget = false;
		start = -1;
	};
	const advance = (end: number) => {
		commandNumberByCharacter.fill(command, index, end);
		index = end;
	};

	while (index < text.length) {
		const character = text[index]!;
		if (character === "\\" && text[index + 1] === "\n") {
			advance(index + 2);
			continue;
		}
		if (character === " " || character === "\t" || character === "\r") {
			endWord();
			advance(index + 1);
			continue;
		}
		if (character === "#" && start === -1) {
			const newline = text.indexOf("\n", index);
			advance(newline < 0 ? text.length : newline);
			continue;
		}
		const redirects = ((character === "<" || character === ">") && text[index + 1] !== "(") || text.startsWith("&>", index);
		if (redirects) {
			if (start !== -1 && character !== "&" && DESCRIPTOR.test(text.slice(start, index))) start = -1;
			endWord();
			let end = index + 1;
			while (end < text.length && "<>&|".includes(text[end]!) && text[end + 1] !== "(") end++;
			advance(end);
			redirectTarget = true;
			continue;
		}
		if (SEPARATORS.includes(character)) {
			endWord();
			redirectTarget = false;
			command++;
			advance(index + 1);
			continue;
		}
		if (start === -1) start = index;
		const end = character === "\\" ? index + 2 : (endOfQuoteOrExpansion(text, index, false, 0) ?? index + 1);
		if (end === FAILED) return null;
		advance(Math.min(end, text.length));
	}
	endWord();
	return { words, wordIndexByCharacter, commandNumberByCharacter };
}

let lastShellWordsText: string | undefined;
let lastShellScan: ShellScan | null = null;
let hasLastShellScan = false;

export function scanShellWords(text: string): ShellScan | null {
	if (hasLastShellScan && text === lastShellWordsText) return lastShellScan;
	const scan = scanShellWordsUncached(text);
	lastShellWordsText = text;
	lastShellScan = scan;
	hasLastShellScan = true;
	return scan;
}
