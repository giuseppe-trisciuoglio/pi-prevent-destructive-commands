import { basename, extname, isAbsolute, normalize } from "node:path";
import { HEREDOC_EXECUTOR_COMMANDS, SHELL_COMMANDS, SHELL_OPERATORS, SQL_CLIENT_COMMANDS, WRAPPER_COMMANDS } from "./config";
import { extractHeredocs } from "./heredoc";
import { sqlHeredocBodies } from "./rules/data-store";
import { systemPathCommandName } from "./system-path-command";
import { argumentIndicesAroundRedirections, redirectionEndAt } from "./rules/args";
import { interpreterLanguage, interpreterProgramInput, simpleProgramLiterals } from "./rules/program-operands";
import { COMMAND_SEPARATORS } from "./token-segments";
import { type CheckResult, SAFE } from "./rules/types";
import { hasShellVariable, hasUncertainOperators, isAttachedValue, isEscapedOrQuotedOperator, isExpandableToken, isGluedToPrevious, isShellOperator, joinedWord, readStaticWord, type StaticWord, tokenize, tokenSource } from "./tokenizer";
import { SHELL_COMMAND_KEYWORDS, isControlOperator, isRunAsCommand } from "./cwd-tracking";
import { normalizeSystemCommandWords } from "./rules/workdir-guard";

