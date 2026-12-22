import { extname, normalize } from "node:path";
import { HEREDOC_EXECUTOR_COMMANDS, SHELL_COMMANDS, SHELL_OPERATORS, SQL_CLIENT_COMMANDS } from "./config";
import { extractHeredocs } from "./heredoc";
import { forEachPositionalArg } from "./rules/args";
import { interpreterLanguage, simpleProgramLiterals } from "./rules/program-operands";
import { type CheckResult, SAFE } from "./rules/types";
import { isGluedToPrevious, tokenize } from "./tokenizer";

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

	return result;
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
					if (samePath(script.path, writtenFile)) language = kind === "node" ? "js" : "python";
				}
			} else {
				return null;
			}
		}
		for (let tokenIndex = 0; tokenIndex < command.length; tokenIndex++) {
			if (tokenIndex !== scriptIndex && mentionsPath(command[tokenIndex]!, writtenFile)) return null;
		}
	}

	const extension = extname(writtenFile);
	if (!DATA_EXTENSIONS.has(extension)) {
		const matchingKind = extension === ".py" ? "python" : NODE_EXTENSIONS.has(extension) ? "node" : null;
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
	return left?.toLowerCase() === right.toLowerCase();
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
	unsafeInlineScript: boolean;
}

/** Read-only sed commands that take no argument (no `w`, `r`, `e`, `s`, `y`). */
const SED_READ_ONLY_COMMANDS = "pPdDnNhHgGxlz=";

/**
 * Parses one sed address at `script[i]`: a line number, `$`, `first~step`,
 * `/re/` or `\cREc` (with `I`/`M` flags), and for the second address of a
 * range also `+N` and `~N`. Returns the index after it, or -1.
 */
function parseSedAddress(script: string, i: number, second: boolean): number {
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
	let escaped = false;
	for (; j < script.length; j++) {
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
		if (character === delimiter) {
			j++;
			while (j < script.length && (script[j] === "I" || script[j] === "M")) j++;
			return j;
		}
	}
	return -1;
}

/**
 * Whether a sed script only selects and prints lines: a sequence (`;` or
 * newline separated) of `[addr[,addr2]][!]cmd` where every command is
 * read-only (`p`, `d`, `n`, `q`, `{`, `}`, bare `b`/`t`, ...). Such a script
 * cannot name a file, so a `/` inside it is a regex delimiter.
 */
function isNonFileSedScript(script: string): boolean {
	if (!script.includes("/") && !script.includes("\\")) return false;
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
		const first = parseSedAddress(script, i, false);
		if (first >= 0) {
			i = first;
			skipBlanks();
			if (script[i] === ",") {
				i++;
				skipBlanks();
				const second = parseSedAddress(script, i, true);
				if (second < 0) return false;
				i = second;
			}
		}
		skipBlanks();
		while (script[i] === "!") {
			i++;
			skipBlanks();
		}
		const command = script[i];
		if (command === undefined) return false;
		if (command === "{") {
			i++;
			continue;
		}
		if (SED_READ_ONLY_COMMANDS.includes(command)) {
			i++;
		} else if (command === "q" || command === "Q") {
			i++;
			while (i < script.length && /\d/.test(script[i]!)) i++;
		} else if (command === "b" || command === "t" || command === "T") {
			i++;
			skipBlanks();
			if (i < script.length && !/[;\n}]/.test(script[i]!)) return false;
		} else {
			return false;
		}
		sawCommand = true;
		skipBlanks();
		if (i < script.length && !/[;\n}]/.test(script[i]!)) return false;
	}
	return sawCommand;
}

export function classifySedOperands(
	tokens: readonly string[],
	sedIndex: number,
): SedOperandClassification {
	const nonFileScriptIndices = new Set<number>();
	const scriptFilePaths: string[] = [];
	let unsafeInlineScript = false;
	let cursor = sedIndex + 1;
	let optionsEnded = false;
	let expressionProvided = false;
	let scriptFileProvided = false;
	let expectsExpression = false;
	let expectsScriptFile = false;
	let positionalCount = 0;

	while (cursor < tokens.length) {
		const token = tokens[cursor];
		if (!token || SHELL_OPERATORS.has(token)) break;

		if (expectsExpression) {
			if (isNonFileSedScript(token)) nonFileScriptIndices.add(cursor);
			else if (token.startsWith("/")) unsafeInlineScript = true;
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

		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			cursor++;
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			if (token === "-e" || token === "--expression") {
				expectsExpression = true;
				cursor++;
				continue;
			}
			if (token.startsWith("--expression=")) {
				const script = token.slice("--expression=".length);
				if (script.startsWith("/") && !isNonFileSedScript(script)) {
					unsafeInlineScript = true;
				}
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
				const script = token.slice(2);
				if (script.startsWith("/") && !isNonFileSedScript(script)) {
					unsafeInlineScript = true;
				}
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

			const shortOptions = token.slice(1);
			if (shortOptions.includes("e")) {
				expectsExpression = true;
			} else if (shortOptions.includes("f")) {
				expectsScriptFile = true;
			}
			cursor++;
			continue;
		}

		if (!expressionProvided && !scriptFileProvided && positionalCount === 0) {
			if (isNonFileSedScript(token)) nonFileScriptIndices.add(cursor);
		}
		positionalCount++;
		cursor++;
	}

	return { nonFileScriptIndices, scriptFilePaths, unsafeInlineScript };
}
