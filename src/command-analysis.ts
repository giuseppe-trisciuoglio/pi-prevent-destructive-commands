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

	const shellAnalyzedBodies = new Set<number>();
	const dataHeredoc = extraction.bodies.length === 1
		? plainDataHeredoc(lineTokens, extraction.bodies[0]!, extraction.expands[0]!)
		: null;
	if (dataHeredoc !== null) {
		const body = extraction.bodies[0]!;
		const literals = dataHeredoc.language === null ? null : simpleProgramLiterals(body, dataHeredoc.language);
		const passesLiteralScan = dataHeredoc.language === null
			|| (literals !== null && !analyzeProgramLiterals(literals).dangerous);
		const bodyResult = passesLiteralScan ? SAFE : analyzeBody(body);
		if (!passesLiteralScan) shellAnalyzedBodies.add(0);
		if (bodyResult.dangerous) return bodyResult;
	} else if (extraction.bodies.length > 0 && lineTokens.some((token) => HEREDOC_EXECUTOR_COMMANDS.has(token))) {
		const programLanguage = stdinProgramLanguage(lineTokens);
		for (let index = 0; index < extraction.bodies.length; index++) {
			const body = extraction.bodies[index]!;
			const expanded = extraction.expands[index]! && /[$`\\]/.test(body);
			const literals = programLanguage === null || expanded ? null : simpleProgramLiterals(body, programLanguage);
			const passesLiteralScan = literals !== null && !analyzeProgramLiterals(literals).dangerous;
			const bodyResult = passesLiteralScan ? SAFE : analyzeBody(body);
			if (!passesLiteralScan) shellAnalyzedBodies.add(index);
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
		if (!extraction.expands[index] || shellAnalyzedBodies.has(index)) continue;
		for (const substitution of heredocSubstitutions(extraction.bodies[index]!)) {
			const substitutionResult = analyzeBody(substitution);
			if (substitutionResult.dangerous) return substitutionResult;
		}
	}

	return result;
}

function heredocSubstitutions(body: string): string[] {
	const substitutions: string[] = [];
	let index = 0;
	while (index < body.length) {
		if (body[index] === "\\") {
			index += index + 1 < body.length ? 2 : 1;
			continue;
		}
		if (body[index] === "$" && body[index + 1] === "(") {
			if (body[index + 2] === "(") {
				index += 2;
				continue;
			}
			const end = parenthesizedSubstitutionEnd(body, index + 2);
			if (end === null) break;
			substitutions.push(withoutShellComments(body.slice(index + 2, end - 1)));
			index = end;
			continue;
		}
		if (body[index] === "`") {
			const end = backtickSubstitutionEnd(body, index + 1);
			if (end === null) break;
			substitutions.push(body.slice(index + 1, end));
			index = end + 1;
			continue;
		}
		index++;
	}
	return substitutions;
}

function parenthesizedSubstitutionEnd(body: string, start: number): number | null {
	let depth = 1;
	let quote: "'" | '"' | null = null;
	let index = start;
	while (index < body.length) {
		const character = body[index]!;
		if (quote !== null) {
			if (quote !== "'" && character === "\\") {
				index += index + 1 < body.length ? 2 : 1;
				continue;
			}
			if (quote === '"' && character === "$" && body[index + 1] === "(" && body[index + 2] !== "(") {
				const end = parenthesizedSubstitutionEnd(body, index + 2);
				if (end === null) return null;
				index = end;
				continue;
			}
			if (quote === '"' && character === "$" && body[index + 1] === "{") {
				const end = bracedExpansionEnd(body, index + 2);
				if (end === null) return null;
				index = end;
				continue;
			}
			if (quote === '"' && character === "`") {
				const end = backtickSubstitutionEnd(body, index + 1);
				if (end === null) return null;
				index = end + 1;
				continue;
			}
			if (character === quote) {
				quote = null;
				index++;
				continue;
			}
			index++;
			continue;
		}
		if (character === "\\") {
			index += index + 1 < body.length ? 2 : 1;
			continue;
		}
		if (character === "#" && startsShellWord(body, index, start)) {
			const newline = body.indexOf("\n", index + 1);
			index = newline < 0 ? body.length : newline + 1;
			continue;
		}
		if ((character === "<" && body[index + 1] === "<") || isCaseWord(body, index, start)) {
			return lastParenthesizedSubstitutionEnd(body, start);
		}
		if (character === "$" && body[index + 1] === "{") {
			const end = bracedExpansionEnd(body, index + 2);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			index++;
			continue;
		}
		if (character === "`") {
			const end = backtickSubstitutionEnd(body, index + 1);
			if (end === null) return null;
			index = end + 1;
			continue;
		}
		if (character === "(") depth++;
		if (character === ")") {
			depth--;
			if (depth === 0) return index + 1;
		}
		index++;
	}
	return null;
}

