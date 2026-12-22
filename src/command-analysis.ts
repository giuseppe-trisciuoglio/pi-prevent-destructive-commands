import { basename, extname, normalize } from "node:path";
import { HEREDOC_EXECUTOR_COMMANDS, SHELL_COMMANDS, SHELL_OPERATORS, SQL_CLIENT_COMMANDS } from "./config";
import { extractHeredocs } from "./heredoc";
import { forEachPositionalArg } from "./rules/args";
import { interpreterLanguage, simpleProgramLiterals } from "./rules/program-operands";
import { type CheckResult, SAFE } from "./rules/types";
import { hasShellVariable, isAttachedValue, isExpandableToken, isGluedToPrevious, tokenize } from "./tokenizer";

export interface CommandToken<T> {
	token: string;
	index: number;
	currentCwd: T;
	startsCommand: boolean;
}

export interface CommandTokenCursor<T> extends Iterable<CommandToken<T>> {
	next(): CommandToken<T> | undefined;
	setCurrentCwd(cwd: T): void;
	skipTo(index: number): void;
}

export function createCommandTokenCursor<T>(
	tokens: readonly string[],
	cwd: T,
): CommandTokenCursor<T> {
	let index = 0;
	let currentCwd = cwd;
	let startsCommand = true;
	const cwdStack: T[] = [];

	function next(): CommandToken<T> | undefined {
		while (index < tokens.length) {
			const tokenIndex = index++;
			const token = tokens[tokenIndex];
			if (!token) continue;

			if (token === "(") {
				cwdStack.push(currentCwd);
				startsCommand = true;
				continue;
			}
			if (token === ")") {
				currentCwd = cwdStack.pop() ?? cwd;
				startsCommand = true;
				continue;
			}
			if (SHELL_OPERATORS.has(token)) {
				startsCommand = true;
				continue;
			}

			const entry: CommandToken<T> = {
				token,
				index: tokenIndex,
				currentCwd,
				startsCommand,
			};
			startsCommand = false;
			return entry;
		}
		return undefined;
	}

	return {
		next,
		setCurrentCwd(nextCwd: T): void {
			currentCwd = nextCwd;
		},
		skipTo(nextIndex: number): void {
			index = nextIndex;
		},
		[Symbol.iterator](): Iterator<CommandToken<T>> {
			return {
				next(): IteratorResult<CommandToken<T>> {
					const entry = next();
					return entry ? { value: entry, done: false } : { value: undefined, done: true };
				},
			};
		},
	};
}

const HEREDOC_SUBSTITUTION_HINT =
	"the shell runs this substitution in the heredoc body; quote the delimiter (<<'EOF') to write it as text";

/**
 * @param analyzeSqlBody Inspects a heredoc body as SQL when the command line carries a
 *   SQL client (`psql <<EOF`). Called with `null` when the heredoc could not be parsed
 *   but the command line still redirects a heredoc into a SQL client.
 */