export interface ProgramLiteralScan {
	literals: readonly string[];
	specifiers: readonly string[];
	scriptFile: string | null;
}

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

			if (token === "(" && isShellOperator(tokens, tokenIndex)) {
				cwdStack.push(currentCwd);
				startsCommand = true;
				continue;
			}
			if (token === ")" && isShellOperator(tokens, tokenIndex)) {
				currentCwd = cwdStack.pop() ?? cwd;
				startsCommand = true;
				continue;
			}
			if (isShellOperator(tokens, tokenIndex)) {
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
	analyzeBody: (body: string, data?: boolean) => CheckResult,
	analyzeSqlBody?: (body: string | null) => CheckResult,
	analyzeProgramLiterals: (scan: ProgramLiteralScan) => CheckResult = () => SAFE,
	analyzeSubstitution?: (substitution: string) => CheckResult,
	analyzeProgram: (program: string, language: "js" | "python") => CheckResult = () => SAFE,
): CheckResult {
	const analyzeSubstitutionsIn = (text: string, heredocBodiesRemoved: boolean): CheckResult => {
		if (analyzeSubstitution === undefined) return SAFE;
		for (const substitution of extractCommandSubstitutions(text, heredocBodiesRemoved)) {
			const result = analyzeSubstitution(substitution);
			if (result.dangerous) return result;
		}
		return SAFE;
	};
	const extraction = extractHeredocs(command);
	if (extraction === null) {
		const tokens = normalizeSystemCommandWords(tokenize(command));
		const result = analyzeTokens(tokens);
		if (result.dangerous) return result;
		const substitutionResult = analyzeSubstitutionsIn(command, false);
		if (substitutionResult.dangerous) return substitutionResult;
		if (analyzeSqlBody === undefined) return result;
		return tokens.includes("<<") && tokens.some((token) => SQL_CLIENT_COMMANDS.has(token))
			? analyzeSqlBody(null)
			: result;
	}

	const lineTokens = normalizeSystemCommandWords(tokenize(extraction.text));
	const result = analyzeTokens(lineTokens);
	if (result.dangerous) return result;
	const lineSubstitutionResult = analyzeSubstitutionsIn(extraction.text, true);
	if (lineSubstitutionResult.dangerous) return lineSubstitutionResult;

	const dataHeredoc = extraction.bodies.length === 1
		? plainDataHeredoc(lineTokens, extraction.bodies[0]!, extraction.expands[0]!)
		: null;
	const dataFileUse = extraction.bodies.length === 0 ? null : writtenDataUse(lineTokens);
	if (dataFileUse === "shell" || dataFileUse === "js" || dataFileUse === "python") {
		for (let index = 0; index < extraction.bodies.length; index++) {
			const body = extraction.bodies[index]!;
			const text = extraction.expands[index]! ? expandedHeredocText(body) : body;
			const shebang = /^\t*#!.*\b(node|python)/.exec(body)?.[1];
			const runner = shebang === undefined ? dataFileUse : shebang === "node" ? "js" : "python";
			const runResult = runner === "shell" ? analyzeBody(body) : analyzeProgram(text, runner);
			if (runResult.dangerous) return runResult;
		}
	}
	if (dataHeredoc !== null) {
		const body = extraction.bodies[0]!;
		if (dataHeredoc.scriptLanguage !== null) {
			const programResult = analyzeProgram(body, dataHeredoc.scriptLanguage);
			if (programResult.dangerous) return programResult;
		}
		const scan = dataHeredoc.language === null ? null : simpleProgramLiterals(body, dataHeredoc.language);
		const passesLiteralScan = dataHeredoc.language === null
			|| (scan !== null && !analyzeProgramLiterals({
				literals: scan.literals,
				specifiers: scan.specifiers,
				scriptFile: dataHeredoc.scriptFile,
			}).dangerous);
		const bodyResult = passesLiteralScan ? SAFE : analyzeBody(body, true);
		if (bodyResult.dangerous) return bodyResult;
	} else if (extraction.bodies.length > 0 && lineTokens.some((token) => HEREDOC_EXECUTOR_COMMANDS.has(systemPathCommandName(token) ?? token))) {
		const programLanguage = stdinProgramLanguage(lineTokens, extraction.bodies, extraction.openLine);
		const dataBody = programLanguage === null && dataFileUse === "data";
		for (let index = 0; index < extraction.bodies.length; index++) {
			const body = extraction.bodies[index]!;
			const expanded = extraction.expands[index]! && /[$`\\]/.test(body);
			const program = expanded ? expandedHeredocText(body) : body;
			const checked = programLanguage
				?? keywordStdinProgramLanguage(lineTokens)
				?? (expanded && extraction.bodies.length === 1 ? plainDataHeredoc(lineTokens, program, false)?.scriptLanguage : null)
				?? null;
			if (checked !== null) {
				const programResult = analyzeProgram(program, checked);
				if (programResult.dangerous) return programResult;
			}
			const scan = programLanguage === null || expanded ? null : simpleProgramLiterals(body, programLanguage);
			const passesLiteralScan = scan !== null && !analyzeProgramLiterals({
				literals: scan.literals,
				specifiers: scan.specifiers,
				scriptFile: null,
			}).dangerous;
			const bodyResult = passesLiteralScan ? SAFE : analyzeBody(body, dataBody);
			if (bodyResult.dangerous) return bodyResult;
		}
	}

	if (analyzeSqlBody !== undefined) {
		for (const body of sqlHeredocBodies(lineTokens, extraction.bodies)) {
			const bodyResult = analyzeSqlBody(body);
			if (bodyResult.dangerous) return bodyResult;
		}
	}

	for (let index = 0; index < extraction.bodies.length; index++) {
		if (!extraction.expands[index]) continue;
		for (const substitution of heredocSubstitutions(extraction.bodies[index]!)) {
			const substitutionResult = analyzeBody(substitution);
			if (!substitutionResult.dangerous) continue;
			if (substitutionResult.kind === "heredoc-substitution") return substitutionResult;
			return { ...substitutionResult, kind: "heredoc-substitution", reason: `${substitutionResult.reason} — ${HEREDOC_SUBSTITUTION_HINT}` };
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

export function extractCommandSubstitutions(source: string, heredocBodiesRemoved = false): string[] {
	parenthesizedScans.clear();
	const substitutions: string[] = [];
	const heredocs: { delimiter: string; stripTabs: boolean }[] = [];
	let braceDepth = 0;
	let index = 0;
	let startsWord = true;
	const substitutionAt = (at: number, inDoubleQuotes: boolean): number | null | undefined => {
		if (source.startsWith("$((", at)) {
			const arithmetic = scanArithmetic(source, at + 3);
			if (arithmetic !== null) {
				const inner = source.slice(at + 3, arithmetic.end - 2);
				substitutions.push(...extractCommandSubstitutions(inner));
				return arithmetic.end;
			}
		}
		if (source.startsWith("$(", at)) {
			const scanned = scanParenthesized(source, at + 2);
			if (scanned === null) return null;
			substitutions.push(scanned.text);
			return scanned.end;
		}
		if (source.startsWith("${", at)) {
			braceDepth++;
			return at + 2;
		}
		if (source[at] === "`") {
			const scanned = scanBackticks(source, at + 1);
			if (scanned === null) return null;
			substitutions.push(scanned.text);
			return scanned.end;
		}
		if (!inDoubleQuotes && (source.startsWith("<(", at) || source.startsWith(">(", at))) {
			const scanned = scanParenthesized(source, at + 2);
			if (scanned === null) return null;
			substitutions.push(scanned.text);
			return scanned.end;
		}
		return undefined;
	};
	while (index < source.length) {
		const character = source[index]!;
		if (character === "\\") {
			index += 2;
			startsWord = false;
			continue;
		}
		if (character === "#" && startsWord && braceDepth === 0) {
			const tokenBefore = source.slice(0, index).match(/(\S+)$/)?.[1] ?? "";
			const gluedToSubstitution = tokenBefore.endsWith(")") && !/[\s;|&]/.test(tokenBefore.slice(0, -1));
			if (!gluedToSubstitution) {
				while (index < source.length && source[index] !== "\n") index++;
				continue;
			}
		}
		if (character === "'") {
			index++;
			while (index < source.length && source[index] !== "'") index++;
			index++;
			startsWord = false;
			continue;
		}
		if (source.startsWith("$'", index)) {
			index += 2;
			while (index < source.length && source[index] !== "'") index += source[index] === "\\" ? 2 : 1;
			index++;
			startsWord = false;
			continue;
		}
		if (character === '"') {
			const outerBraceDepth = braceDepth;
			index++;
			while (index < source.length && source[index] !== '"') {
				if (source[index] === "\\") {
					index += 2;
					continue;
				}
				const nested = substitutionAt(index, true);
				if (nested === null) return substitutions;
				index = nested ?? index + 1;
			}
			braceDepth = outerBraceDepth;
			index++;
			startsWord = false;
			continue;
		}
		const nested = substitutionAt(index, false);
		if (nested === null) break;
		if (nested !== undefined) {
			index = nested;
			startsWord = false;
			continue;
		}
		if (character === "}") {
			braceDepth = Math.max(0, braceDepth - 1);
			index++;
			startsWord = false;
			continue;
		}
		if (character === "\n") {
			index++;
			let failed = false;
			for (const heredoc of heredocs.splice(0)) {
				const end = nestedHeredocEnd(source, index, heredoc);
				if (end === null) {
					failed = true;
					break;
				}
				index = end;
			}
			if (failed) break;
			startsWord = true;
			continue;
		}
		if (source.startsWith("<<", index) && !source.startsWith("<<<", index)) {
			const heredoc = /^<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([^\s;|&<>()'"`$\\]+))/.exec(source.slice(index, index + 200));
			if (heredoc !== null) {
				if (!heredocBodiesRemoved) heredocs.push({ delimiter: heredoc[2] ?? heredoc[3] ?? heredoc[4]!, stripTabs: heredoc[1] === "-" });
				index += heredoc[0].length;
				startsWord = false;
				continue;
			}
		}
		index++;
		startsWord = /[\s;|&<>()]/.test(character);
	}
	return substitutions;
}

export function scriptWordReadings(tokens: readonly string[], index: number): string[] {
	const token = tokens[index];
	if (token === undefined) return [];
	if (isGluedToPrevious(tokens, index)) return [token];
	const { word, end } = joinedWord(tokens, index);
	return end > index + 1 && word !== token ? [token, word] : [token];
}

function operandAfterRedirects(tokens: readonly string[], index: number): { word: string; end: number } | undefined {
	let cursor = index;
	for (;;) {
		const after = redirectionEndAt(tokens, cursor);
		if (after === cursor) break;
		cursor = after;
	}
	if (cursor >= tokens.length || SHELL_OPERATORS.has(tokens[cursor]!)) return undefined;
	return joinedWord(tokens, cursor);
}

export function stringExecutorScripts(tokens: readonly string[], index: number): string[] {
	if (!isRunAsCommand(tokens, index)) return [];
	const token = tokens[index]!;
	const scripts: string[] = [];
	if (token === "eval") {
		const operands: string[] = [];
		for (let j = index + 1; j < tokens.length;) {
			const afterRedirect = redirectionEndAt(tokens, j);
			if (afterRedirect !== j) {
				j = afterRedirect;
				continue;
			}
			if (SHELL_OPERATORS.has(tokens[j]!)) break;
			const { word, end } = joinedWord(tokens, j);
			operands.push(word);
			j = end;
		}
		if (operands.length > 0) scripts.push(operands.join(" "));
		return scripts;
	}
	if (token === "trap") {
		for (let j = index + 1; j < tokens.length;) {
			const afterRedirect = redirectionEndAt(tokens, j);
			if (afterRedirect !== j) {
				j = afterRedirect;
				continue;
			}
			if (SHELL_OPERATORS.has(tokens[j]!)) break;
			const operand = tokens[j]!;
			if (operand === "--") {
				j++;
				continue;
			}
			if (operand.startsWith("-")) break;
			scripts.push(joinedWord(tokens, j).word);
			break;
		}
		return scripts;
	}
	if (token === "su" || token === "npx") {
		for (let j = index + 1; j < tokens.length; j++) {
			const afterRedirect = redirectionEndAt(tokens, j);
			if (afterRedirect !== j) {
				j = afterRedirect - 1;
				continue;
			}
			if (SHELL_OPERATORS.has(tokens[j]!)) break;
			const argument = tokens[j]!;
			let script: string | undefined;
			if (/^-[A-Za-z]*c[A-Za-z]*$/.test(argument)) {
				const attached = joinedWord(tokens, j);
				if (attached.end > j + 1) {
					script = attached.word.slice(argument.length);
					j = attached.end - 1;
				} else {
					const operand = operandAfterRedirects(tokens, j + 1);
					if (operand !== undefined) {
						script = operand.word;
						j = operand.end - 1;
					}
				}
			} else if (argument === "--command" || argument === "--session-command") {
				const operand = operandAfterRedirects(tokens, j + 1);
				if (operand !== undefined) {
					script = operand.word;
					j = operand.end - 1;
				}
			} else if (argument.startsWith("--command=") || argument.startsWith("--session-command=")) {
				const prefix = argument.startsWith("--command=") ? "--command=" : "--session-command=";
				const attached = joinedWord(tokens, j);
				script = attached.word.slice(prefix.length);
				j = attached.end - 1;
			}
			if (script !== undefined && script.length > 0) scripts.push(script);
		}
		return scripts;
	}
	if (token === "parallel") {
		for (let j = index + 1; j < tokens.length; j++) {
			const afterRedirect = redirectionEndAt(tokens, j);
			if (afterRedirect !== j) {
				j = afterRedirect - 1;
				continue;
			}
			if (SHELL_OPERATORS.has(tokens[j]!)) break;
			const argument = tokens[j]!;
			if (argument === ":::") break;
			for (const script of scriptWordReadings(tokens, j)) {
				if (/\s/.test(script) || script.includes("\\")) scripts.push(script);
			}
			if (/\s/.test(argument)) break;
		}
	}
	return scripts;
}

const TRAP_KEPT_VARIABLES: ReadonlySet<string> = new Set(["HOME", "PWD", "OLDPWD"]);

function trapVariableReferences(operand: string, expandedBeforeTrap: boolean): { name: string; start: number; end: number; quoted: boolean }[] {
	const references: { name: string; start: number; end: number; quoted: boolean }[] = [];
	let index = 0;
	let inDoubleQuotes = false;
	while (index < operand.length) {
		const character = operand[index]!;
		if (character === "'" && !inDoubleQuotes && !expandedBeforeTrap) {
			index++;
			while (index < operand.length && operand[index] !== "'") index++;
			index++;
			continue;
		}
		if (character === '"') {
			inDoubleQuotes = !inDoubleQuotes;
			index++;
			continue;
		}
		if (character === "\\") {
			index += 2;
			continue;
		}
		const reference = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?::?-|:?\?[^}$`"'\\]*)?\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(operand.slice(index));
		if (reference !== null) {
			references.push({ name: reference[1] ?? reference[2]!, start: index, end: index + reference[0].length, quoted: inDoubleQuotes });
			index += reference[0].length;
			continue;
		}
		index++;
	}
	return references;
}

export function replaceTrapVariables(operand: string, expandedBeforeTrap = false): string {
	let result = "";
	let cursor = 0;
	for (const reference of trapVariableReferences(operand, expandedBeforeTrap)) {
		if (TRAP_KEPT_VARIABLES.has(reference.name)) continue;
		result += operand.slice(cursor, reference.start);
		result += reference.quoted ? '"x"' : "x";
		cursor = reference.end;
	}
	return result + operand.slice(cursor);
}

export function analyzeTrapOperand(
	operand: string,
	analyze: (command: string) => CheckResult,
): CheckResult {
	const expandedBeforeTrap = hasShellVariable(operand);
	const first = analyze(operand);
	if (!first.dangerous || first.kind !== "unresolved-variable") return first;
	const second = analyze(replaceTrapVariables(operand, expandedBeforeTrap));
	if (!second.dangerous) return SAFE;
	if (second.kind === "unresolved-variable") return first;
	return second;
}

export function hereStringScript(tokens: readonly string[], index: number): string | undefined {
	if (!SHELL_COMMANDS.has(tokens[index]!)) return undefined;
	if (shellCommandScript(tokens, index) !== undefined) return undefined;
	for (let j = index + 1; j < tokens.length; j++) {
		const token = tokens[j]!;
		if (token === "<<" && tokens[j + 1] === "<") {
			const operandIndex = j + 2;
			if (operandIndex >= tokens.length || SHELL_OPERATORS.has(tokens[operandIndex]!)) return undefined;
			return joinedWord(tokens, operandIndex).word;
		}
		const afterRedirect = redirectionEndAt(tokens, j);
		if (afterRedirect !== j) {
			j = afterRedirect - 1;
			continue;
		}
		if (!token.startsWith("-")) break;
	}
	return undefined;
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

export function nestedHeredocEnd(source: string, start: number, heredoc: { delimiter: string; stripTabs: boolean }): number | null {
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
	scriptLanguage: "js" | "python" | null;
	scriptFile: string | null;
}

const SIMPLE_SEPARATORS: ReadonlySet<string> = new Set([";", "&&", "||"]);
const ECHO_LIKE_COMMANDS: ReadonlySet<string> = new Set(["echo", "printf", "grep", "rg"]);
const TEXT_READER_COMMANDS: ReadonlySet<string> = new Set(["cat", "head", "tail", "grep", "egrep", "fgrep", "rg", "wc", "ls", "diff", "stat", "file", "echo", "printf", "cut"]);
const IMPLICITLY_RUN_FILES: ReadonlySet<string> = new Set(["makefile", "gnumakefile", "justfile", "package.json"]);
const WORD_SPLITTERS = /[\s;&|<>()'"`=:,@]+/;
const DATA_EXTENSIONS: ReadonlySet<string> = new Set([".md", ".txt", ".json", ".yml", ".yaml", ".toml", ".csv", ".html", ".css"]);

const NODE_EXTENSIONS: ReadonlySet<string> = new Set([".js", ".mjs", ".cjs", ".ts"]);
const REJECTED_SIMPLE_TOKENS: ReadonlySet<string> = new Set([
	"|", "&", "(", ")", "{", "}", "2>", "2>>", "!",
	"if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "in", "select", "function", "coproc",
	"eval", "source", ".", "exec", "alias", "cd", "mv", "cp", "ln", "chmod",
]);

interface DataToken {
	token: string;
	index: number;
}

function expandedHeredocText(body: string): string {
	parenthesizedScans.clear();
	let text = "";
	let index = 0;
	while (index < body.length) {
		const character = body[index]!;
		const next = body[index + 1] ?? "";
		if (character === "\\" && /^[$`\\\n]$/.test(next)) {
			if (next !== "\n") text += next;
			index += 2;
			continue;
		}
		const end = character === "`" ? backtickEnd(body, index + 1) : character === "$" ? heredocExpansionEnd(body, index + 1) : null;
		if (end === null) {
			text += character;
			index++;
			continue;
		}
		text += "_";
		index = end;
	}
	return text;
}

function heredocExpansionEnd(body: string, start: number): number | null {
	if (body.startsWith("((", start)) return scanArithmetic(body, start + 2)?.end ?? null;
	if (body[start] === "(") return scanParenthesized(body, start + 1)?.end ?? null;
	if (body[start] === "{") return scanUntil(body, start + 1, "}", false)?.end ?? null;
	const name = /[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?$!-]/y;
	name.lastIndex = start;
	return name.exec(body) === null ? null : name.lastIndex;
}

type Runner = "shell" | "js" | "python";

function writtenDataUse(tokens: readonly string[]): "data" | Runner | null {
	const { commands, separators } = splitAtControlOperators(tokens);
	let found = false;
	for (let index = 0; index < commands.length; index++) {
		if (!commands[index]!.some((entry) => entry.token === "<<")) continue;
		const written = dataOutputs(tokens, commands[index]!);
		if (written === null) return null;
		let last = index;
		if (separators[index] === "|" && !(written.command === "cat" && written.paths.length > 0)) {
			const receiver = dataOutputs(tokens, commands[index + 1] ?? []);
			if (receiver?.command !== "tee") return null;
			written.paths.push(...receiver.paths);
			written.redirected = receiver.redirected;
			last = index + 1;
		}
		if (written.paths.every((path) => path === "/dev/null")) return null;
		for (const path of written.paths) {
			if (path === "/dev/null") continue;
			const piped = !written.redirected && separators[last] === "|";
			const runner = runsLater(commands.slice(last + 1), separators.slice(last + 1), tokens, path, 0, piped, !written.redirected);
			if (runner !== null) return runner;
		}
		found = true;
	}
	return found ? "data" : null;
}

function splitAtControlOperators(tokens: readonly string[]): { commands: DataToken[][]; separators: string[] } {
	const commands: DataToken[][] = [[]];
	const separators: string[] = [];
	for (let index = 0; index < tokens.length; index++) {
		if (isControlOperator(tokens, index) && !(tokens[index] === "|" && tokens[index - 1] === ">")) {
			separators.push(tokens[index]!);
			commands.push([]);
		} else {
			commands.at(-1)!.push({ token: tokens[index]!, index });
		}
	}
	return { commands, separators };
}

function dataOutputs(tokens: readonly string[], command: readonly DataToken[]): { command: "cat" | "tee"; paths: string[]; redirected: boolean } | null {
	let start = 0;
	while (start < command.length && SHELL_COMMAND_KEYWORDS.has(command[start]!.token)) start++;
	const name = command[start] === undefined ? "" : systemPathCommandName(command[start]!.token) ?? command[start]!.token;
	if (name !== "cat" && name !== "tee") return null;
	const paths: string[] = [];
	let redirected = false;
	const isData = (path: string | null): path is string => path !== null && !SCRIPT_EXTENSIONS.has(extname(path).toLowerCase());
	for (let index = start + 1; index < command.length; index++) {
		const token = command[index]!.token;
		if (token === "<<") {
			if (command[index + 1]?.token === "-") index++;
			index++;
		} else if (token === ">" || token === ">>") {
			const path = staticPath(command[index + 1]?.token);
			if (!isData(path)) return null;
			paths.push(path);
			redirected = true;
			index++;
		} else if (token === "2>" || token === "2>>") {
			index++;
		} else if (name === "tee" && !token.startsWith("-")) {
			const path = staticPath(token);
			if (!isData(path)) return null;
			paths.push(path);
		} else if (!token.startsWith("-")) {
			return null;
		}
	}
	return { command: name, paths, redirected };
}

const SCRIPT_EXTENSIONS: ReadonlySet<string> = new Set([
	".sh", ".bash", ".zsh", ".ksh", ".fish", ".command", ".ps1", ".bat", ".cmd", ".js", ".mjs", ".cjs", ".jsx",
	".ts", ".mts", ".cts", ".tsx", ".py", ".pyw", ".rb", ".pl", ".php", ".lua", ".awk", ".sed", ".mk",
]);
const SCRIPT_RUNNERS: ReadonlySet<string> = new Set(["nodejs", "python2", "deno", "bun", "tsx", "ts-node", "php"]);
const IMPLICIT_RUNNERS: ReadonlySet<string> = new Set(["make", "gmake", "just", "npm", "pnpm", "yarn", "bun"]);
const RUNS_FROM_PROGRAM = /(?<![\w.])(?:exec|eval)\s*\(|\b(?:execSync|execFile|execFileSync|spawn|spawnSync|child_process|subprocess|runpy|run_path|os\.(?:system|popen|exec\w*|spawn\w*))\b/;
const MAX_SCRIPT_NESTING = 3;
const MAX_DERIVED_FILES = 8;

function namesFile(word: string, path: string): boolean {
	const name = basename(path).toLowerCase();
	const lower = word.toLowerCase();
	if (/[*?[{]/.test(lower) && !/\s/.test(lower)) return lower.endsWith(extname(name)) || lower.endsWith("*");
	return [lower, lower.slice(lower.indexOf("=") + 1), ...lower.split(WORD_SPLITTERS)].some((value) => basename(value) === name);
}

function executorInput(word: string, args: readonly string[]): { kind: "inline" | "script" | "stdin" | "none"; value: string; preloads: string[] } {
	const shell = SHELL_COMMANDS.has(word);
	const inlineLetters = shell ? "c" : word.startsWith("python") ? "c" : word === "node" || word === "nodejs" ? "ep" : "e";
	const preloads: string[] = [];
	const found = (kind: "inline" | "script" | "stdin" | "none", value = "") => ({ kind, value, preloads });
	for (let i = 0; i < args.length; i++) {
		const argument = args[i]!;
		if (argument === "<" || argument === ">" || argument === ">>" || argument === "2>" || argument === "2>>") {
			i++;
		} else if (argument === "-" || (shell && argument === "-s")) {
			return found("stdin");
		} else if (argument === "--check" || (shell && argument === "-n")) {
			return found("none");
		} else if (/^(?:-r|--require|--import|--rcfile|--init-file)$/.test(argument)) {
			preloads.push(args[++i] ?? "");
		} else if (/^--(?:require|import)=/.test(argument)) {
			preloads.push(argument);
		} else if (/^--(?:eval|print)/.test(argument)) {
			return found("inline", argument.includes("=") ? argument : args[i + 1]);
		} else if (word.startsWith("python") && argument === "-m") {
			return found("none");
		} else if (shell && /^-[oO]$/.test(argument)) {
			i++;
		} else if (/^-[A-Za-z]+$/.test(argument) && [...inlineLetters].some((letter) => argument.includes(letter))) {
			return found("inline", args[i + 1]);
		} else if (!argument.startsWith("-") && !((word === "deno" || word === "bun") && argument === "run")) {
			return found("script", argument);
		}
	}
	return found("stdin");
}

function runnerNamed(name: string): Runner | null {
	if (SHELL_COMMANDS.has(name)) return "shell";
	if (name === "nodejs" || name === "deno" || name === "bun" || name === "tsx" || name === "ts-node") return "js";
	if (name === "python2") return "python";
	const language = interpreterLanguage(name);
	return language === "js" || language === "python" ? language : null;
}

function runsLater(commands: readonly DataToken[][], separators: readonly string[], tokens: readonly string[], path: string, depth: number, startsPiped = false, groupOutput = false): Runner | null {
	if (depth > MAX_SCRIPT_NESTING) return "shell";
	const paths = [path];
	const names = (word: string) => paths.some((each) => namesFile(word, each));
	let piped = startsPiped;
	let loopReads = false;
	let runsValues = false;
	for (let index = 0; index < commands.length; index++) {
		const command = commands[index]!;
		let start = 0;
		while (start < command.length && (SHELL_COMMAND_KEYWORDS.has(command[start]!.token) || command[start]!.token === "done" || command[start]!.token === "exec")) start++;
		const words = command.map((entry) => entry.token);
		const mentioned = words.some((word) => names(word));
		const redirected = words.some((word, at) => word === "<" && names(words[at + 1] ?? ""));
		const fed = piped;
		const closesGroup = groupOutput && (words[0] === "}" || separators[index - 1] === ")");
		piped = separators[index] === "|" && (fed || mentioned || closesGroup);
		const resolved = resolveCommandWord(command.slice(start), tokens);
		const word = resolved?.word ?? "";
		const name = basename(word);
		const args = resolved?.args ?? [];
		if (redirected && words[0] === "done") loopReads = true;
		if (fed && (words.includes("read") || words[0] === "while")) loopReads = true;
		if (word.startsWith("$") || name === "eval" || SHELL_COMMANDS.has(name)) runsValues = true;
		if (word !== "" && names(word)) return "shell";
		if (IMPLICIT_RUNNERS.has(name) && paths.some((each) => IMPLICITLY_RUN_FILES.has(basename(each).toLowerCase()))) return "shell";
		const launcher = words.findIndex((token) => token === "xargs" || token === "parallel" || token === "-exec" || token === "-execdir");
		if (launcher >= 0 && (mentioned || fed)) {
			for (const token of words.slice(launcher + 1)) {
				const launched = names(token) ? "shell" : runnerNamed(basename(token));
				if (launched !== null) return launched;
			}
		}
		if ((name === "source" || name === ".") && args.some((argument) => names(argument))) return "shell";
		if (name === "eval" && args.some((argument) => paths.some((each) => runsFromText(argument, each, depth) !== null) || (/\$\(|`/.test(argument) && names(argument)))) return "shell";
		const runner = runnerNamed(name);
		if (runner !== null) {
			const input = executorInput(name, args);
			if (input.preloads.some((preload) => names(preload))) return runner;
			if (input.kind === "script" && names(input.value)) return runner;
			if (input.kind === "stdin" && (fed || redirected)) return runner;
			if (input.kind === "inline" && input.value !== undefined && paths.some((each) => runsInline(name, input.value, each, depth))) return runner;
			if (separators[index] === "(" && (input.kind !== "script" || input.value === "$")) {
				for (let inner = index + 1; inner < commands.length; inner++) {
					if (commands[inner]!.some((entry) => names(entry.token))) return runner;
					if (separators[inner] === ")") break;
				}
			}
		}
		if ((name === "source" || name === ".") && (fed || redirected || separators[index] === "(")) {
			if (commands.slice(index).some((later) => later.some((entry) => names(entry.token)))) return "shell";
		}
		if ((name === "awk" || name === "sed") && args.some((argument, at) => argument === "-f" && names(args[at + 1] ?? ""))) return "shell";
		const copies = name === "cp" || name === "mv" || name === "ln" || name === "install";
		const redirect = words.findIndex((token) => token === ">" || token === ">>");
		const derived = copies && args.slice(0, -1).some((argument) => names(argument))
			? args.at(-1)
			: mentioned && redirect >= 0 ? words[redirect + 1] : undefined;
		if (derived !== undefined && derived !== "/dev/null" && paths.length < MAX_DERIVED_FILES && !names(derived)) paths.push(derived);
	}
	return loopReads && runsValues ? "shell" : null;
}

function runsInline(word: string, program: string, path: string, depth: number): boolean {
	if (!namesFile(program, path)) return false;
	if (SHELL_COMMANDS.has(word)) return /\$\(|`/.test(program) || runsFromText(program, path, depth) !== null;
	const name = basename(path).toLowerCase();
	const lower = program.toLowerCase();
	return RUNS_FROM_PROGRAM.test(program)
		|| /\b(?:require|import)\s*\(\s*['"`]([^'"`]*)['"`]/.exec(lower)?.[1]?.endsWith(name) === true;
}

function runsFromText(text: string, path: string, depth: number): Runner | null {
	const tokens = tokenize(text);
	const { commands, separators } = splitAtControlOperators(tokens);
	return runsLater(commands, separators, tokens, path, depth + 1);
}

function plainDataHeredoc(tokens: readonly string[], body: string, expands: boolean): PlainDataHeredoc | null {
	if (expands && /[$`\\]/.test(body)) return null;
	if (tokens.filter((token) => token === "<<").length !== 1) return null;
	return strictDataHeredoc(tokens) ?? redirectedDataHeredoc(tokens);
}

function strictDataHeredoc(tokens: readonly string[]): PlainDataHeredoc | null {
	if (tokens.some((token, index) => REJECTED_SIMPLE_TOKENS.has(token) || /[$`\\]/.test(token) || isGluedToPrevious(tokens, index))) return null;
	const commands = simpleCommandList(tokens);
	if (commands === null) return null;
	const receiverIndex = commands.findIndex((command) => command.includes("<<"));
	if (receiverIndex < 0) return null;
	const writtenFile = dataReceiverFile(commands[receiverIndex]!);
	if (writtenFile === null) return null;
	return dataHeredocUse(commands, receiverIndex, writtenFile);
}

function redirectedDataHeredoc(tokens: readonly string[]): PlainDataHeredoc | null {
	const rawCommands = indexedSimpleCommandList(tokens);
	if (rawCommands === null) return null;
	const receiverIndex = rawCommands.findIndex((command) => command.some((entry) => entry.token === "<<"));
	if (receiverIndex < 0) return null;
	const cores: DataToken[][] = [];
	const captured: { path: string; commandIndex: number }[] = [];
	for (let index = 0; index < rawCommands.length; index++) {
		const unmuted = stripStderrRedirects(rawCommands[index]!, tokens);
		if (unmuted === null) return null;
		const ordered = index === receiverIndex ? moveLeadingRedirects(unmuted, tokens) : unmuted;
		const takesOutput = index === receiverIndex
			? ordered[0]?.token === "tee"
			: unmuted.some((entry) => HEREDOC_EXECUTOR_COMMANDS.has(systemPathCommandName(entry.token) ?? entry.token));
		if (!takesOutput) {
			cores.push(ordered);
			continue;
		}
		const split = splitOutputRedirects(ordered, tokens);
		if (split === null) return null;
		cores.push(split.core);
		for (const path of split.outputs) {
			if (path !== "/dev/null") captured.push({ path, commandIndex: index });
		}
	}
	const rejected = cores.some((core) => core.some((entry) => REJECTED_SIMPLE_TOKENS.has(entry.token)
		|| /[$`\\]/.test(entry.token)
		|| (isGluedToPrevious(tokens, entry.index) && !isHeredocDashDelimiter(tokens, entry.index))));
	if (rejected) return null;
	const commands = cores.map((core) => core.map((entry) => entry.token));
	const writtenFile = dataReceiverFile(commands[receiverIndex]!);
	if (writtenFile === null) return null;
	if (captured.some((output) => samePath(output.path, writtenFile) || IMPLICITLY_RUN_FILES.has(basename(output.path).toLowerCase()))) return null;
	if (captured.some((output) => usedLater(cores.slice(output.commandIndex + 1), tokens, output.path))) return null;
	return dataHeredocUse(commands, receiverIndex, writtenFile);
}

function dataHeredocUse(commands: readonly string[][], receiverIndex: number, writtenFile: string): PlainDataHeredoc | null {
	const extension = extname(writtenFile);
	const matchingKind = extension === ".py" ? "python" : NODE_EXTENSIONS.has(extension) ? "node" : null;
	const executorKinds: string[] = [];
	let language: "js" | "python" | null = null;
	let scriptLanguage: "js" | "python" | null = null;
	let scriptFile: string | null = null;
	for (let index = 0; index < commands.length; index++) {
		if (index === receiverIndex) continue;
		const command = commands[index]!;
		const executorIndices = command.flatMap((token, tokenIndex) => HEREDOC_EXECUTOR_COMMANDS.has(systemPathCommandName(token) ?? token) ? [tokenIndex] : []);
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
					const programLanguage = kind === "node" ? "js" : "python";
					if (kind === matchingKind || samePath(script.path, writtenFile)) language = programLanguage;
					if (sameFile(script.path, writtenFile)) {
						scriptLanguage = programLanguage;
						scriptFile = writtenFile;
					}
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
	return { language, scriptLanguage, scriptFile };
}

function simpleCommandList(tokens: readonly string[]): string[][] | null {
	return indexedSimpleCommandList(tokens)?.map((command) => command.map((entry) => entry.token)) ?? null;
}

function indexedSimpleCommandList(tokens: readonly string[]): DataToken[][] | null {
	const commands: DataToken[][] = [[]];
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index]!;
		if (SIMPLE_SEPARATORS.has(token)) {
			if (commands.at(-1)!.length === 0) return null;
			commands.push([]);
		} else {
			commands.at(-1)!.push({ token, index });
		}
	}
	if (commands.at(-1)!.length === 0) commands.pop();
	return commands.length > 0 && commands.every((command) => command.length > 0) ? commands : null;
}

function isHeredocDashDelimiter(tokens: readonly string[], index: number): boolean {
	return tokens[index - 1] === "-" && tokens[index - 2] === "<<";
}

function isRedirectOperator(tokens: readonly string[], entry: DataToken | undefined, operators: readonly string[]): boolean {
	return entry !== undefined && operators.includes(entry.token) && !isEscapedOrQuotedOperator(tokens, entry.index);
}

function startsShellWord(tokens: readonly string[], index: number): boolean {
	const source = tokenSource(tokens);
	const start = source?.starts[index];
	return source !== undefined && start !== undefined && (start === 0 || /[\s;&|]/.test(source.text[start - 1]!));
}

function stripStderrRedirects(entries: readonly DataToken[], tokens: readonly string[]): DataToken[] | null {
	const kept: DataToken[] = [];
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (!isRedirectOperator(tokens, entry, ["2>", "2>>"])) {
			kept.push(entry);
			continue;
		}
		if (!startsShellWord(tokens, entry.index)) return null;
		const target = entries[index + 1];
		if (target?.token === "/dev/null") {
			index += 1;
		} else if (entry.token === "2>" && isRedirectOperator(tokens, target, [">"]) && entries[index + 2]?.token === "/dev/null") {
			index += 2;
		} else if (entry.token === "2>" && isRedirectOperator(tokens, target, ["&"]) && entries[index + 2]?.token === "1") {
			index += 2;
		} else {
			return null;
		}
	}
	return kept;
}

function splitOutputRedirects(entries: readonly DataToken[], tokens: readonly string[]): { core: DataToken[]; outputs: string[] } | null {
	const core: DataToken[] = [];
	const outputs: string[] = [];
	for (let index = 0; index < entries.length; index++) {
		const entry = entries[index]!;
		if (!isRedirectOperator(tokens, entry, [">", ">>"])) {
			core.push(entry);
			continue;
		}
		const path = staticPath(entries[index + 1]?.token);
		if (path === null) return null;
		outputs.push(path);
		index += 1;
	}
	return { core, outputs };
}

function moveLeadingRedirects(entries: readonly DataToken[], tokens: readonly string[]): DataToken[] {
	let start = 0;
	while (isRedirectOperator(tokens, entries[start], [">", ">>"])) start += 2;
	return [...entries.slice(start), ...entries.slice(0, start)];
}

function usedLater(commands: readonly DataToken[][], tokens: readonly string[], output: string): boolean {
	const name = basename(output).toLowerCase();
	const extension = extname(name);
	const names = new Set(NODE_EXTENSIONS.has(extension) ? [name, name.slice(0, -extension.length)] : [name]);
	const mayName = (word: string) => {
		if (/[*?[{]/.test(word)) return true;
		const lower = word.toLowerCase();
		if (WORD_SPLITTERS.test(name) && lower.includes(name)) return true;
		const values = [lower, lower.slice(lower.indexOf("=") + 1), ...(/^-[a-z]/.test(lower) ? [lower.slice(2)] : [])];
		return [...values, ...lower.split(WORD_SPLITTERS)].some((value) => names.has(basename(value)));
	};
	return commands.some((command) => {
		const mentioned = command.some((entry, index) => !isRedirectOperator(tokens, command[index - 1], [">", ">>"]) && mayName(entry.token));
		if (!mentioned) return false;
		return !TEXT_READER_COMMANDS.has(command[0]!.token)
			|| command.some((entry) => entry.token.startsWith("--pre"))
			|| command.some((entry, index) => isRedirectOperator(tokens, entry, [">", ">>"]) && command[index + 1]?.token !== "/dev/null");
	});
}

function staticPath(token: string | undefined): string | null {
	if (token === undefined || token === "" || token === "-" || SHELL_OPERATORS.has(token)) return null;
	if (/[$`\\*?\[\]{}~]/.test(token)) return null;
	return normalize(token);
}

function samePath(left: string | null, right: string): boolean {
	return left !== null && basename(left).toLowerCase() === basename(right).toLowerCase();
}

function sameFile(script: string, written: string): boolean {
	const left = script.toLowerCase();
	const right = written.toLowerCase();
	return left === right
		|| (isAbsolute(left) && !isAbsolute(right) && left.endsWith(`/${right}`))
		|| (isAbsolute(right) && !isAbsolute(left) && right.endsWith(`/${left}`));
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

interface CommandEntry {
	token: string;
	index: number;
}

interface ParsedSimpleCommand {
	entries: CommandEntry[];
	argv: CommandEntry[];
	word: string | null;
	args: string[];
	argEntries: CommandEntry[];
	hasHeredoc: boolean;
	writesOutput: boolean;
	inSubstitution: boolean;
	outputPiped: boolean;
	pipelineId: number;
}

const ASSIGNMENT_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*[+]?=/;
const SUDO_SHORT_VALUE = "ughpCDRTUrt";
const SUDO_LONG_VALUE: ReadonlySet<string> = new Set([
	"--user", "--group", "--host", "--prompt", "--close-from", "--chdir", "--chroot",
	"--command-timeout", "--other-user", "--role", "--type",
]);
const ENV_LONG_VALUE: ReadonlySet<string> = new Set(["--unset", "--chdir"]);
const TIMEOUT_LONG_VALUE: ReadonlySet<string> = new Set(["--kill-after", "--signal"]);
const NICE_LONG_VALUE: ReadonlySet<string> = new Set(["--adjustment"]);
const IONICE_LONG_VALUE: ReadonlySet<string> = new Set(["--class", "--classdata"]);
const EMPTY_LONG_VALUE: ReadonlySet<string> = new Set();
const HARMLESS_ARGUMENT_COMMANDS: ReadonlySet<string> = new Set(["echo", "printf", "grep", "egrep", "fgrep", "rg", "ag"]);

function isQuotedFieldSeparator(tokens: readonly string[], index: number): boolean {
	return (tokens[index] === "|" || tokens[index] === ";") && tokens[index - 1] === "-F" && isEscapedOrQuotedOperator(tokens, index);
}

function isSimpleCommandSeparator(tokens: readonly string[], index: number, dataFilters = true): boolean {
	const token = tokens[index]!;
	if (!COMMAND_SEPARATORS.has(token) || (dataFilters && isQuotedFieldSeparator(tokens, index))) return false;
	if (token === "&") {
		const previous = tokens[index - 1] ?? "";
		if (previous === ">" || previous === ">>" || previous === "2>" || previous === "2>>" || previous === "<" || previous === "|") return false;
		if (tokens[index + 1] === ">" || tokens[index + 1] === ">>") return false;
	}
	return true;
}

function substitutionTokenIndices(tokens: readonly string[]): Set<number> {
	const indices = new Set<number>();
	const stack: boolean[] = [];
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (token === ")") {
			stack.pop();
			if (stack.includes(true)) indices.add(i);
			continue;
		}
		if (stack.includes(true)) indices.add(i);
		if (token === "(") {
			const previous = tokens[i - 1] ?? "";
			stack.push(previous.endsWith("$") || previous === "<" || previous === ">");
		}
	}
	return indices;
}

function skipWrapperOptions(
	entries: readonly CommandEntry[],
	start: number,
	shortValueLetters: string,
	longValueOptions: ReadonlySet<string>,
): number | null {
	let i = start;
	while (i < entries.length) {
		const token = entries[i]!.token;
		if (token === "--") return i + 1;
		if (!token.startsWith("-") || token === "-") return i;
		if (token.startsWith("--")) {
			const eq = token.indexOf("=");
			const option = eq > 0 ? token.slice(0, eq) : token;
			if (eq < 0 && longValueOptions.has(option)) {
				if (i + 1 >= entries.length) return null;
				i += 2;
				continue;
			}
			i++;
			continue;
		}
		const letters = token.slice(1);
		let consumesNext = false;
		for (let k = 0; k < letters.length; k++) {
			const letter = letters[k]!;
			if (shortValueLetters.includes(letter)) {
				consumesNext = letters.slice(k + 1) === "";
				break;
			}
		}
		if (consumesNext && i + 1 >= entries.length) return null;
		i += consumesNext ? 2 : 1;
	}
	return i;
}

function skipEnvPrefix(entries: readonly CommandEntry[], tokens: readonly string[], start: number): number | null {
	let i = start;
	while (i < entries.length) {
		const token = entries[i]!.token;
		if (token.startsWith("-") && token !== "-") {
			const next = skipWrapperOptions(entries, i, "uC", ENV_LONG_VALUE);
			if (next === null) return null;
			i = next;
			continue;
		}
		if (ASSIGNMENT_TOKEN.test(token)) {
			i++;
			while (i < entries.length && isGluedToPrevious(tokens, entries[i]!.index)) i++;
			continue;
		}
		break;
	}
	return i;
}

function skipTimeoutPrefix(entries: readonly CommandEntry[], start: number): number | null {
	const afterOptions = skipWrapperOptions(entries, start, "ks", TIMEOUT_LONG_VALUE);
	if (afterOptions === null || afterOptions >= entries.length) return null;
	return afterOptions + 1;
}

function skipNicePrefix(entries: readonly CommandEntry[], start: number): number | null {
	let i = skipWrapperOptions(entries, start, "n", NICE_LONG_VALUE);
	if (i === null) return null;
	if (i < entries.length && /^[-+]?[0-9]+$/.test(entries[i]!.token)) i++;
	return i;
}

function resolveCommandWord(
	argv: readonly CommandEntry[],
	tokens: readonly string[],
): { word: string; args: string[]; argEntries: CommandEntry[] } | null {
	let i = 0;
	while (i < argv.length) {
		const token = argv[i]!.token;
		if (ASSIGNMENT_TOKEN.test(token)) {
			i++;
			while (i < argv.length && isGluedToPrevious(tokens, argv[i]!.index)) i++;
			continue;
		}
		if (token === "sudo") {
			const next = skipWrapperOptions(argv, i + 1, SUDO_SHORT_VALUE, SUDO_LONG_VALUE);
			if (next === null) return null;
			i = next;
			continue;
		}
		if (token === "env") {
			const next = skipEnvPrefix(argv, tokens, i + 1);
			if (next === null) return null;
			i = next;
			continue;
		}
		if (token === "timeout") {
			const next = skipTimeoutPrefix(argv, i + 1);
			if (next === null) return null;
			i = next;
			continue;
		}
		if (token === "nice") {
			const next = skipNicePrefix(argv, i + 1);
			if (next === null) return null;
			i = next;
			continue;
		}
		if (token === "ionice") {
			const next = skipWrapperOptions(argv, i + 1, "cn", IONICE_LONG_VALUE);
			if (next === null) return null;
			i = next;
			continue;
		}
		if (token === "nohup") {
			i++;
			continue;
		}
		if (token === "time") {
			const next = skipWrapperOptions(argv, i + 1, "", EMPTY_LONG_VALUE);
			if (next === null) return null;
			i = next;
			continue;
		}
		if (token === "stdbuf") {
			const next = skipWrapperOptions(argv, i + 1, "ioe", EMPTY_LONG_VALUE);
			if (next === null) return null;
			i = next;
			continue;
		}
		if (token === "command" || token === "builtin") {
			i++;
			if (argv[i]?.token === "--" || argv[i]?.token === "-p") i++;
			continue;
		}
		if ((token === "uv" || token === "poetry") && argv[i + 1]?.token === "run") {
			i += 2;
			continue;
		}
		if (WRAPPER_COMMANDS.has(token)) {
			i++;
			continue;
		}
		break;
	}
	if (i >= argv.length) return null;
	const word = argv[i]!.token;
	const argEntries = argv.slice(i + 1);
	return { word, args: argEntries.map((entry) => entry.token), argEntries };
}

function parseSimpleCommands(tokens: readonly string[], dataFilters = true): ParsedSimpleCommand[] {
	const inside = substitutionTokenIndices(tokens);
	const commands: ParsedSimpleCommand[] = [];
	let entries: CommandEntry[] = [];
	let pipelineId = 0;
	const flush = () => {
		if (entries.length === 0) return;
		let hasHeredoc = false;
		let writesOutput = false;
		const argv: CommandEntry[] = [];
		for (let i = 0; i < entries.length; i++) {
			const entry = entries[i]!;
			const token = entry.token;
			if (token === "<<") {
				hasHeredoc = true;
				i += entries[i + 1]?.token === "-" ? 2 : 1;
				continue;
			}
			if (token === "<") {
				i++;
				continue;
			}
			if (token === ">" || token === ">>" || token === "2>" || token === "2>>") {
				const target = entries[i + 1]?.token;
				const descriptor = entries[i + 2]?.token ?? "";
				if (target === "&" && /^[0-9]$/.test(descriptor)) {
					if (descriptor !== "1" && descriptor !== "2") writesOutput = true;
					i += 2;
					continue;
				}
				if (target !== undefined && target !== "/dev/null") writesOutput = true;
				i++;
				continue;
			}
			argv.push(entry);
		}
		const resolved = resolveCommandWord(argv, tokens);
		commands.push({
			entries,
			argv,
			word: resolved?.word ?? null,
			args: resolved?.args ?? [],
			argEntries: resolved?.argEntries ?? [],
			hasHeredoc,
			writesOutput,
			inSubstitution: entries.some((entry) => inside.has(entry.index)),
			outputPiped: false,
			pipelineId,
		});
		entries = [];
	};
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i]!;
		if (isSimpleCommandSeparator(tokens, i, dataFilters)) {
			const previousCount = commands.length;
			flush();
			if (token === "|") {
				if (commands.length > previousCount) commands[commands.length - 1]!.outputPiped = true;
			} else {
				pipelineId++;
			}
			continue;
		}
		entries.push({ token, index: i });
	}
	flush();
	return commands;
}

function jsOrPythonProgram(command: ParsedSimpleCommand): { language: "js" | "python"; input: "stdin" | "other" | "unknown" } | null {
	if (command.word === null) return null;
	const language = interpreterLanguage(command.word);
	if (language !== "js" && language !== "python") return null;
	const input = interpreterProgramInput(command.word, command.args) ?? "unknown";
	return { language, input };
}

function hasExecutorArgument(command: ParsedSimpleCommand): boolean {
	return command.argEntries.some((entry) => HEREDOC_EXECUTOR_COMMANDS.has(entry.token));
}

const SED_VALUELESS_CLUSTERS = /^(?:-[nErsuza]+|--quiet|--silent|--null-data|--separate|--posix)$/;

interface ArgumentWord {
	word: StaticWord;
	indices: number[];
}

function argumentWords(command: ParsedSimpleCommand, tokens: readonly string[]): ArgumentWord[] | null {
	const words: ArgumentWord[] = [];
	for (const entry of command.argEntries) {
		if (!isGluedToPrevious(tokens, entry.index)) {
			words.push({ word: readStaticWord(tokens, entry.index), indices: [entry.index] });
			continue;
		}
		const current = words[words.length - 1];
		if (current === undefined) return null;
		current.indices.push(entry.index);
	}
	return words;
}

function sedScriptFilterIsReadOnly(command: ParsedSimpleCommand, tokens: readonly string[]): boolean {
	const words = argumentWords(command, tokens);
	if (words === null) return false;
	const scripts: string[] = [];
	let expressionFollows = false;
	let optionsEnded = false;
	for (const { word: { value, prefix, splits } } of words) {
		if (expressionFollows) {
			if (value === null || value === "") return false;
			scripts.push(value);
			expressionFollows = false;
			continue;
		}
		if (!optionsEnded && value === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && value !== null && value.startsWith("-") && value.length > 1) {
			if (value === "--expression") {
				expressionFollows = true;
				continue;
			}
			if (value.startsWith("--expression=")) {
				scripts.push(value.slice("--expression=".length));
				continue;
			}
			if (SED_VALUELESS_CLUSTERS.test(value)) continue;
			const cluster = /^-[nErsuza]*e([^]*)$/.exec(value);
			if (cluster === null) return false;
			if (cluster[1] === "") expressionFollows = true;
			else scripts.push(cluster[1]!);
			continue;
		}
		if (scripts.length > 0) {
			if (splits || (value === null && prefix.startsWith("-"))) return false;
			continue;
		}
		if (value === null || value === "") return false;
		scripts.push(value);
	}
	return !expressionFollows && scripts.length > 0 && scripts.every((script) => {
		const files = parseSedScript(script);
		return files !== null && files.length === 0;
	});
}

const AWK_COMMANDS: ReadonlySet<string> = new Set(["awk", "gawk", "mawk", "nawk"]);
const AWK_DYNAMIC_PROGRAM = /\bsystem\b|\bgetline\b|\||>|@/;
const AWK_SEPARATE_VALUE_OPTIONS: ReadonlySet<string> = new Set(["-F", "-v"]);
const AWK_ATTACHED_VALUE_OPTION = /^(?:-[Fv].|--(?:field-separator|assign)=)/;

function awkStaticProgramIndices(command: ParsedSimpleCommand, tokens: readonly string[]): ReadonlySet<number> | null {
	const words = argumentWords(command, tokens);
	if (words === null) return null;
	let program: number[] | null = null;
	let valueFollows = false;
	let optionsEnded = false;
	for (const { word: { value, prefix, splits }, indices } of words) {
		if (valueFollows) {
			if (splits) return null;
			valueFollows = false;
			continue;
		}
		const optionLike = value !== "-" && prefix.startsWith("-");
		if (program !== null) {
			if (splits || optionLike) return null;
			continue;
		}
		if (!optionsEnded && value === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && optionLike) {
			if (splits) return null;
			if (value !== null && AWK_SEPARATE_VALUE_OPTIONS.has(value)) valueFollows = true;
			else if (!AWK_ATTACHED_VALUE_OPTION.test(prefix)) return null;
			continue;
		}
		if (value === null || value === "" || AWK_DYNAMIC_PROGRAM.test(value)) return null;
		program = indices;
	}
	return program === null ? null : new Set(program);
}

const JQ_NO_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--raw-output", "--join-output", "--compact-output", "--ascii-output", "--sort-keys", "--unbuffered", "--tab",
	"--null-input", "--exit-status", "--slurp", "--raw-input", "--stream", "--seq",
]);
const JQ_NO_VALUE_CLUSTER = /^-[rRjcaSCMnes]+$/;
const JQ_VALUE_COUNTS: ReadonlyMap<string, number> = new Map([["--indent", 1], ["--arg", 2], ["--argjson", 2], ["--slurpfile", 2], ["--rawfile", 2]]);

function jqProgramIsInline(command: ParsedSimpleCommand, tokens: readonly string[]): boolean {
	const programPosition = jqStaticProgramPosition(command, tokens);
	if (programPosition !== null) {
		return command.argEntries.every((entry, i) => i === programPosition || !HEREDOC_EXECUTOR_COMMANDS.has(entry.token));
	}
	return !hasExecutorArgument(command);
}

function jqStaticProgramPosition(command: ParsedSimpleCommand, tokens: readonly string[]): number | null {
	let optionsEnded = false;
	for (let cursor = 0; cursor < command.argEntries.length; cursor++) {
		const entry = command.argEntries[cursor]!;
		const token = entry.token;
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token.length > 1) {
			const values = JQ_VALUE_COUNTS.get(token);
			if (values !== undefined) {
				cursor += values;
				continue;
			}
			if (!JQ_NO_VALUE_OPTIONS.has(token) && !JQ_NO_VALUE_CLUSTER.test(token)) return null;
			continue;
		}
		if (token === "" || isGluedToPrevious(tokens, entry.index) || isExpandableToken(token) || hasShellVariable(token)) return null;
		return cursor;
	}
	return null;
}

function harmlessStdinFilter(command: ParsedSimpleCommand, tokens: readonly string[]): boolean {
	if (command.word === "sed") return sedScriptFilterIsReadOnly(command, tokens);
	if (command.word !== null && AWK_COMMANDS.has(command.word)) return awkStaticProgramIndices(command, tokens) !== null;
	if (command.word === "jq") return jqProgramIsInline(command, tokens);
	return false;
}

const PYTHON_JSON_VALUELESS_LETTERS = "BEIObqSsuvx";
const JSON_TOOL_VALUELESS_OPTIONS: ReadonlySet<string> = new Set([
	"--sort-keys", "--compact", "--json-lines", "--no-ensure-ascii", "--no-infer-ascii", "--tab", "--no-indent",
]);

function jsonToolReadsStdinAsData(command: ParsedSimpleCommand, tokens: readonly string[]): boolean {
	const words = argumentWords(command, tokens);
	if (words === null) return false;
	let moduleFollows = false;
	let moduleSeen = false;
	let optionsEnded = false;
	let valueFollows = false;
	for (const { word: { value: token, splits } } of words) {
		if (valueFollows) {
			if (splits) return false;
			valueFollows = false;
			continue;
		}
		if (token === null) return false;
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			continue;
		}
		if (moduleSeen) {
			if (optionsEnded || !token.startsWith("-") || token.length === 1) return false;
			if (JSON_TOOL_VALUELESS_OPTIONS.has(token) || /^--indent=\d+$/.test(token)) continue;
			if (token !== "--indent") return false;
			valueFollows = true;
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token.length > 1) {
			if (token === "-m") {
				moduleFollows = true;
				continue;
			}
			if (token.startsWith("-m")) {
				if (token.slice(2) !== "json.tool") return false;
				moduleSeen = true;
				continue;
			}
			if (token.startsWith("--")) return false;
			const letters = token.slice(1);
			for (let k = 0; k < letters.length; k++) {
				if ("WX".includes(letters[k]!)) {
					if (k + 1 !== letters.length) return false;
					valueFollows = true;
					break;
				}
				if (!PYTHON_JSON_VALUELESS_LETTERS.includes(letters[k]!)) return false;
			}
			continue;
		}
		if (moduleFollows) {
			if (token !== "json.tool") return false;
			moduleFollows = false;
			moduleSeen = true;
			continue;
		}
		return false;
	}
	return moduleSeen;
}

function capturesGroupOutput(tokens: readonly string[]): boolean {
	return tokens.some((token, start) => {
		if (token !== ")") return false;
		for (let i = start + 1; i < tokens.length; i++) {
			if (tokens[i] === ">" || tokens[i] === ">>" || tokens[i] === "2>" || tokens[i] === "2>>") {
				if (tokens[i + 1] === "/dev/null" || (tokens[i] === "2>" && tokens[i + 1] === "&")) continue;
				return true;
			}
			if (tokens[i] === "|") return true;
			if (tokens[i] !== ")" && isSimpleCommandSeparator(tokens, i)) return false;
		}
		return false;
	});
}

function runsMentionedFile(command: ParsedSimpleCommand, tokens: readonly string[], bodies: readonly string[], dataFilters: boolean): boolean {
	const word = command.word ?? "";
	const isShell = SHELL_COMMANDS.has(basename(word)) || word === "source" || word === ".";
	const isPath = word.includes("/");
	if (!isShell && !isPath && interpreterLanguage(word) === null) return false;
	const awkProgram = dataFilters && AWK_COMMANDS.has(word) ? awkStaticProgramIndices(command, tokens) : null;
	const operands = command.entries.filter((entry) => !awkProgram?.has(entry.index)).map((entry) => entry.token);
	const firstOperand = command.args.find((arg) => !arg.startsWith("-"));
	const names = operands
		.filter((operand) => operand === firstOperand || /[./]/.test(operand))
		.flatMap((operand) => operand.split(/[\s;&|<>()'"`=]+/))
		.map((name) => basename(name))
		.filter((name) => name !== "" && name !== "." && !name.startsWith("-") && !HEREDOC_EXECUTOR_COMMANDS.has(name));
	if (isShell && names.some((name) => /[$*?]/.test(name))) return true;
	return names.some((name) => bodies.some((body) => body.toLowerCase().includes(name.toLowerCase())));
}

function scanStdinProgram(tokens: readonly string[], bodies: readonly string[], openLine: boolean): "js" | "python" | null {
	const dataFilters = !openLine;
	if (hasUncertainOperators(tokens, (index) => dataFilters && isQuotedFieldSeparator(tokens, index))) return null;
	const commands = parseSimpleCommands(tokens, dataFilters);
	const receivers = commands.filter((command) => command.hasHeredoc);
	if (receivers.length === 0) return null;
	const languages = new Set<"js" | "python">();
	for (const receiver of receivers) {
		const program = jsOrPythonProgram(receiver);
		if (program === null || program.input !== "stdin") return null;
		languages.add(program.language);
	}
	if (languages.size !== 1) return null;
	const targetLanguage = [...languages][0]!;
	const receiverPipelines = new Set(receivers.map((receiver) => receiver.pipelineId));
	const captured = receivers.some((receiver) => receiver.writesOutput || receiver.inSubstitution || receiver.outputPiped)
		|| capturesGroupOutput(tokens);
	const firstReceiver = commands.indexOf(receivers[0]!);
	if (commands.some((command, index) => index > firstReceiver && !command.hasHeredoc && runsMentionedFile(command, tokens, bodies, dataFilters))) return null;
	if (commands.some((command) => command.word === "exec")) return null;
	for (const command of commands) {
		if (!receiverPipelines.has(command.pipelineId)) continue;
		if (command.hasHeredoc) continue;
		if (command.word === null) {
			if (command.argv.some((entry) => HEREDOC_EXECUTOR_COMMANDS.has(entry.token))) return null;
			continue;
		}
		if (jsOrPythonProgram(command) !== null) {
			if (!dataFilters || jsOrPythonProgram(command)!.language !== "python" || !jsonToolReadsStdinAsData(command, tokens)) return null;
			continue;
		}
		const dataFilter = dataFilters && harmlessStdinFilter(command, tokens);
		if (HEREDOC_EXECUTOR_COMMANDS.has(command.word) && !dataFilter) return null;
		if (!dataFilter && !HARMLESS_ARGUMENT_COMMANDS.has(command.word) && hasExecutorArgument(command)) return null;
	}
	if (captured && commands.some((command) => !command.hasHeredoc && command.word?.includes("/"))) return null;
	for (const command of commands) {
		if (receiverPipelines.has(command.pipelineId)) continue;
		if (command.word === null) {
			if (command.argv.some((entry) => HEREDOC_EXECUTOR_COMMANDS.has(entry.token))) return null;
			continue;
		}
		const program = jsOrPythonProgram(command);
		if (program !== null) {
			if (program.input === "stdin") {
				if (program.language !== targetLanguage || captured) return null;
				continue;
			}
			if (captured) return null;
			continue;
		}
		const isExecutor = HEREDOC_EXECUTOR_COMMANDS.has(command.word);
		const potentialExecutor = !HARMLESS_ARGUMENT_COMMANDS.has(command.word) && hasExecutorArgument(command);
		if (potentialExecutor && !isExecutor) return null;
		if ((isExecutor || potentialExecutor) && captured) return null;
	}
	return targetLanguage;
}

function legacyStdinProgramLanguage(tokens: readonly string[]): "js" | "python" | null {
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

function keywordStdinProgramLanguage(tokens: readonly string[]): "js" | "python" | null {
	for (const command of parseSimpleCommands(tokens)) {
		let start = 0;
		while (SHELL_COMMAND_KEYWORDS.has(command.argv[start]?.token ?? "")) start++;
		if (!command.hasHeredoc || start === 0) continue;
		const resolved = resolveCommandWord(command.argv.slice(start), tokens);
		const program = resolved === null ? null : jsOrPythonProgram({ ...command, word: resolved.word, args: resolved.args });
		if (program?.input === "stdin") return program.language;
	}
	return null;
}

function stdinProgramLanguage(tokens: readonly string[], bodies: readonly string[], openLine: boolean): "js" | "python" | null {
	return scanStdinProgram(tokens, bodies, openLine) ?? legacyStdinProgramLanguage(tokens);
}

export function checkQuotedCommandWrapper(
	tokens: string[],
	index: number,
	currentCwd: string,
	depth: number,
	analyze: (command: string, cwd: string, depth: number) => CheckResult,
): CheckResult {
	for (const j of argumentIndicesAroundRedirections(tokens, index + 1)) {
		const argument = tokens[j]!;
		if (!argument) break;
		if (argument.startsWith("-")) continue;
		for (const script of scriptWordReadings(tokens, j)) {
			const result = analyze(script, currentCwd, depth + 1);
			if (result.dangerous) return result;
		}
	}
	return SAFE;
}

function shellCommandScriptIndex(tokens: readonly string[], index: number): number | undefined {
	let cursor = index + 1;
	while (cursor < tokens.length) {
		const afterRedirect = redirectionEndAt(tokens, cursor);
		if (afterRedirect !== cursor) {
			cursor = afterRedirect;
			continue;
		}
		const token = tokens[cursor]!;
		if (/^-[A-Za-z]*c[A-Za-z]*$/.test(token) && cursor + 1 < tokens.length) {
			let script = cursor + 1;
			for (;;) {
				const afterScriptRedirect = redirectionEndAt(tokens, script);
				if (afterScriptRedirect === script) break;
				script = afterScriptRedirect;
			}
			if (script >= tokens.length) return undefined;
			return tokens[script] === "--" ? script + 1 : script;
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

export function shellCommandScript(tokens: readonly string[], index: number): string | undefined {
	const script = shellCommandScriptIndex(tokens, index);
	return script === undefined ? undefined : tokens[script];
}

export function shellCommandScripts(tokens: readonly string[], index: number): string[] {
	const script = shellCommandScriptIndex(tokens, index);
	return script === undefined ? [] : scriptWordReadings(tokens, script);
}

export const UNVERIFIABLE_SED_SCRIPT = "sed script contains operations that cannot be verified against the working directory";

export interface SedOperandClassification {
	nonFileScriptIndices: Set<number>;
	scriptFilePaths: string[];
	fileOperands: SedFileOperand[];
	unsafeInlineScript: boolean;
}

const MASKED_VARIABLE = "\x01";
const MASKED_SUBSTITUTION = "\x02";
const SED_NUMERIC_ADDRESS = /^(?:[\d\x01\x02]+(?:~[\d\x01\x02]+)?|\$)/;
const SED_SECOND_NUMERIC_ADDRESS = /^(?:[\d\x01\x02]+(?:~[\d\x01\x02]+)?|\$|[+~][\d\x01\x02]+)/;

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
	const numeric = (second ? SED_SECOND_NUMERIC_ADDRESS : SED_NUMERIC_ADDRESS).exec(script.slice(i));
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

const SED_SUBSTITUTION_FLAGS = `gpIiMm${MASKED_VARIABLE}${MASKED_SUBSTITUTION}`;
const SED_STANDARD_STREAMS: ReadonlySet<string> = new Set(["/dev/stdin", "/dev/stdout", "/dev/stderr"]);

function parseSedSubstitution(script: string, start: number): { end: number; writeTarget: string | null } | null {
	const delimiter = script[start + 1];
	if (delimiter === undefined || /[\s\\\n;\x01\x02]/.test(delimiter)) return null;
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
	if (delimiter === undefined || /[\s\\\n;\x01\x02]/.test(delimiter)) return null;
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
		const endsCommand = script[i] === undefined || /[;\n}]/.test(script[i]!);
		if (endsCommand && /[\x01\x02]/.test(script[first - 1] ?? "")) continue;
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

const ANSI_ESCAPES: Readonly<Record<string, string>> = { n: "\n", t: "\t", "\\": "\\", "'": "'", '"': '"' };

function maskedExpansion(source: string, start: number, inDoubleQuotes: boolean): { end: number; mask: string } | null {
	const substitutes = source[start] === "`" || source.startsWith("$(", start);
	if (substitutes || source.startsWith("${", start)) {
		const end = scanNested(source, start, inDoubleQuotes)?.end ?? source.length;
		return { end, mask: substitutes ? MASKED_SUBSTITUTION : MASKED_VARIABLE };
	}
	const name = /^\$(?:[A-Za-z_]\w*|[0-9@*#?$!-]|\[[^\]]*\])/.exec(source.slice(start));
	return name === null ? null : { end: start + name[0].length, mask: MASKED_VARIABLE };
}

/** The shell word at `tokens[index]` as the program receives it, with each expansion replaced by one mask character. */
function maskedShellWord(tokens: readonly string[], index: number): string | null {
	const origin = tokenSource(tokens);
	const start = origin?.starts[index];
	if (origin === undefined || start === undefined) return null;
	const source = origin.text;
	let word = "";
	let quote: "'" | '"' | "$'" | null = null;
	let i = start;
	while (i < source.length) {
		const character = source[i]!;
		const next = source[i + 1] ?? "";
		if (quote === "'" || quote === "$'") {
			if (character === "'") {
				quote = null;
				i++;
			} else if (quote === "$'" && character === "\\") {
				word += ANSI_ESCAPES[next] ?? character + next;
				i += 2;
			} else {
				word += character;
				i++;
			}
			continue;
		}
		if (character === "\\") {
			if (next !== "\n") word += quote === '"' && !/[$`"\\]/.test(next) ? character + next : next;
			i += 2;
			continue;
		}
		if (character === "$" || character === "`") {
			const expansion = maskedExpansion(source, i, quote === '"');
			if (expansion !== null) {
				word += expansion.mask;
				i = expansion.end;
				continue;
			}
			if (quote === null && (next === "'" || next === '"')) {
				quote = next === "'" ? "$'" : '"';
				i += 2;
				continue;
			}
		}
		if (character === '"') {
			quote = quote === null ? '"' : null;
		} else if (quote === null && character === "'") {
			quote = "'";
		} else if (quote === null && /[\s|&;()<>]/.test(character)) {
			break;
		} else {
			word += character;
		}
		i++;
	}
	return word;
}

interface SedScriptChunk {
	script: string;
	index: number | null;
	files: SedFileOperand[] | null;
	mainExempts: boolean;
	mainBlocks: boolean;
	unsafeVariableTarget: boolean;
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
	const chunks: SedScriptChunk[] = [];
	let cursor = sedIndex + 1;
	let optionsEnded = false;
	let expressionProvided = false;
	let scriptFileProvided = false;
	let expectsExpression = false;
	let expectsScriptFile = false;
	let emptyBackupSuffix = false;
	let positionalCount = 0;
	let afterEmptyToken = false;
	let redirectsBeforeScript = false;

	const addScript = (
		tokenIndex: number,
		script: string,
		form: "positional" | "expression" | "attached" | "attachedValue",
	) => {
		const readOnly = isReadOnlyAddressScript(script);
		const separate = !afterEmptyToken && (form === "positional" || form === "expression");
		const afterOperand = positionalCount > 0;
		const files = afterOperand || redirectsBeforeScript ? null : parseExemptibleSedScript(tokens, tokenIndex, script);
		const prefixLength = tokens[tokenIndex]!.length - script.length;
		const word = maskedShellWord(tokens, tokenIndex)?.slice(prefixLength);
		const unsafeVariableTarget = word !== undefined && parseSedScript(word)?.some((file) => file.path.includes(MASKED_VARIABLE)) === true;
		chunks.push({
			script,
			index: form === "attached" ? null : tokenIndex,
			files,
			mainExempts: separate && readOnly && !redirectsBeforeScript,
			mainBlocks:
				!redirectsBeforeScript &&
				!afterEmptyToken &&
				(form === "expression" || form === "attached") &&
				script.startsWith("/") &&
				!readOnly,
			unsafeVariableTarget,
		});
	};

	while (cursor < endIndex) {
		const token = tokens[cursor];
		if (token === undefined) break;
		if (token === ">" || token === ">>" || token === "<" || token === "2>" || token === "2>>") {
			redirectsBeforeScript = true;
			cursor++;
			if (tokens[cursor] === "&") cursor += 2;
			else if (cursor < endIndex && !SHELL_OPERATORS.has(tokens[cursor]!)) cursor++;
			continue;
		}
		if (SHELL_OPERATORS.has(token)) break;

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
				chunks.push({ script: "", index: null, files: null, mainExempts: false, mainBlocks: false, unsafeVariableTarget: false });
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
		if (chunk.unsafeVariableTarget) {
			unsafeInlineScript = true;
			continue;
		}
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