function withoutShellComments(command: string): string {
	let result = "";
	let quote: "'" | '"' | null = null;
	let index = 0;
	while (index < command.length) {
		const character = command[index]!;
		if (quote !== null) {
			result += character;
			if (quote !== "'" && character === "\\" && index + 1 < command.length) {
				result += command[index + 1]!;
				index += 2;
				continue;
			}
			if (character === quote) quote = null;
			index++;
			continue;
		}
		if (character === "\\") {
			result += character;
			if (index + 1 < command.length) result += command[index + 1]!;
			index += index + 1 < command.length ? 2 : 1;
			continue;
		}
		if (character === "#" && startsShellWord(command, index, 0)) {
			const newline = command.indexOf("\n", index + 1);
			if (newline < 0) break;
			result += "\n";
			index = newline + 1;
			continue;
		}
		if (character === "'" || character === '"') quote = character;
		result += character;
		index++;
	}
	return result;
}

function bracedExpansionEnd(body: string, start: number): number | null {
	let depth = 1;
	let quote: "'" | '"' | null = null;
	let index = start;
	while (index < body.length) {
		const character = body[index]!;
		if (quote !== null) {
			if (quote !== "'" && character === "\\") {
				index += index + 1 < body.length ? 2 : 1;
				continue;
			}
			if (quote === '"' && character === "$" && body[index + 1] === "(" && body[index + 2] !== "(") {
				const end = parenthesizedSubstitutionEnd(body, index + 2);
				if (end === null) return null;
				index = end;
				continue;
			}
			if (quote === '"' && character === "$" && body[index + 1] === "{") {
				const end = bracedExpansionEnd(body, index + 2);
				if (end === null) return null;
				index = end;
				continue;
			}
			if (quote === '"' && character === "`") {
				const end = backtickSubstitutionEnd(body, index + 1);
				if (end === null) return null;
				index = end + 1;
				continue;
			}
			if (character === quote) {
				quote = null;
				index++;
				continue;
			}
			index++;
			continue;
		}
		if (character === "\\") {
			index += index + 1 < body.length ? 2 : 1;
			continue;
		}
		if (character === "$" && body[index + 1] === "(" && body[index + 2] !== "(") {
			const end = parenthesizedSubstitutionEnd(body, index + 2);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === "$" && body[index + 1] === "{") {
			const end = bracedExpansionEnd(body, index + 2);
			if (end === null) return null;
			index = end;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			index++;
			continue;
		}
		if (character === "`") {
			const end = backtickSubstitutionEnd(body, index + 1);
			if (end === null) return null;
			index = end + 1;
			continue;
		}
		if (character === "{") depth++;
		if (character === "}") {
			depth--;
			if (depth === 0) return index + 1;
		}
		index++;
	}
	return null;
}

function startsShellWord(body: string, index: number, start: number): boolean {
	if (index === start) return true;
	const previous = body[index - 1]!;
	return /\s/.test(previous) || ";|&<>()".includes(previous);
}

function isCaseWord(body: string, index: number, start: number): boolean {
	return body.startsWith("case", index)
		&& startsShellWord(body, index, start)
		&& (index + 4 === body.length || /[\s;|&<>()]/.test(body[index + 4]!));
}

function lastParenthesizedSubstitutionEnd(body: string, start: number): number | null {
	const end = body.lastIndexOf(")");
	return end >= start ? end + 1 : null;
}

function backtickSubstitutionEnd(body: string, start: number): number | null {
	let index = start;
	while (index < body.length) {
		if (body[index] === "\\") {
			index += index + 1 < body.length ? 2 : 1;
			continue;
		}
		if (body[index] === "`") return index;
		index++;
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
		if (script[i] === ";" || script[i] === "\n" || script[i] === "}") {
			i++;
			continue;
		}
		const first = parseSedAddress(script, i, false, scanRegex);
		if (first >= 0) {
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
		if (SED_READ_ONLY_COMMANDS.includes(command)) {
			i++;
		} else if (command === "q" || command === "Q") {
			i++;
			while (i < script.length && /\d/.test(script[i]!)) i++;
		} else if (command === "b" || command === "t" || command === "T") {
			i++;
			skipBlanks();
			if (i < script.length && !/[;\n}]/.test(script[i]!)) return null;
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

export function classifySedOperands(
	tokens: readonly string[],
	sedIndex: number,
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

	while (cursor < tokens.length) {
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

		if (token === "" && /^-[A-Za-z]*[iI]$/.test(tokens[cursor - 1] ?? "")) {
			emptyBackupSuffix = true;
			afterEmptyToken = true;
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
			if (!emptyBackupSuffix || !token.startsWith("/")) addScript(cursor, token, "positional");
		}
		afterEmptyToken ||= token === "";
		positionalCount++;
		cursor++;
	}

	const onlyOperandMayBeFile = emptyBackupSuffix && !expressionProvided && positionalCount === 1;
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
