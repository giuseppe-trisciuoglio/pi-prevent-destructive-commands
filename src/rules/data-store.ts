/**
 * Detects destructive data-store operations run through command-line clients:
 * `redis-cli FLUSHALL` / `FLUSHDB`, and `DROP`, `TRUNCATE` and unrestricted
 * `DELETE` statements sent through `psql`, `mysql` and `sqlite3`.

 */

import {
	ARGUMENT_ONLY_COMMANDS,
	ARGUMENT_ONLY_SUBCOMMANDS,
	CONTAINER_CLIS,
	OUTPUT_DATA_COMMANDS,
	REDIS_DESTRUCTIVE_COMMANDS,
	type ContainerCli,
	SHELL_COMMANDS,
	SHELL_OPERATORS,
	SQL_CLIENTS,
	SQL_CLIENT_LAUNCHERS,
	SQL_STATEMENT_CLASSES,
	type SqlClientLauncher,
	type SqlClientSpec,
} from "../config";
import { SHELL_COMMAND_KEYWORDS, isCommandPosition, isControlOperator, isRunAsCommand } from "../cwd-tracking";
import { isAttachedToParenthesis, isEscapedOrQuotedOperator, isGluedToPrevious, isShellOperator } from "../tokenizer";
import { isUnresolvable, readPayloadFile } from "./remote-api";
import { redirectionEndAt } from "./args";
import { COMMAND_SEPARATORS } from "../token-segments";
import { type CheckResult, SAFE, block } from "./types";

/** Redirect operators whose next token is a file (or `&fd`), not an argument. */
const REDIRECT_OPERATORS: ReadonlySet<string> = new Set([">", ">>", "2>", "2>>"]);

/** Maximum nesting of SQL files that include other SQL files (`.read`, `\i`, `source`). */
const MAX_INCLUDE_DEPTH = 3;

/** Include directives of the SQL clients: sqlite3 `.read`, psql `\i` / `\ir`, mysql `source` / `\.`. */
const INCLUDE_DIRECTIVE = /^\s*(?:\.read|\\ir?|\\include(?:_relative)?|source|\\\.)\s+(.+?)\s*;?\s*$/i;

function destructive(client: string, label: string): CheckResult {
	return block(`destructive data-store operation: ${client} ${label}`);
}

function uninspectable(client: string, what: string): CheckResult {
	return block(
		`${client} SQL cannot be inspected statically (${what}) — pass literal SQL with -c/-e, or a readable SQL file with -f or "<"`,
	);
}

// ─── SQL classifier ──────────────────────────────────────────────────────────

function isWordChar(ch: string | undefined): boolean {
	return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

/** Index after the quoted run starting at `text[start]` (`''`/`""` escapes; backslash escapes in MySQL mode). */
function skipQuoted(text: string, start: number, mysql: boolean): number {
	const quote = text[start]!;
	let j = start + 1;
	while (j < text.length) {
		const ch = text[j]!;
		if (mysql && quote !== "`" && ch === "\\") {
			j += 2;
			continue;
		}
		if (ch === quote) {
			if (text[j + 1] === quote) {
				j += 2;
				continue;
			}
			return j + 1;
		}
		j++;
	}
	return text.length;
}

/** Index after the block comment starting at `text[start]`; PostgreSQL comments nest, MySQL ones do not. */
function skipBlockComment(text: string, start: number, nested: boolean): number {
	let depth = 1;
	let j = start + 2;
	while (j < text.length) {
		if (text.startsWith("*/", j)) {
			depth--;
			j += 2;
			if (depth === 0) return j;
		} else if (nested && text.startsWith("/*", j)) {
			depth++;
			j += 2;
		} else {
			j++;
		}
	}
	return text.length;
}

function skipToLineEnd(text: string, start: number): number {
	const end = text.indexOf("\n", start);
	return end < 0 ? text.length : end;
}

/**
 * Replaces everything that is not code with a space: comments, string literals and
 * quoted identifiers. Dollar-quote delimiters are removed but their content is kept,
 * because `DO $$ ... $$` executes it. `mysql` selects MySQL lexing (`#` comments,
 * backslash escapes, executable conditional comments); the caller runs both lexings.
 */
function neutraliseSql(text: string, mysql: boolean): string {
	let out = "";
	let conditionalComments = 0;
	let i = 0;
	while (i < text.length) {
		const ch = text[i]!;
		const next = text[i + 1];
		if (ch === "-" && next === "-" && (i + 2 >= text.length || /\s/.test(text[i + 2]!))) {
			i = skipToLineEnd(text, i);
			out += " ";
		} else if (mysql && ch === "#") {
			i = skipToLineEnd(text, i);
			out += " ";
		} else if (mysql && ch === "/" && next === "*" && (text[i + 2] === "!" || text.startsWith("M!", i + 2))) {
			i += text[i + 2] === "!" ? 3 : 4;
			while (/\d/.test(text[i] ?? "")) i++;
			conditionalComments++;
			out += " ";
		} else if (mysql && conditionalComments > 0 && ch === "*" && next === "/") {
			i += 2;
			conditionalComments--;
			out += " ";
		} else if (ch === "/" && next === "*") {
			i = skipBlockComment(text, i, !mysql);
			out += " ";
		} else if (ch === "'" || ch === '"' || ch === "`") {
			i = skipQuoted(text, i, mysql);
			out += " ";
		} else if (ch === "$" && !isWordChar(text[i - 1])) {
			const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i));
			i += tag ? tag[0].length : 1;
			out += tag ? " " : ch;
		} else {
			out += ch;
			i++;
		}
	}
	return out;
}

