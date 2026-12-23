/**
 * Detects destructive data-store operations run through command-line clients:
 * `redis-cli FLUSHALL` / `FLUSHDB`, and `DROP`, `TRUNCATE` and unrestricted
 * `DELETE` statements sent through `psql`, `mysql` and `sqlite3`.

 */

import {
	REDIS_DESTRUCTIVE_COMMANDS,
	SHELL_OPERATORS,
	SQL_CLIENTS,
	SQL_CLIENT_LAUNCHERS,
	SQL_STATEMENT_CLASSES,
	type SqlClientLauncher,
	type SqlClientSpec,
} from "../config";
import { isCommandPosition, isRunAsCommand } from "../cwd-tracking";
import { isShellOperator } from "../tokenizer";
import { isUnresolvable, readPayloadFile, segmentEnd } from "./remote-api";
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
		} else if (mysql && ch === "/" && next === "*" && text[i + 2] === "!") {
			i += 3;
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
	let end = segmentEnd(tokens, start);
	while (end < tokens.length && tokens[end] === "&" && REDIRECT_OPERATORS.has(tokens[end - 1]!)) {
		end = segmentEnd(tokens, end + 1);
	}
	return end;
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

function scanStartedCommands(
	tokens: readonly string[],
	j: number,
	end: number,
	spec: SqlClientLauncher,
	matched: number,
	operandsLeft: number,
	found: Set<number>,
	seen: Set<string>,
): void {
	if (j >= end || isShellOperator(tokens, j)) return;
	const state = `${j}:${matched}:${operandsLeft}`;
	if (seen.has(state)) return;
	seen.add(state);
	const token = tokens[j]!;
	if (token === "--") {
		if (matched === spec.subcommands.length && j + 1 < end && !isShellOperator(tokens, j + 1)) found.add(j + 1);
		return;
	}
	if (isLauncherOption(token)) {
		scanStartedCommands(tokens, j + 1, end, spec, matched, operandsLeft, found, seen);
		if (!token.includes("=")) scanStartedCommands(tokens, j + 2, end, spec, matched, operandsLeft, found, seen);
		return;
	}
	if (matched < spec.subcommands.length) {
		if (token !== spec.subcommands[matched]) return;
		scanStartedCommands(tokens, j + 1, end, spec, matched + 1, operandsLeft, found, seen);
		return;
	}
	if (operandsLeft > 0) {
		scanStartedCommands(tokens, j + 1, end, spec, matched, operandsLeft - 1, found, seen);
		return;
	}
	found.add(j);
}

function launcherSegmentEnd(tokens: readonly string[], start: number): number {
	let j = start;
	while (j < tokens.length && !isShellOperator(tokens, j)) j++;
	return j;
}

export function isStartedByLauncher(tokens: readonly string[], i: number): boolean {
	for (let k = i - 1; k >= 0; k--) {
		if (isShellOperator(tokens, k)) break;
		const specs = SQL_CLIENT_LAUNCHERS.get(tokens[k]!);
		if (specs === undefined || !isCommandPosition(tokens, k)) continue;
		const end = launcherSegmentEnd(tokens, k + 1);
		for (const spec of specs) {
			const found = new Set<number>();
			scanStartedCommands(tokens, k + 1, end, spec, 0, spec.operands, found, new Set());
			if (found.has(i)) return true;
		}
	}
	return false;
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
		if (REDIRECT_OPERATORS.has(token)) {
			j += tokens[j + 1] === "&" ? 2 : 1;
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
			const next = j + 1 < end ? tokens[j + 1] : undefined;
			const long = token.startsWith("--") || spec.singleDashLong;
			const consumed = long ? parseLongOption(token, next, spec, inputs, j) : parseShortCluster(token, next, spec, inputs, j);
			if (consumed) j++;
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
export function checkSqlClient(tokens: readonly string[], i: number, cwd: string): CheckResult {
	const client = tokens[i]!;
	const spec = SQL_CLIENTS[client];
	if (spec === undefined) return SAFE;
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
	const started = isRunAsCommand(tokens, i) || isStartedByLauncher(tokens, i);
	if (!hasSource && !inputs.informational && started && isPipedInto(tokens, i)) {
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
		const token = tokens[j]!;
		if (REDIRECT_OPERATORS.has(token) || token === "<") {
			j++;
			continue;
		}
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