export function analyzeHeredocCommand(
	command: string,
	analyzeTokens: (tokens: string[]) => CheckResult,
	analyzeBody: (body: string) => CheckResult,
	analyzeSqlBody?: (body: string | null) => CheckResult,
	analyzeProgramLiterals: (literals: readonly string[]) => CheckResult = () => SAFE,
): CheckResult {
	const extraction = extractHeredocs(command);
	if (extraction === null) {
		const tokens = tokenize(command);
		const result = analyzeTokens(tokens);
		if (result.dangerous || analyzeSqlBody === undefined) return result;
		return tokens.includes("<<") && tokens.some((token) => SQL_CLIENT_COMMANDS.has(token))
			? analyzeSqlBody(null)
			: result;
	}

	const lineTokens = tokenize(extraction.text);
	const result = analyzeTokens(lineTokens);
	if (result.dangerous) return result;

	const dataHeredoc = extraction.bodies.length === 1
		? plainDataHeredoc(lineTokens, extraction.bodies[0]!, extraction.expands[0]!)
		: null;
	if (dataHeredoc !== null) {
		const body = extraction.bodies[0]!;
		const literals = dataHeredoc.language === null ? null : simpleProgramLiterals(body, dataHeredoc.language);
		const passesLiteralScan = dataHeredoc.language === null
			|| (literals !== null && !analyzeProgramLiterals(literals).dangerous);
		const bodyResult = passesLiteralScan ? SAFE : analyzeBody(body);
		if (bodyResult.dangerous) return bodyResult;
	} else if (extraction.bodies.length > 0 && lineTokens.some((token) => HEREDOC_EXECUTOR_COMMANDS.has(token))) {
		const programLanguage = stdinProgramLanguage(lineTokens);
		for (let index = 0; index < extraction.bodies.length; index++) {
			const body = extraction.bodies[index]!;
			const expanded = extraction.expands[index]! && /[$`\\]/.test(body);
			const literals = programLanguage === null || expanded ? null : simpleProgramLiterals(body, programLanguage);
			const passesLiteralScan = literals !== null && !analyzeProgramLiterals(literals).dangerous;
			const bodyResult = passesLiteralScan ? SAFE : analyzeBody(body);
			if (bodyResult.dangerous) return bodyResult;
		}
	}

	if (analyzeSqlBody !== undefined && lineTokens.some((token) => SQL_CLIENT_COMMANDS.has(token))) {
		for (const body of extraction.bodies) {
			const bodyResult = analyzeSqlBody(body);
			if (bodyResult.dangerous) return bodyResult;
		}
	}

	for (let index = 0; index < extraction.bodies.length; index++) {
		if (!extraction.expands[index]) continue;
		for (const substitution of heredocSubstitutions(extraction.bodies[index]!)) {
			const substitutionResult = analyzeBody(substitution);
			if (!substitutionResult.dangerous) continue;
			if (substitutionResult.reason.endsWith(HEREDOC_SUBSTITUTION_HINT)) return substitutionResult;
			return { ...substitutionResult, reason: `${substitutionResult.reason} — ${HEREDOC_SUBSTITUTION_HINT}` };
		}
	}

	return result;
}

interface ScannedText {
	end: number;
	text: string;
}

const parenthesizedScans = new Map<string, Map<number, ScannedText | null>>();

function heredocSubstitutions(body: string): string[] {
	parenthesizedScans.clear();
	const substitutions: string[] = [];
	let index = 0;
	while (index < body.length) {
		if (body[index] === "\\") {
			index += 2;
			continue;
		}
		if (body.startsWith("$((", index) && scanArithmetic(body, index + 3) !== null) {
			index += 3;
			continue;
		}
		const isParenthesized = body.startsWith("$(", index);
		if (!isParenthesized && body[index] !== "`") {
			index++;
			continue;
		}
		const scanned = isParenthesized ? scanParenthesized(body, index + 2) : scanBackticks(body, index + 1);
		if (scanned === null) break;
		substitutions.push(scanned.text);
		index = scanned.end;
	}
	return substitutions;
}

function scanParenthesized(source: string, start: number): ScannedText | null {
	const scans = parenthesizedScans.get(source) ?? new Map<number, ScannedText | null>();
	parenthesizedScans.set(source, scans);
	const known = scans.get(start);
	if (known !== undefined) return known;
	const scanned = scanCommand(source, start, true);
	scans.set(start, scanned);
	return scanned;
}

function scanCommand(source: string, start: number, parenthesized: boolean): ScannedText | null {
	const openCases: number[] = [];
	const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
	let text = "";
	let depth = 0;
	let index = start;
	let startsWord = true;
	let startsCommand = true;
	while (index < source.length) {
		const character = source[index]!;
		if (character === "\\") {
			const continuesLine = source[index + 1] === "\n";
			text += source.slice(index, index + 2);
			index += 2;
			if (!continuesLine) startsWord = startsCommand = false;
			continue;
		}
		if (character === "#" && startsWord) {
			while (index < source.length && source[index] !== "\n") index++;
			continue;
		}
		const nested = scanNested(source, index, false);
		if (nested === null) return null;
		if (nested !== undefined) {
			text += nested.text;
			index = nested.end;
			startsWord = startsCommand = false;
			continue;
		}
		if (character === "\n") {
			text += character;
			index++;
			for (const heredoc of heredocs.splice(0)) {
				const end = nestedHeredocEnd(source, index, heredoc);
				if (end === null) return null;
				text += source.slice(index, end);
				index = end;
			}
			startsWord = startsCommand = true;
			continue;
		}
		if (source.startsWith("<<<", index)) {
			text += "<<<";
			index += 3;
			startsWord = true;
			startsCommand = false;
			continue;
		}
		if (source.startsWith("((", index) && startsCommand) {
			const arithmetic = scanArithmetic(source, index + 2);
			if (arithmetic !== null) {
				text += `((${arithmetic.text}`;
				index = arithmetic.end;
				startsWord = true;
				startsCommand = false;
				continue;
			}
		}
		const heredoc = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s;|&<>()'"`$\\]+))/.exec(source.slice(index, index + 200));
		if (heredoc !== null) {
			heredocs.push({ delimiter: heredoc[2] ?? heredoc[3] ?? heredoc[4]!, stripTabs: heredoc[1] === "-" });
			text += heredoc[0];
			index += heredoc[0].length;
			startsWord = startsCommand = false;
			continue;
		}
		if (startsWord) {
			const word = /^[A-Za-z!{]+(?=[\s;|&<>()]|$)/.exec(source.slice(index, index + 20))?.[0];
			if (word !== undefined) {
				if (startsCommand && word === "case") openCases.push(depth);
				if (startsCommand && word === "esac") openCases.pop();
				text += word;
				index += word.length;
				startsWord = false;
				startsCommand = startsCommand && COMMAND_PREFIX_WORDS.has(word);
				continue;
			}
		}
		if (character === "(") depth++;
		if (character === ")" && openCases.at(-1) !== depth) {
			if (depth === 0 && parenthesized) return { end: index + 1, text };
			depth--;
		}
		text += character;
		index++;
		startsWord = /[\s;|&<>()]/.test(character);
		startsCommand = /[;|&()]/.test(character) || (startsCommand && /\s/.test(character));
	}
	return parenthesized ? null : { end: index, text };
}

const COMMAND_PREFIX_WORDS: ReadonlySet<string> = new Set(["!", "{", "if", "then", "elif", "else", "while", "until", "do", "time"]);

function scanNested(source: string, index: number, inDoubleQuotes: boolean): ScannedText | null | undefined {
	const prefixed = (prefix: string, scanned: ScannedText | null): ScannedText | null =>
		scanned === null ? null : { end: scanned.end, text: prefix + scanned.text };
	if (source.startsWith("$((", index)) {
		const arithmetic = scanArithmetic(source, index + 3);
		if (arithmetic !== null) return prefixed("$((", arithmetic);
	}
	if (source.startsWith("$(", index)) {
		const command = scanParenthesized(source, index + 2);
		return command === null ? null : { end: command.end, text: `$(${command.text})` };
	}
	if (source.startsWith("${", index)) return prefixed("${", scanUntil(source, index + 2, "}", inDoubleQuotes));
	if (source[index] === "`") {
		const end = backtickEnd(source, index + 1);
		return end === null ? null : { end, text: source.slice(index, end) };
	}
	if (inDoubleQuotes) return undefined;
	if (source[index] === '"') return prefixed('"', scanUntil(source, index + 1, '"', true));
	const isAnsiQuote = source.startsWith("$'", index);
	if (!isAnsiQuote && source[index] !== "'") return undefined;
	let end = index + (isAnsiQuote ? 2 : 1);
	while (end < source.length && source[end] !== "'") end += isAnsiQuote && source[end] === "\\" ? 2 : 1;
	if (end >= source.length) return null;
	const quoted = source.slice(index, end + 1);
	return { end: end + 1, text: isAnsiQuote ? `'${quoted.slice(2, -1).replaceAll("\\'", "")}'` : quoted };
}

function scanUntil(source: string, start: number, closing: '"' | "}", inDoubleQuotes: boolean): ScannedText | null {
	let text = "";
	let index = start;
	while (index < source.length) {
		const character = source[index]!;
		if (character === closing) return { end: index + 1, text: text + character };
		if (character === "\\") {
			text += source.slice(index, index + 2);
			index += 2;
			continue;
		}
		const nested = closing === "}" && character === '"'
			? scanNested(source, index, false)
			: scanNested(source, index, inDoubleQuotes);
		if (nested === null) return null;
		text += nested?.text ?? character;
		index = nested?.end ?? index + 1;
	}
	return null;
}

function scanArithmetic(source: string, start: number): ScannedText | null {
	let text = "";
	let depth = 0;
	let index = start;
	while (index < source.length) {
		const character = source[index]!;
		if (character === ")" && depth === 0) {
			return source[index + 1] === ")" ? { end: index + 2, text: `${text}))` } : null;
		}
		if (character === "\\") {
			text += source.slice(index, index + 2);
			index += 2;
			continue;
		}
		const nested = character === "'" ? undefined : scanNested(source, index, false);
		if (nested === null) return null;
		if (character === "(") depth++;
		if (character === ")") depth--;
		text += nested?.text ?? character;
		index = nested?.end ?? index + 1;
	}
	return null;
}

function nestedHeredocEnd(source: string, start: number, heredoc: { delimiter: string; stripTabs: boolean }): number | null {
	let index = start;
	while (index < source.length) {
		const newline = source.indexOf("\n", index);
		const end = newline < 0 ? source.length : newline;
		const line = source.slice(index, end);
		if ((heredoc.stripTabs ? line.replace(/^\t+/, "") : line) === heredoc.delimiter) return end;
		index = end + 1;
	}
	return null;
}

function scanBackticks(source: string, start: number): ScannedText | null {
	const end = backtickEnd(source, start);
	if (end === null) return null;
	const command = source.slice(start, end - 1).replace(/\\([$`\\])/g, "$1");
	return { end, text: scanCommand(command, 0, false)?.text ?? command };
}

function backtickEnd(source: string, start: number): number | null {
	let index = start;
	while (index < source.length) {
		if (source[index] === "`") return index + 1;
		index += source[index] === "\\" ? 2 : 1;
	}
	return null;
}

interface PlainDataHeredoc {
	language: "js" | "python" | null;
}

const SIMPLE_SEPARATORS: ReadonlySet<string> = new Set([";", "&&", "||"]);
const ECHO_LIKE_COMMANDS: ReadonlySet<string> = new Set(["echo", "printf", "grep", "rg"]);
const DATA_EXTENSIONS: ReadonlySet<string> = new Set([".md", ".txt", ".json", ".yml", ".yaml", ".toml", ".csv", ".html", ".css"]);
const NODE_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".mjs", ".cjs", ".ts"]);
const REJECTED_SIMPLE_TOKENS: ReadonlySet<string> = new Set([
	"|", "&", "(", ")", "{", "}", "2>", "2>>", "!",
	"if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "in", "select", "function", "coproc",
	"eval", "source", ".", "exec", "alias", "cd", "mv", "cp", "ln", "chmod",
]);

function plainDataHeredoc(tokens: readonly string[], body: string, expands: boolean): PlainDataHeredoc | null {
	if (expands && /[$`\\]/.test(body)) return null;
	if (tokens.filter((token) => token === "<<").length !== 1) return null;
	if (tokens.some((token, index) => REJECTED_SIMPLE_TOKENS.has(token) || /[$`\\]/.test(token) || isGluedToPrevious(tokens, index))) return null;
	const commands = simpleCommandList(tokens);
	if (commands === null) return null;
	const receiverIndex = commands.findIndex((command) => command.includes("<<"));
	if (receiverIndex < 0) return null;
	const writtenFile = dataReceiverFile(commands[receiverIndex]!);
	if (writtenFile === null) return null;

	const extension = extname(writtenFile);
	const matchingKind = extension === ".py" ? "python" : NODE_EXTENSIONS.has(extension) ? "node" : null;
	const executorKinds: string[] = [];
	let language: "js" | "python" | null = null;
	for (let index = 0; index < commands.length; index++) {
		if (index === receiverIndex) continue;
		const command = commands[index]!;
		const executorIndices = command.flatMap((token, tokenIndex) => HEREDOC_EXECUTOR_COMMANDS.has(token) ? [tokenIndex] : []);
		let scriptIndex = -1;
		if (executorIndices.length > 0) {
			const name = command[0]!;
			if (ECHO_LIKE_COMMANDS.has(name)) {
				const args = plainArgumentIndices(command);
				if (args === null || executorIndices.some((tokenIndex) => !args.has(tokenIndex))) return null;
				executorKinds.push("echo");
			} else if (name === "node" || name === "python" || name === "python3" || SHELL_COMMANDS.has(name)) {
				if (executorIndices.length !== 1 || executorIndices[0] !== 0) return null;
				const script = staticScriptFile(command);
				if (script === null) return null;
				scriptIndex = script.index;
				if (SHELL_COMMANDS.has(name)) {
					if (samePath(script.path, writtenFile)) return null;
					executorKinds.push("shell");
				} else {
					const kind = name === "node" ? "node" : "python";
					executorKinds.push(kind);
					if (kind === matchingKind || samePath(script.path, writtenFile)) language = kind === "node" ? "js" : "python";
				}
			} else {
				return null;
			}
		}
		for (let tokenIndex = 0; tokenIndex < command.length; tokenIndex++) {
			if (tokenIndex !== scriptIndex && mentionsPath(command[tokenIndex]!, writtenFile)) return null;
		}
	}

	if (!DATA_EXTENSIONS.has(extension)) {
		if (matchingKind === null || executorKinds.some((kind) => kind !== "echo" && kind !== matchingKind)) return null;
	}
	return { language };
}

function simpleCommandList(tokens: readonly string[]): string[][] | null {
	const commands: string[][] = [[]];
	for (const token of tokens) {
		if (SIMPLE_SEPARATORS.has(token)) {
			if (commands.at(-1)!.length === 0) return null;
			commands.push([]);
		} else {
			commands.at(-1)!.push(token);
		}
	}
	if (commands.at(-1)!.length === 0) commands.pop();
	return commands.length > 0 && commands.every((command) => command.length > 0) ? commands : null;
}

function staticPath(token: string | undefined): string | null {
	if (token === undefined || token === "" || token === "-" || SHELL_OPERATORS.has(token)) return null;
	if (/[$`\\*?\[\]{}~]/.test(token)) return null;
	return normalize(token);
}

function samePath(left: string | null, right: string): boolean {
	return left !== null && basename(left).toLowerCase() === basename(right).toLowerCase();
}

function mentionsPath(token: string, writtenFile: string): boolean {
	if (samePath(staticPath(token), writtenFile)) return true;
	const equals = token.indexOf("=");
	return equals > 0 && samePath(staticPath(token.slice(equals + 1)), writtenFile);
}

function heredocOperandEnd(command: readonly string[], index: number): number {
	let cursor = index + 1;
	if (command[cursor] === "-") cursor++;
	const delimiter = command[cursor];
	if (delimiter === undefined || SHELL_OPERATORS.has(delimiter)) return -1;
	return cursor + 1;
}

function dataReceiverFile(command: readonly string[]): string | null {
	if (command[0] === "cat") {
		let output: string | null = null;
		let heredocs = 0;
		for (let index = 1; index < command.length;) {
			const token = command[index]!;
			if (token === "<<") {
				const end = heredocOperandEnd(command, index);
				if (end < 0) return null;
				heredocs++;
				index = end;
			} else if (token === ">" || token === ">>") {
				if (output !== null) return null;
				output = staticPath(command[index + 1]);
				if (output === null) return null;
				index += 2;
			} else if (token.startsWith("-") && token !== "-") {
				index++;
			} else {
				return null;
			}
		}
		return heredocs === 1 ? output : null;
	}
	if (command[0] !== "tee") return null;
	let output: string | null = null;
	let heredocs = 0;
	let optionsEnded = false;
	for (let index = 1; index < command.length;) {
		const token = command[index]!;
		if (token === "<<") {
			const end = heredocOperandEnd(command, index);
			if (end < 0) return null;
			heredocs++;
			index = end;
		} else if (!optionsEnded && (token === "-a" || token === "--append")) {
			index++;
		} else if (!optionsEnded && token === "--") {
			optionsEnded = true;
			index++;
		} else {
			if (output !== null || (!optionsEnded && token.startsWith("-"))) return null;
			output = staticPath(token);
			if (output === null) return null;
			index++;
		}
	}
	return heredocs === 1 ? output : null;
}

function plainArgumentIndices(command: readonly string[]): Set<number> | null {
	const indices = new Set<number>();
	let optionsEnded = false;
	for (let index = 1; index < command.length; index++) {
		const token = command[index]!;
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			continue;
		}
		if (SHELL_OPERATORS.has(token) || (!optionsEnded && token.startsWith("-"))) return null;
		indices.add(index);
	}
	return indices;
}

function staticScriptFile(command: readonly string[]): { path: string; index: number } | null {
	let script: { path: string; index: number } | null = null;
	let optionsEnded = false;
	for (let index = 1; index < command.length; index++) {
		const token = command[index]!;
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			continue;
		}
		if (token === "<") {
			if (script !== null) return null;
			const path = staticPath(command[index + 1]);
			if (path === null) return null;
			script = { path, index: index + 1 };
			index++;
			continue;
		}
		if (SHELL_OPERATORS.has(token) || (!optionsEnded && token.startsWith("-"))) return null;
		if (script === null) {
			const path = staticPath(token);
			if (path === null) return null;
			script = { path, index };
		}
	}
	return script;
}

function stdinProgramLanguage(tokens: readonly string[]): "js" | "python" | null {
	let language: "js" | "python" | null = null;
	for (let i = 0; i < tokens.length; i++) {
		if (!HEREDOC_EXECUTOR_COMMANDS.has(tokens[i]!)) continue;
		const found = interpreterLanguage(tokens[i]!);
		if ((found !== "js" && found !== "python") || tokens[i + 1] !== "-") return null;
		if (language !== null && language !== found) return null;
		language = found;
	}
	return language;
}

export function checkQuotedCommandWrapper(
	tokens: string[],
	index: number,
	currentCwd: string,
	depth: number,
	analyze: (command: string, cwd: string, depth: number) => CheckResult,
): CheckResult {
	let dangerous: CheckResult | undefined;
	forEachPositionalArg(tokens, index, (argument) => {
		const result = analyze(argument, currentCwd, depth + 1);
		if (result.dangerous) {
			dangerous = result;
			return false;
		}
	});
	return dangerous ?? SAFE;
}

export function shellCommandScript(tokens: readonly string[], index: number): string | undefined {
	let cursor = index + 1;
	while (cursor < tokens.length) {
		const token = tokens[cursor]!;
		if (/^-[A-Za-z]*c[A-Za-z]*$/.test(token) && cursor + 1 < tokens.length) {
			const script = tokens[cursor + 1] === "--" ? cursor + 2 : cursor + 1;
			return tokens[script];
		}
		if (/^-[A-Za-z]*[oO]$/.test(token)) {
			cursor += 2;
			continue;
		}
		if (token.startsWith("-")) {
			cursor++;
			continue;
		}
		break;
	}
	return undefined;
}

export interface SedOperandClassification {
	nonFileScriptIndices: Set<number>;
	scriptFilePaths: string[];
	fileOperands: SedFileOperand[];
	unsafeInlineScript: boolean;
}

/** Read-only sed commands that take no argument (no `w`, `r`, `e`, `s`, `y`). */
const SED_READ_ONLY_COMMANDS = "pPdDnNhHgGxlz=";

export interface SedFileOperand {
	path: string;
	access: "write" | "read";
}

function scanSedRegex(script: string, start: number, delimiter: string): number {
	if (delimiter === "[") return -1;
	let escaped = false;
	let inBrackets = false;
	let firstPosition = false;
	for (let j = start; j < script.length; j++) {
		const character = script[j]!;
		if (inBrackets) {
			if (character === "\n") return -1;
			if (character === "[" && /[.=:]/.test(script[j + 1] ?? "")) {
				const characterClass = /^\[:[a-z]+:\]/.exec(script.slice(j));
				if (characterClass === null) return -1;
				j += characterClass[0].length - 1;
				firstPosition = false;
				continue;
			}
			if (character === "]" && !firstPosition) {
				inBrackets = false;
				continue;
			}
			firstPosition = false;
			continue;
		}
		if (escaped) {
			escaped = false;
			continue;
		}
		if (character === "\\") {
			if (script[j + 1] === "c") return -1;
			escaped = true;
			continue;
		}
		if (character === "\n") return -1;
		if (character === "[") {
			inBrackets = true;
			firstPosition = true;
			if (script[j + 1] === "^") j++;
			continue;
		}
		if (character === delimiter) return j + 1;
	}
	return -1;
}

function scanSedBody(script: string, start: number, delimiter: string): number {
	let escaped = false;
	for (let j = start; j < script.length; j++) {
		const character = script[j]!;
		if (escaped) {
			escaped = false;
			continue;
		}
		if (character === "\\") {
			escaped = true;
			continue;
		}
		if (character === "\n") return -1;
		if (character === delimiter) return j + 1;
	}
	return -1;
}

/**
 * Parses one sed address at `script[i]`: a line number, `$`, `first~step`,
 * `/re/` or `\cREc` (with `I`/`M` flags), and for the second address of a
 * range also `+N` and `~N`. Returns the index after it, or -1.
 */
function parseSedAddress(
	script: string,
	i: number,
	second: boolean,
	scanRegex: typeof scanSedRegex,
): number {
	const numeric = (second ? /^(?:\d+~\d+|\d+|\$|[+~]\d+)/ : /^(?:\d+~\d+|\d+|\$)/).exec(script.slice(i));
	if (numeric) return i + numeric[0].length;
	let delimiter: string;
	let j: number;
	if (script[i] === "/") {
		delimiter = "/";
		j = i + 1;
	} else if (script[i] === "\\" && i + 1 < script.length && !/[\s\\\n]/.test(script[i + 1]!)) {
		delimiter = script[i + 1]!;
		j = i + 2;
	} else {
		return -1;
	}
	const end = scanRegex(script, j, delimiter);
	if (end < 0) return -1;
	let k = end;
	while (k < script.length && (script[k] === "I" || script[k] === "M")) k++;
	return k;
}

const SED_SUBSTITUTION_FLAGS = "gpIiMm";
const SED_STANDARD_STREAMS: ReadonlySet<string> = new Set(["/dev/stdin", "/dev/stdout", "/dev/stderr"]);

function parseSedSubstitution(script: string, start: number): { end: number; writeTarget: string | null } | null {
	const delimiter = script[start + 1];
	if (delimiter === undefined || /[\s\\\n;]/.test(delimiter)) return null;
	const afterRegex = scanSedRegex(script, start + 2, delimiter);
	if (afterRegex < 0) return null;
	const afterReplacement = scanSedBody(script, afterRegex, delimiter);
	if (afterReplacement < 0) return null;
	let j = afterReplacement;
	while (j < script.length) {
		const character = script[j]!;
		if (character === "w") {
			const file = parseSedFileName(script, j + 1);
			if (file === null) return null;
			return { end: file.end, writeTarget: file.path };
		}
		if (SED_SUBSTITUTION_FLAGS.includes(character) || /\d/.test(character)) {
			j++;
			continue;
		}
		break;
	}
	return { end: j, writeTarget: null };
}

function parseSedTransliterate(script: string, start: number): number | null {
	const delimiter = script[start + 1];
	if (delimiter === undefined || /[\s\\\n;]/.test(delimiter)) return null;
	const afterSource = scanSedBody(script, start + 2, delimiter);
	if (afterSource < 0) return null;
	const afterDestination = scanSedBody(script, afterSource, delimiter);
	if (afterDestination < 0) return null;
	return afterDestination;
}

function parseSedFileName(script: string, start: number): { end: number; path: string } | null {
	let j = start;
	while (j < script.length && /[ \t]/.test(script[j]!)) j++;
	let end = j;
	while (end < script.length && script[end] !== "\n") end++;
	const path = script.slice(j, end);
	return path.length === 0 ? null : { end, path };
}

function parseSedLabel(script: string, start: number, terminators: string): number | null {
	let end = start;
	while (end < script.length && !terminators.includes(script[end]!)) {
		if (/[ \t/]/.test(script[end]!)) return null;
		end++;
	}
	if (end > start && script[end] !== "\n" && script.includes("\\\n", end)) return null;
	return end;
}

function parseSedScript(script: string, readOnly = false): SedFileOperand[] | null {
	const scanRegex = readOnly ? scanSedBody : scanSedRegex;
	const files: SedFileOperand[] = [];
	let i = 0;
	let sawCommand = false;
	const skipBlanks = () => {
		while (i < script.length && /[ \t]/.test(script[i]!)) i++;
	};
	while (i < script.length) {
		skipBlanks();
		if (i >= script.length) break;
		if (script[i] === "#") {
			while (i < script.length && script[i] !== "\n") i++;
			continue;
		}
		if (script[i] === ";" || script[i] === "\n" || script[i] === "}") {
			i++;
			continue;
		}
		const first = parseSedAddress(script, i, false, scanRegex);
		let hasAddress = false;
		if (first >= 0) {
			hasAddress = true;
			i = first;
			skipBlanks();
			if (script[i] === ",") {
				i++;
				skipBlanks();
				const second = parseSedAddress(script, i, true, scanRegex);
				if (second < 0) return null;
				i = second;
			}
		}
		skipBlanks();
		while (script[i] === "!") {
			i++;
			skipBlanks();
		}
		const command = script[i];
		if (command === undefined) return null;
		if (command === "{") {
			i++;
			continue;
		}
		if (readOnly && "syYwWrR".includes(command)) return null;
		if (command === ":") {
			if (hasAddress) return null;
			i++;
			skipBlanks();
			const labelEnd = parseSedLabel(script, i, ";\n");
			if (labelEnd === null) return null;
			i = labelEnd;
		} else if (SED_READ_ONLY_COMMANDS.includes(command)) {
			i++;
		} else if (command === "q" || command === "Q") {
			i++;
			while (i < script.length && /\d/.test(script[i]!)) i++;
		} else if (command === "b" || command === "t" || command === "T") {
			i++;
			skipBlanks();
			const labelEnd = parseSedLabel(script, i, ";\n}");
			if (labelEnd === null) return null;
			i = labelEnd;
		} else if (command === "s") {
			const substitution = parseSedSubstitution(script, i);
			if (substitution === null) return null;
			if (substitution.writeTarget !== null && !SED_STANDARD_STREAMS.has(substitution.writeTarget)) {
				files.push({ path: substitution.writeTarget, access: "write" });
			}
			i = substitution.end;
		} else if (command === "y") {
			const end = parseSedTransliterate(script, i);
			if (end === null) return null;
			i = end;
		} else if (command === "w" || command === "W") {
			const file = parseSedFileName(script, i + 1);
			if (file === null) return null;
			if (!SED_STANDARD_STREAMS.has(file.path)) files.push({ path: file.path, access: "write" });
			i = file.end;
		} else if (command === "r" || command === "R") {
			const file = parseSedFileName(script, i + 1);
			if (file === null) return null;
			if (!SED_STANDARD_STREAMS.has(file.path)) files.push({ path: file.path, access: "read" });
			i = file.end;
		} else {
			return null;
		}
		sawCommand = true;
		skipBlanks();
		if (i < script.length && !/[;\n}]/.test(script[i]!)) return null;
	}
	return sawCommand || script === "" ? files : null;
}

interface SedScriptChunk {
	script: string;
	index: number | null;
	mainExempts: boolean;
	mainBlocks: boolean;
}

function parseExemptibleSedScript(tokens: readonly string[], index: number, script: string): SedFileOperand[] | null {
	if (isExpandableToken(script) || hasShellVariable(script) || isGluedToPrevious(tokens, index + 1)) return null;
	return parseSedScript(script);
}

function isReadOnlyAddressScript(script: string): boolean {
	return /[/\\]/.test(script) && script !== "" && parseSedScript(script, true) !== null;
}

function sedScriptAndFileFollow(tokens: readonly string[], start: number, endIndex: number, implicitInputFiles = false): boolean {
	let cursor = start;
	let optionsEnded = false;
	let expectsExpression = false;
	let expectsScriptFile = false;
	let expressionProvided = false;
	let scriptFileProvided = false;
	let scriptPositional = false;
	let fileCount = 0;
	while (cursor < endIndex) {
		const token = tokens[cursor];
		if (token === undefined || SHELL_OPERATORS.has(token)) break;
		if (expectsExpression) {
			expressionProvided = true;
			expectsExpression = false;
			cursor++;
			continue;
		}
		if (expectsScriptFile) {
			scriptFileProvided = true;
			expectsScriptFile = false;
			cursor++;
			continue;
		}
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			cursor++;
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			if ((token === "--expression=" || token === "--file=") && isAttachedValue(tokens, cursor + 1)) {
				if (token === "--expression=") expressionProvided = true;
				else scriptFileProvided = true;
				cursor += 2;
				continue;
			}
			if (token === "-e" || token === "--expression") {
				expectsExpression = true;
				cursor++;
				continue;
			}
			if (token.startsWith("--expression=")) {
				expressionProvided = true;
				cursor++;
				continue;
			}
			if (token === "-f" || token === "--file") {
				expectsScriptFile = true;
				cursor++;
				continue;
			}
			if (token.startsWith("--file=")) {
				scriptFileProvided = true;
				cursor++;
				continue;
			}
			if (token.startsWith("-e") && token.length > 2) {
				expressionProvided = true;
				cursor++;
				continue;
			}
			if (token.startsWith("-f") && token.length > 2) {
				scriptFileProvided = true;
				cursor++;
				continue;
			}
			if (/^--e[a-z]*=./.test(token)) expressionProvided = true;
			if (/^--fi[a-z]*=./.test(token)) scriptFileProvided = true;
			const cluster = /^-[nErsuzaHl]+([ef])([^]*)$/.exec(token);
			if (cluster !== null) {
				const [, option, value] = cluster;
				if (value === "") {
					if (option === "e") expectsExpression = true;
					else expectsScriptFile = true;
				} else if (option === "e") {
					expressionProvided = true;
				} else {
					scriptFileProvided = true;
				}
			}
			cursor++;
			continue;
		}
		if (!expressionProvided && !scriptFileProvided && !scriptPositional) scriptPositional = true;
		else fileCount++;
		cursor++;
	}
	return (expressionProvided || scriptFileProvided || scriptPositional) && (fileCount > 0 || implicitInputFiles);
}

export function classifySedOperands(
	tokens: readonly string[],
	sedIndex: number,
	endIndex = tokens.length,
	implicitInputFiles = false,
): SedOperandClassification {
	const nonFileScriptIndices = new Set<number>();
	const scriptFilePaths: string[] = [];
	const fileOperands: SedFileOperand[] = [];
	const chunks: (SedScriptChunk & { files: SedFileOperand[] | null })[] = [];
	let cursor = sedIndex + 1;
	let optionsEnded = false;
	let expressionProvided = false;
	let scriptFileProvided = false;
	let expectsExpression = false;
	let expectsScriptFile = false;
	let emptyBackupSuffix = false;
	let positionalCount = 0;
	let afterEmptyToken = false;

	const addScript = (
		tokenIndex: number,
		script: string,
		form: "positional" | "expression" | "attached" | "attachedValue",
	) => {
		const readOnly = isReadOnlyAddressScript(script);
		const separate = !afterEmptyToken && (form === "positional" || form === "expression");
		const afterOperand = positionalCount > 0;
		chunks.push({
			script,
			index: form === "attached" ? null : tokenIndex,
			files: afterOperand ? null : parseExemptibleSedScript(tokens, tokenIndex, script),
			mainExempts: separate && readOnly,
			mainBlocks:
				!afterEmptyToken &&
				(form === "expression" || form === "attached") &&
				script.startsWith("/") &&
				!readOnly,
		});
	};

	while (cursor < endIndex) {
		const token = tokens[cursor];
		if (token === undefined || SHELL_OPERATORS.has(token)) break;

		if (expectsExpression) {
			addScript(cursor, token, "expression");
			afterEmptyToken ||= token === "";
			expressionProvided = true;
			expectsExpression = false;
			cursor++;
			continue;
		}
		if (expectsScriptFile) {
			scriptFilePaths.push(token);
			scriptFileProvided = true;
			expectsScriptFile = false;
			cursor++;
			continue;
		}

		const previousIsInPlace = /^-[A-Za-z]*[iI]$/.test(tokens[cursor - 1] ?? "");
		if (previousIsInPlace && token === "") {
			emptyBackupSuffix = true;
			afterEmptyToken = true;
			cursor++;
			continue;
		}
		if (previousIsInPlace && /^\.[^/]*$/.test(token) && sedScriptAndFileFollow(tokens, cursor + 1, endIndex, implicitInputFiles)) {
			cursor++;
			continue;
		}

		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			cursor++;
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			if ((token === "--expression=" || token === "--file=") && isAttachedValue(tokens, cursor + 1)) {
				const value = tokens[cursor + 1]!;
				if (token === "--expression=") {
					addScript(cursor + 1, value, "attachedValue");
					expressionProvided = true;
				} else {
					scriptFilePaths.push(value);
					scriptFileProvided = true;
				}
				cursor += 2;
				continue;
			}
			if (token === "-e" || token === "--expression") {
				expectsExpression = true;
				cursor++;
				continue;
			}
			if (token.startsWith("--expression=")) {
				addScript(cursor, token.slice("--expression=".length), "attached");
				expressionProvided = true;
				cursor++;
				continue;
			}
			if (token === "-f" || token === "--file") {
				expectsScriptFile = true;
				cursor++;
				continue;
			}
			if (token.startsWith("--file=")) {
				scriptFilePaths.push(token.slice("--file=".length));
				scriptFileProvided = true;
				cursor++;
				continue;
			}
			if (token.startsWith("-e") && token.length > 2) {
				addScript(cursor, token.slice(2), "attached");
				expressionProvided = true;
				cursor++;
				continue;
			}
			if (token.startsWith("-f") && token.length > 2) {
				scriptFilePaths.push(token.slice(2));
				scriptFileProvided = true;
				cursor++;
				continue;
			}

			if (/^--e[a-z]*=./.test(token)) {
				chunks.push({ script: "", index: null, files: null, mainExempts: false, mainBlocks: false });
				expressionProvided = true;
			}
			if (/^--fi[a-z]*=./.test(token)) scriptFileProvided = true;
			const cluster = /^-[nErsuzaHl]+([ef])([^]*)$/.exec(token);
			if (cluster !== null) {
				const [, option, value] = cluster;
				if (value === "") {
					if (option === "e") expectsExpression = true;
					else expectsScriptFile = true;
				} else if (option === "e") {
					addScript(cursor, value!, "attachedValue");
					expressionProvided = true;
				} else {
					scriptFilePaths.push(value!);
					scriptFileProvided = true;
				}
			}
			cursor++;
			continue;
		}

		if (!expressionProvided && !scriptFileProvided && positionalCount === 0) {
			const allowSlashScript = !emptyBackupSuffix || !token.startsWith("/") || sedScriptAndFileFollow(tokens, cursor, endIndex, implicitInputFiles);
			if (allowSlashScript) addScript(cursor, token, "positional");
		}
		afterEmptyToken ||= token === "";
		positionalCount++;
		cursor++;
	}

	const onlyOperandMayBeFile = emptyBackupSuffix && !expressionProvided && positionalCount === 1 && !implicitInputFiles;
	const allParsed =
		!scriptFileProvided && !onlyOperandMayBeFile && chunks.every((chunk) => chunk.files !== null);
	let unsafeInlineScript = false;
	for (const chunk of chunks) {
		if (allParsed && /[/\\]/.test(chunk.script)) {
			if (chunk.index !== null) nonFileScriptIndices.add(chunk.index);
			fileOperands.push(...chunk.files!);
		} else if (chunk.mainExempts && chunk.index !== null) {
			nonFileScriptIndices.add(chunk.index);
		} else if (chunk.mainBlocks) {
			unsafeInlineScript = true;
		}
	}

	return { nonFileScriptIndices, scriptFilePaths, fileOperands, unsafeInlineScript };
}