/** Label of the first destructive statement class found in neutralised SQL, or null. */
function findDestructiveStatement(code: string): string | null {
	for (const statement of code.split(";")) {
		for (const statementClass of SQL_STATEMENT_CLASSES) {
			if (!statementClass.pattern.test(statement)) continue;
			if (statementClass.allowedWhen?.test(statement)) continue;
			return statementClass.label;
		}
	}
	return null;
}

/**
 * Classifies SQL text. Returns the label of the first destructive statement
 * (`DROP`, `TRUNCATE`, `DELETE` without `WHERE`), or null. Keyword-level, not a
 * SQL parser: the text is neutralised under both PostgreSQL/SQLite and MySQL
 * lexing and blocked when either reading finds a destructive statement.
 */
export function classifySql(text: string): string | null {
	return findDestructiveStatement(neutraliseSql(text, false)) ?? findDestructiveStatement(neutraliseSql(text, true));
}

/** Splits include directives (`.read f`, `\i f`, `source f`) off SQL text. */
function extractIncludes(text: string): { sql: string; files: string[] } {
	const files: string[] = [];
	const lines: string[] = [];
	for (const line of text.split("\n")) {
		const match = INCLUDE_DIRECTIVE.exec(line);
		if (match === null) {
			lines.push(line);
		} else {
			files.push(match[1]!.replace(/^(["'])(.*)\1$/, "$2"));
		}
	}
	return { sql: lines.join("\n"), files };
}

/** Inspects SQL text and the SQL files it includes. */
function inspectSqlText(client: string, text: string, cwd: string, depth = 0): CheckResult {
	const { sql, files } = extractIncludes(text);
	for (const file of files) {
		const nested = inspectSqlFile(client, file, cwd, depth + 1);
		if (nested.dangerous) return nested;
	}
	const label = classifySql(sql);
	return label === null ? SAFE : destructive(client, label);
}

/** Reads a SQL file relative to `cwd` and inspects it; an unreadable file is blocked. */
function inspectSqlFile(client: string, file: string, cwd: string, depth = 0): CheckResult {
	const content = depth > MAX_INCLUDE_DEPTH ? null : readPayloadFile(file, cwd);
	if (content === null) return uninspectable(client, `file ${JSON.stringify(file)} is missing, unreadable or not static`);
	return inspectSqlText(client, content, cwd, depth);
}

/** Inspects SQL written on the command line; variables and substitutions cannot be inspected. */
function inspectInlineSql(client: string, sql: string, cwd: string): CheckResult {
	// `$$` is a PostgreSQL dollar-quote delimiter inside single quotes: not a variable.
	if (isUnresolvable(sql.replaceAll("$$", ""))) {
		return uninspectable(client, `${JSON.stringify(sql)} contains a variable or substitution`);
	}
	return inspectSqlText(client, sql, cwd);
}

/**
 * Inspects a heredoc body fed to a SQL client as SQL text. A `null` body means
 * the heredoc could not be parsed, so the SQL it carries is unknown.
 */
export function checkSqlHeredocBody(body: string | null, cwd: string): CheckResult {
	if (body === null) return uninspectable("SQL client", "its heredoc body could not be parsed");
	return inspectSqlText("heredoc", body, cwd);
}

// ─── Command line parsing ────────────────────────────────────────────────────

/** End of the client's own arguments: the first shell operator, except the `&` of `2>&1`. */
function clientEnd(tokens: readonly string[], start: number): number {
	let j = start;
	while (j < tokens.length) {
		const afterRedirect = redirectionEndAt(tokens, j);
		if (afterRedirect !== j) {
			j = afterRedirect;
			continue;
		}
		if (COMMAND_SEPARATORS.has(tokens[j]!)) break;
		j++;
	}
	return j;
}

/** Whether the simple command containing `tokens[i]` reads its stdin from a pipe (`... | [sudo] psql`). */
function isPipedInto(tokens: readonly string[], i: number): boolean {
	for (let j = i - 1; j >= 0; j--) {
		const token = tokens[j]!;
		if (token === "|") return true;
		if (token === "&" && tokens[j - 1] === "|") return true;
		if (token === "(") continue;
		if (SHELL_OPERATORS.has(token)) return false;
	}
	return false;
}

function isLauncherOption(token: string): boolean {
	return token.startsWith("-") && token !== "-";
}

interface LauncherWord {
	index: number;
	text: string;
}

function wrapperLauncher(operands: number, values: string, flags: string, assignments = false): SqlClientLauncher {
	return {
		subcommands: [],
		operands,
		valueOptions: new Set(values.split(" ").filter((value) => value !== "")),
		flags: new Set(flags.split(" ").filter((value) => value !== "")),
		assignments,
		unknownOptions: "stop",
	};
}

const SQL_WRAPPER_LAUNCHERS: ReadonlyMap<string, SqlClientLauncher> = new Map([
	[
		"sudo",
		wrapperLauncher(
			0,
			"-a -u -g -h -p -C -D -R -T -U -r -t --user --group --host --prompt --close-from --chdir --chroot --command-timeout --other-user --role --type --auth-type",
			"-A -B -b -E -e -H -i -K -k -l -N -n -P -S -s -V -v --askpass --background --bell --edit --login --list --no-update --non-interactive --preserve-env --preserve-groups --remove-timestamp --reset-timestamp --set-home --shell --stdin --validate --version --help",
			true,
		),
	],
	[
		"env",
		wrapperLauncher(
			0,
			"-a -u -C -P -S --argv0 --unset --chdir --split-string",
			"-i -0 -v --ignore-environment --null --debug --block-signal --default-signal --ignore-signal --list-signal-handling --help --version",
			true,
		),
	],
	["nice", wrapperLauncher(0, "-n --adjustment", "-0 -1 -2 -3 -4 -5 -6 -7 -8 -9 --help --version")],
	["nohup", wrapperLauncher(0, "", "--help --version")],
	["timeout", wrapperLauncher(1, "-k -s --kill-after --signal", "-f -p -v --preserve-status --foreground --verbose --help --version")],
	[
		"ionice",
		wrapperLauncher(
			0,
			"-c -n -p -P -u --class --classdata --pid --pgid --uid",
			"-t -h -V --ignore --help --version",
		),
	],
	["time", wrapperLauncher(0, "-f -o --format --output", "-a -h -l -p -q -v --append --portability --quiet --verbose --help --version")],
]);

function closingParenthesis(tokens: readonly string[], open: number): number {
	let depth = 0;
	for (let j = open; j < tokens.length; j++) {
		if (!isShellOperator(tokens, j)) continue;
		if (tokens[j] === "(") depth++;
		else if (tokens[j] === ")" && --depth === 0) return j;
	}
	return tokens.length;
}

function hasOpenBacktick(text: string): boolean {
	return text.split("`").length % 2 === 0;
}

function launcherWords(tokens: readonly string[], start: number): LauncherWord[] {
	const words: LauncherWord[] = [];
	let j = start;
	while (j < tokens.length && !isShellOperator(tokens, j)) {
		const word: LauncherWord = { index: j, text: tokens[j]! };
		j++;
		while (j < tokens.length) {
			if (word.text.endsWith("$") && tokens[j] === "(") {
				j = closingParenthesis(tokens, j) + 1;
				word.text += "()";
				if (j < tokens.length && isAttachedToParenthesis(tokens, j) && !isShellOperator(tokens, j)) word.text += tokens[j++];
			} else if (hasOpenBacktick(word.text) || isGluedToPrevious(tokens, j)) {
				word.text += tokens[j++];
			} else {
				break;
			}
		}
		words.push(word);
	}
	return words;
}

function optionWidths(option: string, spec: SqlClientLauncher): readonly number[] {
	if (option === "--" || option.includes("=") || spec.flags.has(option)) return [1];
	if (spec.valueOptions.has(option)) return [2];
	if (option.startsWith("--")) return spec.unknownOptions === "stop" ? [] : [1, 2];
	for (let k = 1; k < option.length; k++) {
		const short = `-${option[k]}`;
		if (spec.valueOptions.has(short)) return [k === option.length - 1 ? 2 : 1];
		if (!spec.flags.has(short)) return spec.unknownOptions === "stop" ? [] : [1, 2];
	}
	return [1];
}

function replacesOperand(option: string, spec: SqlClientLauncher): boolean {
	const replacements = spec.operandReplacingOptions;
	if (replacements === undefined) return false;
	if (replacements.has(option)) return true;
	if (option.startsWith("--")) {
		const [name, value] = option.split("=", 2);
		return replacements.has(name!) && value?.toLowerCase() !== "false";
	}
	for (let k = 1; k < option.length; k++) {
		const short = `-${option[k]}`;
		if (spec.valueOptions.has(short)) return false;
		if (replacements.has(short)) return true;
		if (!spec.flags.has(short)) return false;
	}
	return false;
}

function startedCommands(words: readonly LauncherWord[], spec: SqlClientLauncher): number[] {
	const found: number[] = [];
	const doubleDash = spec.commandAfterDoubleDash ? words.findIndex((word) => word.text === "--") : -1;
	const pending: [number, number, number][] = [[0, 0, spec.operands]];
	const seen = new Set<string>();
	while (pending.length > 0) {
		const [w, matched, operandsLeft] = pending.pop()!;
		const word = words[w];
		const state = `${w}:${matched}:${operandsLeft}`;
		if (word === undefined || seen.has(state)) continue;
		seen.add(state);
		const subcommandsMatched = matched === spec.subcommands.length;
		if (subcommandsMatched && doubleDash >= 0) {
			const command = words[doubleDash + 1];
			if (command !== undefined) found.push(command.index);
		} else if (isLauncherOption(word.text)) {
			const remainingOperands = replacesOperand(word.text, spec) ? 0 : operandsLeft;
			for (const width of optionWidths(word.text, spec)) pending.push([w + width, matched, remainingOperands]);
		} else if (spec.assignments === true && /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(word.text)) {
			pending.push([w + 1, matched, operandsLeft]);
		} else if (!subcommandsMatched) {
			if (word.text === spec.subcommands[matched]) pending.push([w + 1, matched + 1, operandsLeft]);
		} else if (operandsLeft > 0) {
			pending.push([w + 1, matched, operandsLeft - 1]);
		} else {
			found.push(word.index);
		}
	}
	return found;
}

const MAX_LAUNCHER_DEPTH = 5;

function launcherSpecs(token: string): readonly SqlClientLauncher[] {
	const specs = SQL_CLIENT_LAUNCHERS.get(token);
	if (specs !== undefined) return specs;
	const wrapper = SQL_WRAPPER_LAUNCHERS.get(token);
	return wrapper === undefined ? [] : [wrapper];
}

function recordLaunchedCommand(
	tokens: readonly string[],
	command: number,
	launcher: number,
	parent: number,
	launched: Map<number, number>,
	parents: Map<number, number>,
	depth: number,
): void {
	launched.set(command, launcher);
	parents.set(command, parent);
	if (depth >= MAX_LAUNCHER_DEPTH) return;
	const specs = launcherSpecs(tokens[command]!);
	if (specs.length === 0) return;
	const words = launcherWords(tokens, command + 1);
	for (const spec of specs) {
		for (const nested of startedCommands(words, spec)) {
			recordLaunchedCommand(tokens, nested, launcher, command, launched, parents, depth + 1);
		}
	}
}

const launchedCommands = new WeakMap<readonly string[], ReadonlyMap<number, number>>();
const launcherParents = new WeakMap<readonly string[], ReadonlyMap<number, number>>();

function collectLaunchers(tokens: readonly string[]): { launched: ReadonlyMap<number, number>; parents: ReadonlyMap<number, number> } {
	const cachedLaunched = launchedCommands.get(tokens);
	if (cachedLaunched !== undefined) return { launched: cachedLaunched, parents: launcherParents.get(tokens)! };
	const launched = new Map<number, number>();
	const parents = new Map<number, number>();
	for (let k = 0; k < tokens.length; k++) {
		const specs = SQL_CLIENT_LAUNCHERS.get(tokens[k]!);
		if (specs === undefined || !isCommandPosition(tokens, k)) continue;
		const words = launcherWords(tokens, k + 1);
		for (const spec of specs) {
			for (const command of startedCommands(words, spec)) {
				recordLaunchedCommand(tokens, command, k, k, launched, parents, 0);
			}
		}
	}
	launchedCommands.set(tokens, launched);
	launcherParents.set(tokens, parents);
	return { launched, parents };
}

function findLaunchedCommands(tokens: readonly string[]): ReadonlyMap<number, number> {
	return collectLaunchers(tokens).launched;
}

const STRING_SHELL_LAUNCHERS: ReadonlySet<string> = new Set(["ssh"]);

export function isLaunchedSqlClient(tokens: readonly string[], i: number): boolean {
	const { launched, parents } = collectLaunchers(tokens);
	if (!launched.has(i)) return false;
	let j = i;
	for (;;) {
		const p = parents.get(j);
		if (p === undefined) return true;
		if (STRING_SHELL_LAUNCHERS.has(tokens[p]!)) return false;
		j = p;
	}
}

const COMMAND_WORD_PREFIXES: ReadonlySet<string> = new Set([...SHELL_COMMAND_KEYWORDS, "command", "builtin"]);

const UNREADABLE_FLOW_WORDS: ReadonlySet<string> = new Set([
	"{", "}", "then", "do", "done", "fi", "case", "esac", "function", "coproc", "exec", "eval", "source", ".", "alias",
]);

const ARGUMENT_FILE_VARIABLES = /^(?:PSQLRC|MYSQL_HOME)=/;

const CLIENT_NAME = new RegExp(`\\b(?:${Object.keys(SQL_CLIENTS).join("|")})\\b`);

function mentionsClient(token: string): boolean {
	return /\s/.test(token) && CLIENT_NAME.test(token);
}

function isExpansion(token: string): boolean {
	return token.includes("$") || token.includes("`");
}

function segmentStart(tokens: readonly string[], i: number): number {
	let start = i;
	while (start > 0 && !isControlOperator(tokens, start - 1)) start--;
	return start;
}

const ANY_REDIRECT: ReadonlySet<string> = new Set([...REDIRECT_OPERATORS, "<", "<<"]);

function redirectionEnd(tokens: readonly string[], start: number, end: number): number {
	let j = /^\d+$/.test(tokens[start]!) && ANY_REDIRECT.has(tokens[start + 1]!) && isGluedToPrevious(tokens, start + 1) ? start + 1 : start;
	if (!ANY_REDIRECT.has(tokens[j]!)) return start;
	j++;
	while (tokens[j] === "<" || tokens[j] === "&") j++;
	j++;
	while (j < end && isGluedToPrevious(tokens, j) && !isShellOperator(tokens, j)) j++;
	return Math.min(j, end);
}

function commandWord(tokens: readonly string[], start: number, end: number): number {
	let j = start;
	while (j < end) {
		const afterRedirection = redirectionEnd(tokens, j, end);
		if (afterRedirection > j) {
			j = afterRedirection;
		} else if (COMMAND_WORD_PREFIXES.has(tokens[j]!)) {
			j++;
		} else if (/^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(tokens[j]!)) {
			j++;
			while (j < end && isGluedToPrevious(tokens, j)) j++;
		} else {
			break;
		}
	}
	return j;
}

function outputStaysData(tokens: readonly string[]): boolean {
	return tokens.every((token, k) => {
		if (token.includes("`") || token === "exec" || token === "eval") return false;
		if (!isShellOperator(tokens, k)) return token !== "{" && token !== "}";
		if (token === "(" || token === ")") return false;
		if (token === ">" || token === ">>") return tokens[k + 1] === "/dev/null" || tokens[k + 1] === "&";
		if (token !== "|") return true;
		const next = tokens[k + 1] === "&" ? k + 2 : k + 1;
		return OUTPUT_DATA_COMMANDS.has(tokens[next] ?? "");
	});
}

function isIdleSubcommand(tokens: readonly string[], head: number, cli: ContainerCli): boolean {
	const [subcommand] = startedCommands(launcherWords(tokens, head + 1), cli.globals);
	if (subcommand === undefined) return false;
	const group = cli.groups.get(tokens[subcommand]!);
	return group === undefined ? cli.idle.has(tokens[subcommand]!) : isIdleSubcommand(tokens, subcommand, group);
}

function isArgumentOfLauncher(tokens: readonly string[], head: number, i: number, depth: number, nested: boolean): boolean {
	const name = tokens[head]!;
	const cli = CONTAINER_CLIS.get(name);
	if (cli !== undefined && isIdleSubcommand(tokens, head, cli)) return true;
	const wrapper = SQL_WRAPPER_LAUNCHERS.get(name);
	const specs = SQL_CLIENT_LAUNCHERS.get(name) ?? (wrapper === undefined ? [] : [wrapper]);
	const words = launcherWords(tokens, head + 1);
	for (let j = head + 1; j < i; j++) {
		if (ANY_REDIRECT.has(tokens[j]!) && isShellOperator(tokens, j)) return false;
	}
	if (wrapper === undefined) words.push({ index: tokens.length, text: "\0" });
	const commands = specs.flatMap((spec) => startedCommands(words, { ...spec, unknownOptions: "stop" }));
	return (
		commands.length > 0 &&
		commands.every((command) => {
			if (command > i) return true;
			return command < i && name !== "ssh" && isArgumentOfCommand(tokens, command, i, depth + 1, nested);
		})
	);
}

function isArgumentOfCommand(tokens: readonly string[], head: number, i: number, depth: number, nested: boolean): boolean {
	if (head >= i || depth > MAX_LAUNCHER_DEPTH) return false;
	const name = tokens[head]!;
	if (ARGUMENT_ONLY_COMMANDS.has(name)) return true;
	if (name === "echo" || name === "printf") return !nested && outputStaysData(tokens);
	if (ARGUMENT_ONLY_SUBCOMMANDS.get(name)?.has(tokens[head + 1]!) === true) return true;
	if (name === "node") return ["-r", "--require", "--import"].includes(tokens[i - 1]!);
	if (!SQL_CLIENT_LAUNCHERS.has(name) && !SQL_WRAPPER_LAUNCHERS.has(name) && !CONTAINER_CLIS.has(name)) return false;
	for (let j = head + 1; j < i; j++) {
		if (isExpansion(tokens[j]!)) return false;
	}
	return isArgumentOfLauncher(tokens, head, i, depth, nested);
}

function startsClientFromText(tokens: readonly string[], i: number): boolean {
	const rest = tokens.slice(i + 1, clientEnd(tokens, i + 1));
	const shell = rest.findIndex((token) => SHELL_COMMANDS.has(token.slice(token.lastIndexOf("/") + 1)));
	return shell >= 0 && rest.slice(shell + 1).some((token) => mentionsClient(token) || isExpansion(token));
}

function isArgumentWord(tokens: readonly string[], i: number, nested: boolean): boolean {
	if (tokens[i - 1] === "--entrypoint" || startsClientFromText(tokens, i)) return false;
	const start = segmentStart(tokens, i);
	if (tokens[start - 1] === ")") return false;
	return isArgumentOfCommand(tokens, commandWord(tokens, start, i), i, 0, nested);
}

function pipelineNumbers(tokens: readonly string[]): number[] {
	let pipeline = 0;
	return tokens.map((token, k) => {
		const isPipe = token === "|" || (token === "&" && tokens[k - 1] === "|");
		if (!isPipe && isControlOperator(tokens, k)) pipeline++;
		return pipeline;
	});
}

function hasUnreadableFlow(tokens: readonly string[]): boolean {
	return tokens.some((token, k) => {
		if ((token === "(" || token === ")") && isShellOperator(tokens, k)) return true;
		if (token.includes("`") || token.includes("$(")) return true;
		return UNREADABLE_FLOW_WORDS.has(token) && isCommandPosition(tokens, k);
	});
}

function redirectsInput(tokens: readonly string[], i: number): boolean {
	for (let k = segmentStart(tokens, i), end = clientEnd(tokens, i + 1); k < end; k++) {
		if (tokens[k] === "<" && isShellOperator(tokens, k) && (k < i || tokens[k - 1] !== "<<")) return true;
	}
	return false;
}

function mayHandInputToClient(tokens: readonly string[], k: number): boolean {
	const token = tokens[k]!;
	const isShell = SHELL_COMMANDS.has(token.slice(token.lastIndexOf("/") + 1));
	const namesClient = mentionsClient(token);
	const isScriptPath = token.includes("/") && token.endsWith(".sh");
	if (!isShell && !namesClient && !isScriptPath) return false;
	const readsInString = namesClient && token.includes("<");
	if (!namesClient && !isScriptPath) {
		const rest = tokens.slice(k + 1, clientEnd(tokens, k + 1));
		if (rest.some((word) => /^-[a-z]*c$/.test(word)) && !rest.some(isExpansion)) return false;
	}
	return (readsInString || redirectsInput(tokens, k)) && !isArgumentWord(tokens, k, false);
}

function canReadWrittenText(tokens: readonly string[], i: number): boolean {
	const spec = SQL_CLIENTS[tokens[i]!]!;
	const end = clientEnd(tokens, i + 1);
	const inputs = parseSqlInputs(tokens, i + 1, end, spec);
	if (inputs.informational) return false;
	const launcher = findLaunchedCommands(tokens).get(i);
	return (
		inputs.files.length > 0 ||
		redirectsInput(tokens, i) ||
		tokens.slice(segmentStart(tokens, i), i).some((token) => token === "xargs" || token === "find" || token === "parallel") ||
		isPipedInto(tokens, i) ||
		(launcher !== undefined && isPipedInto(tokens, launcher)) ||
		tokens.slice(i + 1, end).some((token) => token.startsWith("--defaults") || isExpansion(token)) ||
		inputs.inline.some((sql) => extractIncludes(sql.text).files.length > 0) ||
		tokens.some((token) => ARGUMENT_FILE_VARIABLES.test(token))
	);
}

export function sqlHeredocBodies(tokens: readonly string[], bodies: readonly string[]): readonly string[] {
	if (!tokens.some((token) => SQL_CLIENTS[token] !== undefined)) return [];
	if (tokens.some((_, k) => mayHandInputToClient(tokens, k))) return bodies;
	const clients = tokens.flatMap((token, i) => (SQL_CLIENTS[token] !== undefined && !isArgumentWord(tokens, i, false) ? [i] : []));
	if (clients.length === 0) return [];
	const heredocs = tokens.flatMap((token, k) => (token === "<<" && tokens[k + 1] !== "<" ? [k] : []));
	if (heredocs.length !== bodies.length || hasUnreadableFlow(tokens) || clients.some((i) => canReadWrittenText(tokens, i))) return bodies;
	const pipelines = pipelineNumbers(tokens);
	return bodies.filter((_, n) => {
		const pipeline = pipelines[heredocs[n]!];
		return (
			clients.some((i) => pipelines[i] === pipeline) ||
			tokens.some((token, k) => pipelines[k] === pipeline && (isExpansion(token) || mentionsClient(token)))
		);
	});
}

export interface SqlInlineInput {
	index: number;
	text: string;
}

/** SQL sources found on the command line of one SQL client. */
interface SqlInputs {
	inline: SqlInlineInput[];
	files: string[];
	heredoc: boolean;
	informational: boolean;
	positionals: number[];
}

/** Whether option `name` is, or abbreviates, one of `candidates` (getopt_long accepts unique prefixes). */
function matchesOption(name: string, candidates: readonly string[], abbreviations: boolean): boolean {
	return candidates.some((candidate) => candidate === name || (abbreviations && name.length >= 2 && candidate.startsWith(name)));
}

/** Records a value-taking option and returns whether it consumed the next token. */
function recordOption(
	kind: "inline" | "file" | "value",
	attached: string | undefined,
	next: string | undefined,
	inputs: SqlInputs,
	inlineIndex = -1,
): boolean {
	const value = attached ?? next;
	if (kind === "inline" && value !== undefined) inputs.inline.push({ index: attached === undefined ? inlineIndex + 1 : inlineIndex, text: value });
	if (kind === "file") inputs.files.push(value ?? "");
	return attached === undefined && next !== undefined;
}

/** Parses a long option (`--command=SQL`, `--file f`, sqlite3 `-cmd SQL`); returns whether it consumed `next`. */
function parseLongOption(token: string, next: string | undefined, spec: SqlClientSpec, inputs: SqlInputs, index = -1): boolean {
	const body = token.replace(/^--?/, "");
	const eq = body.indexOf("=");
	const name = eq < 0 ? body : body.slice(0, eq);
	// The tokenizer splits `--opt="text"` into `--opt=` and the quoted text: an empty attached value takes the next token.
	const attached = eq < 0 || eq === body.length - 1 ? undefined : body.slice(eq + 1);
	const abbreviations = !spec.singleDashLong;
	if (matchesOption(name, spec.inlineLong, abbreviations)) return recordOption("inline", attached, next, inputs, index);
	if (matchesOption(name, spec.fileLong, abbreviations)) return recordOption("file", attached, next, inputs);
	if (spec.valueLong.has(name)) return recordOption("value", attached, next, inputs);
	return false;
}

/** Parses a short-option cluster (`-Atc SQL`, `-cSQL`, `-uroot`); returns whether it consumed `next`. */
function parseShortCluster(token: string, next: string | undefined, spec: SqlClientSpec, inputs: SqlInputs, index = -1): boolean {
	for (let k = 1; k < token.length; k++) {
		const letter = token[k]!;
		if (spec.attachedOnlyShort.includes(letter)) return false;
		const kind = spec.inlineShort.includes(letter)
			? "inline"
			: spec.fileShort.includes(letter)
				? "file"
				: spec.valueShort.includes(letter)
					? "value"
					: null;
		if (kind === null) continue;
		const rest = token.slice(k + 1);
		return recordOption(kind, rest === "" ? undefined : rest, next, inputs, index);
	}
	return false;
}

/** Collects the SQL sources of one client invocation from `tokens[start, end)`. */
function parseSqlInputs(tokens: readonly string[], start: number, end: number, spec: SqlClientSpec): SqlInputs {
	const inputs: SqlInputs = { inline: [], files: [], heredoc: false, informational: false, positionals: [] };
	for (let j = start; j < end; j++) {
		const token = tokens[j]!;
		if (token === "&" || /^\d+$/.test(token)) {
			const afterRedirect = redirectionEndAt(tokens, j);
			if (afterRedirect !== j) {
				if (/^\d+$/.test(token) && (tokens[j + 1] === "<" || tokens[j + 1] === "<<")) continue;
				j = afterRedirect - 1;
				continue;
			}
		}
		if (REDIRECT_OPERATORS.has(token) && !isEscapedOrQuotedOperator(tokens, j)) {
			j = redirectionEndAt(tokens, j) - 1;
		} else if (token === "<") {
			inputs.files.push(tokens[++j] ?? "");
		} else if (token === "<<") {
			// `<<< text` tokenizes as `<<` `<` text: a here-string is inline SQL.
			if (tokens[j + 1] === "<") {
				inputs.inline.push({ index: j + 2, text: tokens[j + 2] ?? "" });
				j += 2;
			} else {
				inputs.heredoc = true;
				j++;
			}
		} else if (token === "--") {
			for (let k = j + 1; k < end; k++) inputs.positionals.push(k);
			break;
		} else if (!token.startsWith("-") || token === "-") {
			inputs.positionals.push(j);
		} else {
			if (spec.infoFlags.has(token)) inputs.informational = true;
			let nextIndex = j + 1;
			for (;;) {
				const afterValueRedirect = redirectionEndAt(tokens, nextIndex);
				if (afterValueRedirect === nextIndex) break;
				nextIndex = afterValueRedirect;
			}
			const next = nextIndex < end ? tokens[nextIndex] : undefined;
			const long = token.startsWith("--") || spec.singleDashLong;
			const consumed = long ? parseLongOption(token, next, spec, inputs, j) : parseShortCluster(token, next, spec, inputs, j);
			if (consumed) j = nextIndex;
		}
	}
	if (spec.positionalSql) {
		for (const index of inputs.positionals.slice(1)) inputs.inline.push({ index, text: tokens[index] ?? "" });
	}
	return inputs;
}

// ─── Handlers ────────────────────────────────────────────────────────────────

export function collectSqlInlineInputs(tokens: readonly string[], i: number): SqlInlineInput[] {
	const client = tokens[i]!;
	const spec = SQL_CLIENTS[client];
	if (spec === undefined) return [];
	return parseSqlInputs(tokens, i + 1, clientEnd(tokens, i + 1), spec).inline;
}

/**
 * Checks one `psql` / `mysql` / `sqlite3` invocation.
 *
 * @param i Index of the client token in `tokens`.
 * @param cwd Directory SQL files resolve against.
 */
export function checkSqlClient(tokens: readonly string[], i: number, cwd: string, nested = false): CheckResult {
	const client = tokens[i]!;
	const spec = SQL_CLIENTS[client];
	if (spec === undefined || isArgumentWord(tokens, i, nested)) return SAFE;
	const inputs = parseSqlInputs(tokens, i + 1, clientEnd(tokens, i + 1), spec);

	for (const sql of inputs.inline) {
		const r = inspectInlineSql(client, sql.text, cwd);
		if (r.dangerous) return r;
	}
	for (const file of inputs.files) {
		const r = inspectSqlFile(client, file, cwd);
		if (r.dangerous) return r;
	}

	// The body of a heredoc on this command line is inspected by the heredoc hook.
	const hasSource = inputs.inline.length > 0 || inputs.files.length > 0 || inputs.heredoc;
	const launcher = findLaunchedCommands(tokens).get(i);
	const fedByPipe =
		(isRunAsCommand(tokens, i) && isPipedInto(tokens, i)) || (launcher !== undefined && isPipedInto(tokens, launcher));
	if (!hasSource && !inputs.informational && fedByPipe) {
		return uninspectable(client, "its SQL arrives through a pipe");
	}
	return SAFE;
}

/**
 * Checks `redis-cli` for `FLUSHALL` / `FLUSHDB`. The command is the first word that
 * is not an option or an option value, but which options take a value is unknown:
 * a word right after an option may be its value or the command, so every word up to
 * the first one that cannot be a value is read as a possible command.
 *
 * @param i Index of the `redis-cli` token in `tokens`.
 */
export function checkRedisCli(tokens: readonly string[], i: number): CheckResult {
	const end = clientEnd(tokens, i + 1);
	let afterOption = false;
	for (let j = i + 1; j < end; j++) {
		const afterRedirect = redirectionEndAt(tokens, j);
		if (afterRedirect !== j) {
			j = afterRedirect - 1;
			continue;
		}
		const token = tokens[j]!;
		if (token.startsWith("-") && token !== "-") {
			afterOption = true;
			continue;
		}
		if (REDIS_DESTRUCTIVE_COMMANDS.has(token.toUpperCase())) {
			return block(`destructive data-store operation: redis-cli ${token.toUpperCase()} wipes Redis data`);
		}
		if (!afterOption) {
			if (isUnresolvable(token)) {
				return block(`redis-cli command ${JSON.stringify(token)} cannot be resolved statically`);
			}
			break;
		}
		afterOption = false;
	}
	return SAFE;
}
