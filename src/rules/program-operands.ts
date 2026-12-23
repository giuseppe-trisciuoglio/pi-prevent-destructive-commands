/**
 * Classifies the program and pattern operands of text tools and interpreters
 * for the workdir boundary guard. These operands are code or regular
 * expressions, not filesystem paths, so a leading `/` (`awk '/x/'`,
 * `grep '/api/'`, `node -e "s.replace(/a/,'b')"`) must not be read as an
 * absolute path. Input-file operands and path-valued options (`-f progfile`,
 * `--file`, script files) are left unclassified, so they stay checked.
 */

import { SHELL_OPERATORS } from "../config";
import { isAttachedValue } from "../tokenizer";

/** Language of an inline program, used to extract its string literals. */
export type ProgramLanguage = "awk" | "js" | "python" | "ruby" | "perl";

export type ProgramLiteralCall = "write" | "read" | "shell" | "unknown";

export interface ProgramLiteral {
	value: string;
	call: ProgramLiteralCall;
}

export interface ProgramOperandClassification {
	/** Token indices holding regular-expression patterns or free text (never paths). */
	patternIndices: Set<number>;
	/** Token indices holding inline program text, with its language. */
	programIndices: Map<number, ProgramLanguage>;
}

interface ToolSpec {
	/** Short option letters that take a value (attached or as the next token). */
	shortValueLetters: string;
	/** Short option letters whose value is a pattern or program (not a path). */
	shortPatternLetters: string;
	/** Long options that take a separate value. */
	longValueOptions: ReadonlySet<string>;
	/** Long options whose value is a pattern or program (not a path). */
	longPatternOptions: ReadonlySet<string>;
	/** Short letters / long options that supply the program or pattern, so no positional one follows. */
	suppliesProgram: (flag: string) => boolean;
	/** Program language for an inline program; `undefined` for pattern tools. */
	language?: ProgramLanguage;
	/** Whether the first positional operand is the program/pattern when none was supplied by an option. */
	positionalProgram: boolean;
}

const GREP_SPEC: ToolSpec = {
	shortValueLetters: "efmABCdD",
	shortPatternLetters: "e",
	longValueOptions: new Set([
		"--regexp",
		"--file",
		"--max-count",
		"--after-context",
		"--before-context",
		"--context",
		"--directories",
		"--devices",
		"--include",
		"--exclude",
		"--exclude-dir",
		"--exclude-from",
		"--label",
		"--binary-files",
	]),
	longPatternOptions: new Set(["--regexp", "--label"]),
	suppliesProgram: (flag) => ["e", "f", "--regexp", "--file"].includes(flag),
	positionalProgram: true,
};

const RG_SPEC: ToolSpec = {
	shortValueLetters: "efgtTmABCjMErd",
	shortPatternLetters: "er",
	longValueOptions: new Set([
		"--regexp",
		"--file",
		"--glob",
		"--iglob",
		"--type",
		"--type-not",
		"--type-add",
		"--type-clear",
		"--max-count",
		"--after-context",
		"--before-context",
		"--context",
		"--threads",
		"--max-columns",
		"--max-depth",
		"--max-filesize",
		"--encoding",
		"--replace",
		"--sort",
		"--sortr",
		"--colors",
		"--pre",
		"--pre-glob",
		"--ignore-file",
		"--path-separator",
		"--engine",
		"--context-separator",
		"--field-match-separator",
		"--field-context-separator",
		"--color",
		"--hyperlink-format",
		"--dfa-size-limit",
		"--regex-size-limit",
		"--hostname-bin",
		"--generate",
	]),
	longPatternOptions: new Set(["--regexp", "--replace", "--context-separator"]),
	// With `--files` / `--type-list` rg takes no pattern: every positional is a path.
	suppliesProgram: (flag) => ["e", "f", "--regexp", "--file", "--files", "--type-list", "--help"].includes(flag),
	positionalProgram: true,
};

const AG_SPEC: ToolSpec = {
	shortValueLetters: "ABCGgmp",
	shortPatternLetters: "Gg",
	longValueOptions: new Set([
		"--after",
		"--before",
		"--context",
		"--file-search-regex",
		"--ignore",
		"--ignore-dir",
		"--max-count",
		"--path-to-ignore",
		"--depth",
		"--pager",
	]),
	longPatternOptions: new Set(["--file-search-regex", "--ignore", "--ignore-dir"]),
	// `-g PATTERN` lists files matching PATTERN: no positional pattern follows.
	// (`-G` only filters the files searched for the positional pattern.)
	suppliesProgram: (flag) => flag === "g",
	positionalProgram: true,
};

const AWK_SPEC: ToolSpec = {
	shortValueLetters: "fvFeEil",
	shortPatternLetters: "Fe",
	longValueOptions: new Set(["--file", "--assign", "--field-separator", "--source", "--exec", "--include", "--load"]),
	longPatternOptions: new Set(["--field-separator", "--source"]),
	suppliesProgram: (flag) => ["f", "e", "E", "--file", "--source", "--exec"].includes(flag),
	language: "awk",
	positionalProgram: true,
};

/** Interpreters whose `-e`-style option carries inline program text. */
function interpreterSpec(language: ProgramLanguage, valueLetters: string, programLetters: string, longValue: string[], longProgram: string[]): ToolSpec {
	return {
		shortValueLetters: valueLetters,
		shortPatternLetters: programLetters,
		longValueOptions: new Set(longValue),
		longPatternOptions: new Set(longProgram),
		suppliesProgram: () => false,
		language,
		positionalProgram: false,
	};
}

const NODE_SPEC = interpreterSpec(
	"js",
	"eprC",
	"ep",
	[
		"--eval", "--print", "--require", "--import", "--input-type", "--conditions", "--loader", "--experimental-loader",
		"--env-file", "--max-old-space-size", "--max-semi-space-size", "--stack-size", "--stack-trace-limit",
		"--title", "--inspect-port", "--max-http-header-size", "--watch-path", "--experimental-default-type",
		"--disable-warning", "--redirect-warnings", "--openssl-config", "--icu-data-dir", "--dns-result-order",
		"--unhandled-rejections", "--heapsnapshot-signal", "--diagnostic-dir", "--report-dir", "--report-signal",
		"--secure-heap", "--secure-heap-min", "--test-reporter", "--test-name-pattern", "--cpu-prof-dir", "--heap-prof-dir",
	],
	["--eval", "--print"],
);
const PYTHON_SPEC = interpreterSpec("python", "cmWX", "c", [], []);
const RUBY_SPEC = interpreterSpec("ruby", "erICFE", "e", [], []);
const PERL_SPEC = interpreterSpec("perl", "eEIMmxFiC0ldD", "eE", [], []);

/** Value-taking letters that consume the rest of the cluster but may be empty (optional value). */
const OPTIONAL_ATTACHED_LETTERS: Record<string, string> = { perl: "iFlx0CdD" };

/** perl `-l[octal]` / `-0[octal|xHEX]`: the optional value is digits only, the cluster goes on (`-lne`). */
const PERL_NUMERIC_VALUE: Record<string, RegExp> = { l: /^[0-7]*/, "0": /^(?:x[0-9a-fA-F]*|[0-7]*)/ };

/** `deno eval` options that take a separate value token (the value stays unclassified, so it is checked). */
const DENO_VALUE_OPTIONS = new Set([
	"--ext", "--import-map", "-c", "--config", "--location", "--cert", "--seed", "--log-level", "-L",
	"--v8-flags", "--lock", "--env-file", "--tsconfig", "--node-modules-dir", "--conditions", "--preload",
	"--import",
]);

/** `deno eval` options known to take no separate value. */
const DENO_BOOLEAN_OPTIONS = new Set([
	"-q", "--quiet", "-A", "--allow-all", "-p", "--print", "-T", "--ts", "--no-check", "--no-remote", "--no-npm",
	"--no-config", "--no-lock", "--cached-only", "--frozen", "--unstable", "--env", "--no-prompt",
	// Optional values are attached with `=`, so these never take a separate value token.
	"--check", "--reload", "-r", "--watch", "--watch-hmr", "--no-clear-screen", "--inspect", "--inspect-brk", "--inspect-wait",
	"--unsafely-ignore-certificate-errors", "--lock-write", "--no-terminal-colors", "--no-code-cache", "--sloppy-imports",
	"--vendor", "--no-vendor", "--check-js", "--no-npm-install", "--prefer-offline",
]);

/** `deno eval` options whose value is optional and attached with `=`; a following path-like token is checked. */
const DENO_OPTIONAL_VALUE_OPTIONS = new Set([
	"--check", "--reload", "-r", "--watch", "--watch-hmr", "--inspect", "--inspect-brk", "--inspect-wait",
	"--unsafely-ignore-certificate-errors",
]);

/** A token that looks like a filesystem path rather than program text. */
const PATH_LIKE = /^(?:\/|~|\.\.(?:\/|$))|\/\.\.(?:\/|$)/;

function isKnownDenoBoolean(option: string): boolean {
	return DENO_BOOLEAN_OPTIONS.has(option) || /^--(?:allow|deny|unstable)-[a-z-]+$/.test(option);
}

/**
 * Index of the first operand after the deno options starting at `j`, or `-1`
 * when an option is not recognised (its value could be the next token).
 */
function skipDenoOptions(tokens: readonly string[], j: number): number {
	while (j < tokens.length && tokens[j]!.startsWith("-") && !SHELL_OPERATORS.has(tokens[j]!)) {
		const token = tokens[j]!;
		// `--` ends the options: the next token is the program.
		if (token === "--") return j + 1;
		const eq = token.indexOf("=");
		const option = eq > 0 ? token.slice(0, eq) : token;
		if (!DENO_VALUE_OPTIONS.has(option) && !isKnownDenoBoolean(option)) return -1;
		// The tokenizer splits `--opt='v'` into `--opt=` and `v`: `v` is the value.
		if (eq > 0 && eq === token.length - 1) {
			if (j + 1 < tokens.length && !tokens[j + 1]!.startsWith("-")) j++;
		}
		else if (eq < 0 && DENO_VALUE_OPTIONS.has(option)) j++;
		// An optional-value option may be followed by a path-like token: consume it as its value, so
		// it stays unclassified and is checked as a path (`deno eval --check /etc/passwd`).
		else if (eq < 0 && DENO_OPTIONAL_VALUE_OPTIONS.has(option) && j + 1 < tokens.length && PATH_LIKE.test(tokens[j + 1]!)) j++;
		j++;
	}
	return j;
}

function specFor(command: string): { spec: ToolSpec; name: string } | null {
	if (command === "grep" || command === "egrep" || command === "fgrep") return { spec: GREP_SPEC, name: "grep" };
	if (command === "rg") return { spec: RG_SPEC, name: "rg" };
	if (command === "ag") return { spec: AG_SPEC, name: "ag" };
	if (command === "awk" || command === "gawk" || command === "mawk" || command === "nawk") return { spec: AWK_SPEC, name: "awk" };
	if (command === "node" || command === "nodejs" || command === "bun") return { spec: NODE_SPEC, name: "node" };
	if (/^python[0-9.]*$/.test(command)) return { spec: PYTHON_SPEC, name: "python" };
	if (command === "ruby") return { spec: RUBY_SPEC, name: "ruby" };
	if (command === "perl") return { spec: PERL_SPEC, name: "perl" };
	return null;
}

/**
 * Classifies the operands of the simple command starting at `tokens[index]`.
 * Returns `null` when the command is not a known text tool or interpreter.
 */
export function classifyProgramOperands(tokens: readonly string[], index: number): ProgramOperandClassification | null {
	const consume = classifyOperands(tokens, index, true);
	if (consume === null) return null;
	const keep = classifyOperands(tokens, index, false)!;
	// An operand is exempt only when both readings of an ambiguous split `--opt=` agree on it.
	const patternIndices = new Set([...consume.patternIndices].filter((index) => keep.patternIndices.has(index)));
	const programIndices = new Map([...consume.programIndices].filter(([index, language]) => keep.programIndices.get(index) === language));
	return { patternIndices, programIndices };
}

export function interpreterLanguage(command: string): ProgramLanguage | null {
	return specFor(command)?.spec.language ?? null;
}

const INTERPRETER_PROGRAM_LETTERS: Record<string, string> = { node: "ep", python: "cm" };

export function interpreterProgramInput(command: string, args: readonly string[]): "stdin" | "other" | "unknown" | null {
	const found = specFor(command);
	if (found === null || (found.spec.language !== "js" && found.spec.language !== "python")) return null;
	const { spec, name } = found;
	const programLetters = INTERPRETER_PROGRAM_LETTERS[name] ?? "";
	let optionsEnded = false;
	let i = 0;
	while (i < args.length) {
		const token = args[i]!;
		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			i++;
			continue;
		}
		if (!optionsEnded && token.startsWith("--")) {
			const eq = token.indexOf("=");
			const option = eq > 0 ? token.slice(0, eq) : token;
			if (spec.longPatternOptions.has(option)) return "other";
			if (spec.longValueOptions.has(option)) {
				if (eq > 0) {
					i++;
					continue;
				}
				if (i + 1 >= args.length) return "unknown";
				i += 2;
				continue;
			}
			return "unknown";
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			const letters = token.slice(1);
			let consumesNext = false;
			for (let k = 0; k < letters.length; k++) {
				const letter = letters[k]!;
				if (programLetters.includes(letter)) return "other";
				if (spec.shortValueLetters.includes(letter)) {
					consumesNext = letters.slice(k + 1) === "";
					break;
				}
			}
			if (consumesNext && i + 1 >= args.length) return "unknown";
			i += consumesNext ? 2 : 1;
			continue;
		}
		if (token === "-") return "stdin";
		return "other";
	}
	return "stdin";
}

export function isClassifiedToolCommand(command: string): boolean {
	return specFor(command) !== null;
}

function classifyOperands(tokens: readonly string[], index: number, consumeSplitValue: boolean): ProgramOperandClassification | null {
	const command = tokens[index]!;
	const patternIndices = new Set<number>();
	const programIndices = new Map<number, ProgramLanguage>();

	// `deno eval "code"`: the operand after `eval` is a JS program.
	if (command === "deno") {
		let j = skipDenoOptions(tokens, index + 1);
		if (j >= 0 && tokens[j] === "eval") {
			j = skipDenoOptions(tokens, j + 1);
			// Unrecognised option: classify nothing, every token gets the generic analysis.
			if (j < 0) return { patternIndices, programIndices };
			if (j < tokens.length && tokens[j] && !SHELL_OPERATORS.has(tokens[j]!)) programIndices.set(j, "js");
			return { patternIndices, programIndices };
		}
		return null;
	}

	const found = specFor(command);
	if (found === null) return null;
	const { spec, name } = found;
	const optionalAttached = OPTIONAL_ATTACHED_LETTERS[name] ?? "";

	const mark = (j: number) => {
		if (spec.language !== undefined) programIndices.set(j, spec.language);
		else patternIndices.add(j);
	};
	const markPattern = (j: number, letterOrOption: string) => {
		// awk -F and grep/rg/ag patterns are regexes; interpreter -e and awk -e/--source are programs.
		if (spec.language === undefined || letterOrOption === "F" || letterOrOption === "--field-separator") {
			patternIndices.add(j);
		} else {
			programIndices.set(j, spec.language);
		}
	};

	let supplied = false;
	let positionalDone = !spec.positionalProgram;
	let optionsEnded = false;

	for (let j = index + 1; j < tokens.length; j++) {
		const token = tokens[j];
		if (!token || SHELL_OPERATORS.has(token)) break;

		if (!optionsEnded && token === "--") {
			optionsEnded = true;
			continue;
		}
		if (!optionsEnded && token.startsWith("--")) {
			const eq = token.indexOf("=");
			const option = eq > 0 ? token.slice(0, eq) : token;
			if (spec.suppliesProgram(option)) supplied = true;
			const nextToken = j + 1 < tokens.length ? tokens[j + 1]! : undefined;
			if (eq > 0 && eq === token.length - 1 && name === "node" && spec.longPatternOptions.has(option)) {
				// `--eval='code'` is split into `--eval=` and `code`: the next token is the program.
				// A path-like next token (`--eval= /etc/passwd`) may be a script file after an empty value:
				// it stays unclassified, so it is checked as a path.
				if (nextToken !== undefined && nextToken !== "" && !nextToken.startsWith("-") && !PATH_LIKE.test(nextToken) && !SHELL_OPERATORS.has(nextToken)) {
					programIndices.set(j + 1, "js");
					j++;
				}
				continue;
			}
			if (eq > 0 && eq === token.length - 1 && spec.longValueOptions.has(option) && nextToken !== undefined) {
				// The tokenizer splits `--include='*.ts'` into `--include=` and `*.ts`: the next token is
				// the value. It is left unclassified (still checked as a path), since `--regexp= /x`
				// cannot be told apart from it (`rg --color= foo /etc` has an empty value). Both readings are
				// classified (consumed as the value, or left as an operand) and only operands exempt in both
				// are skipped. An option-like next token is consumed only in the first reading.
				// A quoted value written attached (`--include='*.ts'`) is unambiguous: always the value.
				if (consumeSplitValue || isAttachedValue(tokens, j + 1)) j++;
				continue;
			}
			if (eq > 0) {
				if (spec.longPatternOptions.has(option)) markPattern(j, option);
				continue;
			}
			if (spec.longValueOptions.has(option) && j + 1 < tokens.length) {
				// node: an option-like next token is not the value (`--print -e CODE`, `--loader -e CODE`).
				if (name === "node" && /^-./.test(tokens[j + 1]!)) continue;
				if (spec.longPatternOptions.has(option)) markPattern(j + 1, option);
				j++;
			}
			continue;
		}
		if (!optionsEnded && token.startsWith("-") && token !== "-") {
			const letters = token.slice(1);
			for (let k = 0; k < letters.length; k++) {
				const letter = letters[k]!;
				if (!spec.shortValueLetters.includes(letter)) continue;
				const numeric = name === "perl" ? PERL_NUMERIC_VALUE[letter] : undefined;
				if (numeric !== undefined) {
					k += numeric.exec(letters.slice(k + 1))![0].length;
					continue;
				}
				// node: `-pe CODE` / `-ep CODE`: the program is the value of the last of `e`/`p`.
				if (name === "node" && "ep".includes(letter) && k + 1 < letters.length && "ep".includes(letters[k + 1]!)) continue;
				if (spec.suppliesProgram(letter)) supplied = true;
				const attached = letters.slice(k + 1);
				if (attached === "") {
					// node `-p -e CODE`: `-p` takes an optional script, an option is not it.
					if (name === "node" && letter === "p" && j + 1 < tokens.length && /^-./.test(tokens[j + 1]!)) break;
					if (!optionalAttached.includes(letter) && j + 1 < tokens.length) {
						if (spec.shortPatternLetters.includes(letter)) markPattern(j + 1, letter);
						j++;
					}
				} else if (spec.shortPatternLetters.includes(letter)) {
					markPattern(j, letter);
				}
				break;
			}
			// python: `-c`/`-m` end the interpreter's own options.
			if (name === "python" && /[cm]/.test(letters)) break;
			continue;
		}

		if (!positionalDone && !supplied) {
			mark(j);
			positionalDone = true;
			continue;
		}
		positionalDone = true;
		// Interpreters: the first positional is a script file, the rest are its arguments.
		if (spec.language !== undefined && spec.language !== "awk") break;
	}

	return { patternIndices, programIndices };
}

/** Quote characters that open string literals in each language. */
const LITERAL_QUOTES: Record<ProgramLanguage, string> = {
	awk: '"',
	js: "'\"`",
	python: "'\"",
	ruby: "'\"`",
	perl: "'\"`",
};

/** Quote-like string operators: perl `q(...)`/`qq{...}`/`qw[...]`/`qx<...>`, ruby `%q(...)`/`%w[...]`/`%(...)`. */
const QUOTE_LIKE: Partial<Record<ProgramLanguage, RegExp>> = {
	perl: /q[qwx]?\s*([^\w\s])/y,
	ruby: /%[qQwWiIx]?([^\w\s=])/y,
};

const CLOSING_BRACKET: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

/** Scans a quote-like body opened by `open` at `start`; `null` when it is unterminated. */
function scanQuoteLike(program: string, start: number, open: string): { value: string; end: number } | null {
	const close = CLOSING_BRACKET[open] ?? open;
	let depth = 1;
	let value = "";
	for (let j = start; j < program.length; j++) {
		const character = program[j]!;
		if (character === "\\" && j + 1 < program.length) {
			value += program[j + 1];
			j++;
			continue;
		}
		if (character === close) {
			depth--;
			if (depth === 0) return { value, end: j + 1 };
		} else if (character === open) {
			depth++;
		}
		value += character;
	}
	return null;
}

/** A literal made only of slashes/whitespace (a separator such as `split(s, "/")`). */
const SLASH_ONLY = /^[\s/]*$/;

/** Filesystem calls whose argument is a path even when it is just `/`. */
const FS_CALL = /\b(?:rm|rmSync|rmdir|rmdirSync|rmtree|rm_rf|rm_r|unlink|unlinkSync|listdir|readdir|readdirSync|scandir|walk|open|opendir|chdir|chmod|chown|remove|removedirs|truncate|writeFile|writeFileSync|readFile|readFileSync|glob|Dir|File\.\w+|FileUtils\.\w+|os\.\w+|shutil\.\w+)\s*\(?\s*$/;

/** Calls whose first string argument is a regular expression, not a path. */
/**
 * Text ending in a string concatenation operator (`+`, `+=`; perl `.`, `.=`): a literal after it is
 * the tail of a path built at runtime. A literal *before* `+` (`'/etc/' + n`) is a real prefix and
 * `os.path.join(d, '/x')` restarts at `/x`, so neither is treated as a fragment. The left operand must
 * not itself end in a quote: `'' + '/etc/x'` is a static absolute path.
 */
const CONCAT_OPERATOR: Record<ProgramLanguage, RegExp> = {
	awk: /(?!)/,
	js: /[^\s'"`+]\s*\+=?\s*$/,
	python: /[^\s'"+]\s*\+=?\s*$/,
	ruby: /[^\s'"`+]\s*\+=?\s*$/,
	perl: /[^\s'"`+.]\s*[+.]=?\s*$/,
};

const REGEX_CALL = /(?:\bre\.(?:sub|subn|match|fullmatch|search|compile|findall|finditer|split)|\bRegExp|\bRegexp\.new)\s*\(\s*$/;

const PRINT_CALL = /\bconsole\.(?:debug|error|info|log|warn)\s*\(\s*$/;

interface ProgramCallFrame {
	name: string | null;
	nameStart: number;
	open: number;
	argIndex: number;
	argStart: number;
	kind: "call" | "group" | "collection";
	closeChar: string;
	close?: number | null;
	arguments?: string[] | null;
}

function identifierBefore(program: string, index: number): { name: string; start: number } | null {
	let k = index - 1;
	while (k >= 0 && /\s/.test(program[k]!)) k--;
	const end = k + 1;
	while (k >= 0 && /[A-Za-z0-9_$]/.test(program[k]!)) k--;
	if (k + 1 === end) return null;
	return { name: program.slice(k + 1, end), start: k + 1 };
}

function updateProgramCallStack(program: string, index: number, stack: ProgramCallFrame[]): void {
	const character = program[index]!;
	if (character === "(" || character === "[" || character === "{") {
		const callee = character === "(" ? identifierBefore(program, index) : null;
		stack.push({
			name: callee?.name ?? null,
			nameStart: callee?.start ?? index,
			open: index,
			argIndex: 0,
			argStart: index + 1,
			kind: callee !== null ? "call" : character === "(" ? "group" : "collection",
			closeChar: character === "(" ? ")" : character === "[" ? "]" : "}",
		});
		return;
	}
	if (character === ")" || character === "]" || character === "}") {
		for (let k = stack.length - 1; k >= 0; k--) {
			if (stack[k]!.closeChar === character) {
				stack.length = k;
				return;
			}
		}
		return;
	}
	if (character === ",") {
		const top = stack[stack.length - 1];
		if (top !== undefined && top.kind === "call") {
			top.argIndex++;
			top.argStart = index + 1;
		}
	}
}

function callArgumentsAt(program: string, open: number, language: "js" | "python"): { args: string[]; close: number } | null {
	const args: string[] = [];
	let start = open + 1;
	let depth = 0;
	let i = open + 1;
	while (i < program.length) {
		const character = program[i]!;
		if (character === "'" || character === '"' || (language === "js" && character === "`")) {
			const end = skipProgramString(program, i, language);
			if (end === null) return null;
			i = end;
			continue;
		}
		if (language === "python" && character === "#") {
			while (i < program.length && program[i] !== "\n") i++;
			continue;
		}
		if (language === "js" && character === "/" && program[i + 1] === "/") {
			while (i < program.length && program[i] !== "\n") i++;
			continue;
		}
		if (language === "js" && character === "/" && program[i + 1] === "*") {
			const close = program.indexOf("*/", i + 2);
			if (close < 0) return null;
			i = close + 2;
			continue;
		}
		if (character === "(" || character === "[" || character === "{") {
			depth++;
			i++;
			continue;
		}
		if (character === ")") {
			if (depth === 0) {
				args.push(program.slice(start, i));
				return { args, close: i };
			}
			depth--;
			i++;
			continue;
		}
		if (character === "]" || character === "}") {
			if (depth > 0) depth--;
			i++;
			continue;
		}
		if (character === "," && depth === 0) {
			args.push(program.slice(start, i));
			start = i + 1;
		}
		i++;
	}
	return null;
}

function frameArguments(program: string, frame: ProgramCallFrame, language: "js" | "python"): string[] | null {
	if (frame.arguments === undefined) {
		const parsed = callArgumentsAt(program, frame.open, language);
		frame.close = parsed?.close ?? null;
		frame.arguments = parsed?.args ?? null;
	}
	return frame.arguments ?? null;
}

interface CalleeContext {
	dotted: boolean;
	receiver: string;
	text: string;
}

function calleeContext(program: string, frame: ProgramCallFrame): CalleeContext {
	let k = frame.nameStart - 1;
	while (k >= 0 && /\s/.test(program[k]!)) k--;
	const dotted = k >= 0 && program[k] === ".";
	if (!dotted) return { dotted, receiver: "", text: "" };
	const text = program.slice(Math.max(0, frame.nameStart - 160), frame.nameStart);
	let r = k - 1;
	while (r >= 0 && /\s/.test(program[r]!)) r--;
	const end = r + 1;
	while (r >= 0 && /[A-Za-z0-9_$]/.test(program[r]!)) r--;
	return { dotted, receiver: r + 1 < end ? program.slice(r + 1, end) : "", text };
}

function simpleQuotedString(text: string): string | null {
	const match = /^([rRbBuUfF]{0,2})(['"])([\s\S]*)\2$/.exec(text.trim());
	if (match === null || match[3]!.includes("\\")) return null;
	return match[3]!;
}

function stripQuotedText(text: string, language: "js" | "python"): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const character = text[i]!;
		if (character === "'" || character === '"' || (language === "js" && character === "`")) {
			const end = skipProgramString(text, i, language);
			if (end === null) return out;
			out += " ";
			i = end;
			continue;
		}
		out += character;
		i++;
	}
	return out;
}

const JS_WRITE_PATH_ARGS: ReadonlyMap<string, readonly number[]> = new Map([
	["rm", [0]], ["rmSync", [0]], ["rmdir", [0]], ["rmdirSync", [0]],
	["unlink", [0]], ["unlinkSync", [0]], ["truncate", [0]], ["truncateSync", [0]],
	["mkdir", [0]], ["mkdirSync", [0]], ["chmod", [0]], ["chmodSync", [0]],
	["lchmod", [0]], ["lchmodSync", [0]], ["chown", [0]], ["chownSync", [0]],
	["lchown", [0]], ["lchownSync", [0]], ["utimes", [0]], ["utimesSync", [0]],
	["lutimes", [0]], ["lutimesSync", [0]], ["writeFile", [0]], ["writeFileSync", [0]],
	["appendFile", [0]], ["appendFileSync", [0]], ["createWriteStream", [0]],
	["rename", [0, 1]], ["renameSync", [0, 1]], ["copyFile", [1]], ["copyFileSync", [1]],
	["cp", [1]], ["cpSync", [1]], ["link", [1]], ["linkSync", [1]], ["symlink", [1]], ["symlinkSync", [1]],
]);

const JS_READ_NAMES: ReadonlySet<string> = new Set([
	"readFile", "readFileSync", "readdir", "readdirSync", "stat", "statSync", "lstat", "lstatSync",
	"exists", "existsSync", "access", "accessSync", "realpath", "realpathSync", "readlink", "readlinkSync",
	"opendir", "opendirSync", "glob", "globSync", "createReadStream", "statfs", "statfsSync",
]);

const PY_SUBPROCESS_NAMES: ReadonlySet<string> = new Set([
	"run", "call", "check_call", "check_output", "Popen", "getstatusoutput", "getoutput",
]);

const PY_OS_WRITE_PATH_ARGS: ReadonlyMap<string, readonly number[]> = new Map([
	["remove", [0]], ["unlink", [0]], ["rmdir", [0]], ["truncate", [0]],
	["mkdir", [0]], ["makedirs", [0]], ["chmod", [0]], ["chown", [0]], ["lchmod", [0]], ["lchown", [0]],
	["utime", [0]], ["rename", [0, 1]], ["renames", [0, 1]], ["replace", [0, 1]], ["link", [1]], ["symlink", [1]],
]);

const PY_SHUTIL_WRITE_PATH_ARGS: ReadonlyMap<string, readonly number[]> = new Map([
	["rmtree", [0]], ["move", [0, 1]], ["copy", [1]], ["copy2", [1]], ["copyfile", [1]],
	["copytree", [1]], ["copymode", [1]], ["copystat", [1]], ["chown", [0]],
]);

const PY_PATH_PRESERVING: ReadonlySet<string> = new Set([
	"join", "abspath", "realpath", "normpath", "dirname", "basename", "expanduser", "expandvars", "relpath",
]);

const JS_PATH_PRESERVING: ReadonlySet<string> = new Set(["join", "resolve", "normalize", "dirname", "basename"]);

const PY_PATHLIB_WRITE_METHODS: ReadonlySet<string> = new Set([
	"unlink", "rmdir", "write_text", "write_bytes", "touch", "mkdir", "rename", "replace", "chmod", "lchmod",
	"symlink_to", "hardlink_to", "link_to",
]);

const PY_PATHLIB_READ_METHODS: ReadonlySet<string> = new Set([
	"read_text", "read_bytes", "exists", "is_dir", "is_file", "is_symlink", "is_block_device", "is_char_device",
	"is_fifo", "is_socket", "is_mount", "stat", "lstat", "readlink", "iterdir", "glob", "rglob", "samefile",
	"owner", "group", "is_absolute", "is_relative_to",
]);

const PY_PATHLIB_BUILDER_METHODS: ReadonlySet<string> = new Set([
	"resolve", "absolute", "expanduser", "with_name", "with_suffix", "with_stem", "joinpath", "relative_to",
	"as_posix", "as_uri",
]);

function openModeKind(modeText: string | undefined, language: "js" | "python"): ProgramLiteralCall {
	if (modeText === undefined) return language === "python" ? "read" : "unknown";
	const trimmed = modeText.trim();
	const value = simpleQuotedString(trimmed);
	if (value !== null) return /[wax+]/i.test(value) ? "write" : "read";
	if (/\bO_WRONLY\b|\bO_RDWR\b|\bO_CREAT\b|\bO_TRUNC\b|\bO_APPEND\b/.test(trimmed)) return "write";
	if (/\bO_RDONLY\b/.test(trimmed)) return "read";
	return "unknown";
}

function modeArgument(args: readonly string[], positionalIndex: number): string | undefined {
	for (const arg of args) {
		const match = /^mode\s*=\s*([\s\S]*)$/.exec(arg.trim());
		if (match !== null) return match[1];
	}
	const positional = args[positionalIndex];
	if (positional === undefined) return undefined;
	const trimmed = positional.trim();
	if (/^[A-Za-z_]\w*\s*=/.test(trimmed)) return undefined;
	return trimmed;
}

function pythonSubprocessShell(args: readonly string[] | null, language: "js" | "python"): boolean {
	if (args === null) return false;
	return args.some((arg) => /\bshell\s*=\s*True\b/.test(stripQuotedText(arg, language)));
}

function isChildProcessContext(context: CalleeContext): boolean {
	if (/child_process|child-process|childProcess/.test(context.text)) return true;
	return /^(?:cp|proc|child|childProcess|child_process|sh|shell)$/.test(context.receiver);
}

function jsFrameKind(name: string, context: CalleeContext, frame: ProgramCallFrame, args: readonly string[] | null): ProgramLiteralCall | "preserve" {
	if (name === "execSync" || name === "exec") {
		if (!context.dotted || isChildProcessContext(context)) return "shell";
	}
	if (name === "open" || name === "openSync") {
		if (frame.argIndex !== 0 || args === null) return "unknown";
		return openModeKind(args[1], "js");
	}
	const writeArgs = JS_WRITE_PATH_ARGS.get(name);
	if (writeArgs !== undefined) return writeArgs.includes(frame.argIndex) ? "write" : "unknown";
	if (JS_READ_NAMES.has(name)) return frame.argIndex === 0 ? "read" : "unknown";
	if (JS_PATH_PRESERVING.has(name)) {
		if (!context.dotted || context.receiver === "path" || context.receiver === "p" || context.receiver === "posix" || /\.(?:path|posix)\s*\.\s*$/.test(context.text) || /require\s*\(\s*['"](?:node:)?path['"]\s*\)\s*\.\s*$/.test(context.text)) return "preserve";
	}
	return "unknown";
}

function pythonOpenKind(frame: ProgramCallFrame, args: readonly string[] | null, language: "js" | "python", positionalModeIndex: number): ProgramLiteralCall {
	if (args === null) return "unknown";
	const current = args[frame.argIndex]?.trim() ?? "";
	const keyword = /^([A-Za-z_]\w*)\s*=/.exec(current);
	if (keyword !== null && keyword[1] !== "file") return "unknown";
	if (keyword === null && frame.argIndex !== 0) return "unknown";
	return openModeKind(modeArgument(args, positionalModeIndex), language);
}

function skipSpacesForward(text: string, start: number): number {
	let i = start;
	while (i < text.length && /\s/.test(text[i]!)) i++;
	return i;
}

function pathlibChainKind(program: string, start: number, language: "js" | "python"): ProgramLiteralCall | "preserve" {
	let i = skipSpacesForward(program, start);
	let guard = 0;
	while (guard++ < 32 && i < program.length) {
		const character = program[i]!;
		if (character === ".") {
			i = skipSpacesForward(program, i + 1);
			const nameStart = i;
			while (i < program.length && /[A-Za-z0-9_]/.test(program[i]!)) i++;
			const name = program.slice(nameStart, i);
			if (name === "") return "unknown";
			const p = skipSpacesForward(program, i);
			const call = p < program.length && program[p] === "(" ? callArgumentsAt(program, p, language) : null;
			if (PY_PATHLIB_WRITE_METHODS.has(name)) return "write";
			if (PY_PATHLIB_READ_METHODS.has(name)) return "read";
			if (name === "open") {
				if (call === null) return "unknown";
				return openModeKind(modeArgument(call.args, 0), language);
			}
			if (PY_PATHLIB_BUILDER_METHODS.has(name)) {
				if (p < program.length && program[p] === "(") {
					if (call === null) return "unknown";
					i = call.close + 1;
				} else {
					i = p;
				}
				continue;
			}
			return "unknown";
		}
		if (character === "/") {
			i = skipSpacesForward(program, i + 1);
			if (i < program.length && (program[i] === "'" || program[i] === '"' || program[i] === "`")) {
				const end = skipProgramString(program, i, language);
				if (end === null) return "unknown";
				i = end;
			} else {
				while (i < program.length && !/[\s)./]/.test(program[i]!)) i++;
			}
			continue;
		}
		if (character === ")" || character === "(" || character === "]") {
			i++;
			continue;
		}
		return "preserve";
	}
	return "preserve";
}

function pathlibPathKind(frame: ProgramCallFrame, program: string, language: "js" | "python"): ProgramLiteralCall | "preserve" {
	if (frameArguments(program, frame, language) === null || frame.close === null || frame.close === undefined) return "unknown";
	return pathlibChainKind(program, frame.close + 1, language);
}

function pathlibReceiverContext(context: CalleeContext): boolean {
	return context.dotted && /(?:Path|PurePath|PosixPath|WindowsPath|PurePosixPath|PureWindowsPath)\s*\([^()]*\)\s*\.\s*$/.test(context.text);
}

function pythonFrameKind(name: string, context: CalleeContext, frame: ProgramCallFrame, program: string, language: "js" | "python", args: readonly string[] | null): ProgramLiteralCall | "preserve" {
	if (pathlibReceiverContext(context) && ["rename", "replace", "symlink_to", "hardlink_to", "link_to"].includes(name) && frame.argIndex === 0) return "write";
	if (name === "system" || name === "popen") {
		if (!context.dotted || context.receiver === "os" || context.receiver === "posix") return "shell";
	}
	if (name === "create_subprocess_shell") return "shell";
	if (PY_SUBPROCESS_NAMES.has(name)) {
		const subprocessContext = context.receiver === "subprocess" || /\bsubprocess\b/.test(context.text);
		if ((!context.dotted || subprocessContext) && pythonSubprocessShell(args, language)) {
			const current = args !== null ? (args[frame.argIndex]?.trim() ?? "") : "";
			const keyword = /^([A-Za-z_]\w*)\s*=/.exec(current);
			if (keyword === null || keyword[1] === "args" || keyword[1] === "command" || keyword[1] === "cmd") return "shell";
		}
	}
	if (name === "Path" || name === "PurePath" || name === "PosixPath" || name === "WindowsPath" || name === "PurePosixPath" || name === "PureWindowsPath") {
		if (!context.dotted || context.receiver === "pathlib") return pathlibPathKind(frame, program, language);
		return "unknown";
	}
	if (name === "open") {
		if (context.receiver === "os") {
			if (frame.argIndex !== 0 || args === null) return "unknown";
			return openModeKind(args[1], "python");
		}
		if (!context.dotted || context.receiver === "io" || context.receiver === "builtins") {
			return pythonOpenKind(frame, args, language, 1);
		}
		return "unknown";
	}
	const osContext = !context.dotted || context.receiver === "os" || context.receiver === "posix" || context.receiver === "nt";
	if (osContext) {
		const writeArgs = PY_OS_WRITE_PATH_ARGS.get(name);
		if (writeArgs !== undefined) return writeArgs.includes(frame.argIndex) ? "write" : "unknown";
	}
	const shutilContext = !context.dotted || context.receiver === "shutil";
	if (shutilContext) {
		const writeArgs = PY_SHUTIL_WRITE_PATH_ARGS.get(name);
		if (writeArgs !== undefined) return writeArgs.includes(frame.argIndex) ? "write" : "unknown";
	}
	if (PY_PATH_PRESERVING.has(name)) {
		if (context.receiver === "path" || context.receiver === "posixpath" || context.receiver === "ntpath" || !context.dotted) return "preserve";
	}
	if (osContext && ["listdir", "scandir", "stat", "lstat", "access", "readlink", "walk", "getsize"].includes(name)) return frame.argIndex === 0 ? "read" : "unknown";
	return "unknown";
}

function classifyLiteralCall(program: string, stack: readonly ProgramCallFrame[], language: "js" | "python", literalStart: number): ProgramLiteralCall {
	let checkedPrefix = false;
	for (let index = stack.length - 1; index >= 0; index--) {
		const frame = stack[index]!;
		if (frame.kind === "collection") return "unknown";
		if (frame.kind === "group" || frame.name === null) continue;
		if (!checkedPrefix) {
			checkedPrefix = true;
			const prefix = program.slice(frame.argStart, literalStart);
			if (!/^[\s(]*(?:(?:[A-Za-z_$][\w$]*)\s*=\s*)?$/.test(prefix)) return "unknown";
		}
		const context = calleeContext(program, frame);
		const args = frameArguments(program, frame, language);
		const kind = language === "js"
			? jsFrameKind(frame.name, context, frame, args)
			: pythonFrameKind(frame.name, context, frame, program, language, args);
		if (kind === "preserve") continue;
		return kind;
	}
	return "unknown";
}

const JS_REGEX_PREFIX_WORDS: ReadonlySet<string> = new Set([
	"return", "typeof", "case", "in", "of", "delete", "void", "new", "do", "else", "yield", "await", "throw",
]);

function jsRegexCanStart(program: string, index: number): boolean {
	let k = index - 1;
	while (k >= 0 && /\s/.test(program[k]!)) k--;
	if (k < 0) return true;
	const character = program[k]!;
	if ("([{,;:=!?&|+-*%^~<>/".includes(character)) return true;
	if (/[A-Za-z_$]/.test(character)) {
		let start = k;
		while (start >= 0 && /[A-Za-z0-9_$]/.test(program[start]!)) start--;
		return JS_REGEX_PREFIX_WORDS.has(program.slice(start + 1, k + 1));
	}
	return false;
}

function jsRegexEndAt(program: string, start: number): number | null {
	let inClass = false;
	let index = start + 1;
	while (index < program.length) {
		const character = program[index]!;
		if (character === "\\") {
			index += 2;
			continue;
		}
		if (character === "\n" || character === "\r") return null;
		if (inClass) {
			if (character === "]") inClass = false;
		} else if (character === "[") {
			inClass = true;
		} else if (character === "/") {
			return index + 1;
		}
		index++;
	}
	return null;
}

/**
 * Extracts the string literals of an inline program. Returns `null` when the
 * scan ends inside an unterminated literal (e.g. a quote inside a regex
 * literal desynchronised it): the caller then falls back to the generic,
 * conservative token analysis.
 */
export function extractProgramLiterals(program: string, language: ProgramLanguage, printedOutputIsData = false): ProgramLiteral[] | null {
	const quotes = LITERAL_QUOTES[language];
	const literals: ProgramLiteral[] = [];
	const stack: ProgramCallFrame[] = [];
	let jsCommentEnd = -1;
	let jsRegexEnd = -1;
	let i = 0;
	while (i < program.length) {
		const character = program[i]!;
		if (language === "python" && character === "#") {
			while (i < program.length && program[i] !== "\n") i++;
			continue;
		}
		const inComment = language === "js" && i < jsCommentEnd;
		if (inComment && !quotes.includes(character)) {
			i++;
			continue;
		}
		if (language === "js" && !inComment && character === "/" && i >= jsRegexEnd) {
			const next = program[i + 1];
			if (next === "/") {
				jsCommentEnd = lineEndIndex(program, i + 2);
				i += 2;
				continue;
			}
			if (next === "*") {
				const close = program.indexOf("*/", i + 2);
				jsCommentEnd = close < 0 ? program.length : close + 2;
				i += 2;
				continue;
			}
			if (jsRegexCanStart(program, i)) {
				const end = jsRegexEndAt(program, i);
				if (end !== null) jsRegexEnd = end;
			}
		}
		const quoteLike = QUOTE_LIKE[language];
		if (quoteLike !== undefined && (language !== "perl" || i === 0 || !/[\w$@%&]/.test(program[i - 1]!))) {
			quoteLike.lastIndex = i;
			const match = quoteLike.exec(program);
			if (match !== null) {
				const body = scanQuoteLike(program, i + match[0].length, match[1]!);
				if (body === null) return null;
				if (!SLASH_ONLY.test(body.value) || FS_CALL.test(program.slice(0, i))) literals.push({ value: body.value, call: "unknown" });
				i = body.end;
				continue;
			}
		}
		if (!quotes.includes(character)) {
			if (!inComment) updateProgramCallStack(program, i, stack);
			i++;
			continue;
		}
		const triple = language === "python" && program.startsWith(character.repeat(3), i);
		const delimiter = triple ? character.repeat(3) : character;
		const prefixMatch = language === "python" ? /([rRbBuUfF]{0,2})$/.exec(program.slice(0, i)) : null;
		const raw = prefixMatch !== null && /[rR]/.test(prefixMatch[1]!);
		const precededByRegexCall = REGEX_CALL.test(program.slice(0, i - (prefixMatch?.[1]?.length ?? 0)));
		let j = i + delimiter.length;
		let value = "";
		let closed = false;
		while (j < program.length) {
			if (!raw && program[j] === "\\" && j + 1 < program.length) {
				value += program[j + 1];
				j += 2;
				continue;
			}
			if (raw && program[j] === "\\" && j + 1 < program.length) {
				value += program.slice(j, j + 2);
				j += 2;
				continue;
			}
			if (program.startsWith(delimiter, j)) {
				closed = true;
				break;
			}
			value += program[j];
			j++;
		}
		if (!closed) return null;
		const before = program.slice(0, i - (prefixMatch?.[1]?.length ?? 0));
		const separator = SLASH_ONLY.test(value) && !FS_CALL.test(before);
		// `d + '/x.json'` appends to a path built at runtime: the fragment is relative to it, not absolute.
		const fragment = CONCAT_OPERATOR[language].test(before);
		const printed = printedOutputIsData &&
			language === "js" &&
			!(delimiter === "`" && value.includes("${")) &&
			PRINT_CALL.test(before);
		if (!precededByRegexCall && !separator && !printed) {
			const call = language === "js" || language === "python"
				? (fragment || inComment ? "unknown" : classifyLiteralCall(program, stack, language, i - (prefixMatch?.[1]?.length ?? 0)))
				: "unknown";
			literals.push({ value: fragment ? value.replace(/^\/+/, "") : value, call });
		}
		i = j + delimiter.length;
	}
	return literals;
}

export const RUNS_CD = /(?:^|[;&|({]\s*|\b(?:then|do|else|eval|builtin|command)\s+)(?:cd|pushd)(?:\s|$)/;

const SHELL_ANALYSIS_TRIGGERS: readonly RegExp[] = [
	/subprocess/i,
	/(?<![a-z0-9])(?:system|popen[2-4]?|spawn[a-z]*|exec(?:sync|file|filesync|l|le|lp|lpe|v|ve|vp|vpe)?|child_process|pty|fork(?:pty)?|eval)(?![a-z0-9_])/i,
	/(['"`])\/+\1/,
	/HOME|USERPROFILE|OLDPWD|homedir|\.home\(|expanduser|\.parent|pardir|pw_dir|\.anchor|os\.sep/,
	/dirname\(\s*(?:os\.getcwd|process\.cwd)/,
	/getsitepackages|getusersitepackages|sysconfig|sys\.(?:base_)?prefix/,
	/\+=?\s*[rRbBuUfF]{0,2}(?:"""|'''|['"`])\//,
	/(['"`])-[^'"`\s]*=(?:\/|~|\.\.)/,
	/\$`/,
];

const JS_COMMENT_QUOTE = /\/\/.*['"`]|\/\*(?:(?!\*\/)[\s\S])*?['"`]/;

const JS_NESTED_TEMPLATE = /`[^`]*\$\{[^`}]*`/;

const JOINABLE_PROGRAM_ROOTS: Record<"js" | "python", RegExp> = {
	js: /(?<![\w$])(?:process\.env\.HOME|process\.env\[\s*(?:"HOME"|'HOME')\s*\]|(?:os\.)?homedir\(\s*\)|(?:path|p)\.dirname\(\s*process\.cwd\(\s*\)\s*\))/g,
	python: /(?<![\w$])(?:os\.environ\[\s*(?:"HOME"|'HOME')\s*\]|os\.environ\.get\(\s*(?:"HOME"|'HOME')\s*\)|os\.getenv\(\s*(?:"HOME"|'HOME')\s*\)|Path\.home\(\s*\)|os\.path\.dirname\(\s*os\.getcwd\(\s*\)\s*\)|Path\.cwd\(\s*\)\.parent)/g,
};

const JOINABLE_PROGRAM_ROOT_AT: Record<"js" | "python", RegExp> = {
	js: new RegExp(JOINABLE_PROGRAM_ROOTS.js.source, "y"),
	python: new RegExp(JOINABLE_PROGRAM_ROOTS.python.source, "y"),
};

const PATH_JOIN_CALLS: Record<"js" | "python", RegExp> = {
	js: /(?<![\w$])(?:path|p)\.(?:join|resolve)\s*\(/g,
	python: /(?<![\w$])os\.path\.join\s*\(/g,
};

interface ProgramArgumentRange {
	start: number;
	end: number;
}

interface PathJoinScanBudget {
	remaining: number;
}

const MAX_PATH_JOIN_SCAN_CHARACTERS = 100_000;
const MAX_INTERPOLATED_STRING_NESTING = 64;

function skipProgramString(program: string, start: number, language: "js" | "python"): number | null {
	const quote = program[start]!;
	const delimiter = language === "python" && program.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
	for (let index = start + delimiter.length; index < program.length; index++) {
		if (program[index] === "\\") {
			index++;
			continue;
		}
		if (program.startsWith(delimiter, index)) return index + delimiter.length;
	}
	return null;
}

function readPathJoinArguments(program: string, open: number, language: "js" | "python", budget: PathJoinScanBudget): ProgramArgumentRange[] | null {
	const ranges: ProgramArgumentRange[] = [];
	let start = open + 1;
	let depth = 0;
	for (let index = start; index < program.length; index++) {
		budget.remaining--;
		if (budget.remaining <= 0) break;
		const character = program[index]!;
		if (character === "'" || character === '"' || (language === "js" && character === "`")) {
			const end = skipProgramString(program, index, language);
			budget.remaining -= (end ?? program.length) - index - 1;
			if (end === null || budget.remaining <= 0) return null;
			index = end - 1;
			continue;
		}
		if (language === "python" && character === "#") {
			const commentStart = index;
			while (index < program.length && program[index] !== "\n") index++;
			budget.remaining -= index - commentStart;
			if (budget.remaining <= 0) return null;
			continue;
		}
		if (language === "js" && character === "/" && program[index + 1] === "/") {
			const commentStart = index;
			index += 2;
			while (index < program.length && program[index] !== "\n") index++;
			budget.remaining -= index - commentStart;
			if (budget.remaining <= 0) return null;
			continue;
		}
		if (language === "js" && character === "/" && program[index + 1] === "*") {
			const close = program.indexOf("*/", index + 2);
			budget.remaining -= (close < 0 ? program.length : close + 2) - index - 1;
			if (close < 0 || budget.remaining <= 0) return null;
			index = close + 1;
			continue;
		}
		if (character === "(" || character === "[" || character === "{") {
			depth++;
			continue;
		}
		if (character === ")" && depth === 0) {
			ranges.push({ start, end: index });
			return ranges;
		}
		if (character === ")" || character === "]" || character === "}") {
			depth--;
			continue;
		}
		if (character === "," && depth === 0) {
			ranges.push({ start, end: index });
			start = index + 1;
		}
	}
	return null;
}

function blankProgramCharacter(characters: string[], index: number): void {
	if (characters[index] !== "\n") characters[index] = " ";
}

function blankProgramRange(characters: string[], start: number, end: number): void {
	for (let index = start; index < end; index++) blankProgramCharacter(characters, index);
}

interface ProgramMaskState {
	depth: number;
	overflow: boolean;
	interpolationEnds: Set<number>;
}

function maskInterpolatedString(characters: string[], program: string, start: number, language: "js" | "python", state: ProgramMaskState): number {
	if (state.depth >= MAX_INTERPOLATED_STRING_NESTING) {
		state.overflow = true;
		return program.length;
	}
	state.depth++;
	try {
		const quote = program[start]!;
		const delimiter = language === "python" && program.startsWith(quote.repeat(3), start) ? quote.repeat(3) : quote;
		blankProgramRange(characters, start, start + delimiter.length);
		let index = start + delimiter.length;
		while (index < program.length) {
			if (program.startsWith(delimiter, index)) {
				blankProgramRange(characters, index, index + delimiter.length);
				return index + delimiter.length;
			}
			if (program[index] === "\\") {
				blankProgramRange(characters, index, index + 2);
				index += 2;
				continue;
			}
			if (language === "python" && (program.startsWith("{{", index) || program.startsWith("}}", index))) {
				blankProgramRange(characters, index, index + 2);
				index += 2;
				continue;
			}
			const interpolation = language === "js" ? program.startsWith("${", index) : program[index] === "{";
			if (interpolation) {
				if (language === "js") blankProgramCharacter(characters, index);
				index += language === "js" ? 2 : 1;
				index = maskExecutableProgram(characters, program, index, language, state, true);
				if (index >= program.length) return index;
				state.interpolationEnds.add(index);
				index++;
				continue;
			}
			if (program[index] !== "/") blankProgramCharacter(characters, index);
			index++;
		}
		return index;
	} finally {
		state.depth--;
	}
}

function maskExecutableProgram(characters: string[], program: string, start: number, language: "js" | "python", state: ProgramMaskState, stopAtBrace = false): number {
	let depth = 0;
	for (let index = start; index < program.length; index++) {
		const character = program[index]!;
		if (stopAtBrace && character === "}" && depth === 0) return index;
		const rootAt = JOINABLE_PROGRAM_ROOT_AT[language];
		rootAt.lastIndex = index;
		const root = rootAt.exec(program);
		if (root !== null) {
			index += root[0].length - 1;
			continue;
		}
		if (character === "'" || character === '"' || (language === "js" && character === "`")) {
			const prefix = language === "python" ? /([rRbBuUfF]{0,2})$/.exec(program.slice(Math.max(0, index - 2), index))?.[1] ?? "" : "";
			const interpolated = language === "js" ? character === "`" : /[fF]/.test(prefix);
			const end = interpolated
				? maskInterpolatedString(characters, program, index, language, state)
				: skipProgramString(program, index, language);
			if (end === null) {
				blankProgramRange(characters, index, program.length);
				return program.length;
			}
			if (!interpolated) blankProgramRange(characters, index, end);
			index = end - 1;
			continue;
		}
		if (language === "python" && character === "#") {
			let end = index;
			while (end < program.length && program[end] !== "\n") end++;
			blankProgramRange(characters, index, end);
			index = end - 1;
			continue;
		}
		if (language === "js" && character === "/" && program[index + 1] === "/") {
			let end = index + 2;
			while (end < program.length && program[end] !== "\n") end++;
			blankProgramRange(characters, index, end);
			index = end - 1;
			continue;
		}
		if (language === "js" && character === "/" && program[index + 1] === "*") {
			const close = program.indexOf("*/", index + 2);
			const end = close < 0 ? program.length : close + 2;
			blankProgramRange(characters, index, end);
			index = end - 1;
			continue;
		}
		if (stopAtBrace && character === "{") depth++;
		if (stopAtBrace && character === "}") depth--;
	}
	return program.length;
}

function executableProgram(program: string, language: "js" | "python"): { text: string; interpolationEnds: ReadonlySet<number> } | null {
	const characters = program.split("");
	const state: ProgramMaskState = { depth: 0, overflow: false, interpolationEnds: new Set() };
	maskExecutableProgram(characters, program, 0, language, state);
	return state.overflow ? null : { text: characters.join(""), interpolationEnds: state.interpolationEnds };
}

function skipProgramWhitespace(program: string, start: number): number {
	let index = start;
	while (index < program.length && /\s/.test(program[index]!)) index++;
	return index;
}

function slashStringAt(program: string, start: number, language: "js" | "python"): boolean {
	let index = start;
	if (language === "python") {
		let prefixes = 0;
		while (prefixes < 2 && /[rRbBuUfF]/.test(program[index] ?? "")) {
			prefixes++;
			index++;
		}
	}
	const quote = program[index];
	if (quote !== "'" && quote !== '"' && (language !== "js" || quote !== "`")) return false;
	if (language === "python" && program.startsWith(quote.repeat(3), index)) index += 3;
	else index++;
	return program[index] === "/";
}

function pathlibSlashAt(program: string, start: number): boolean {
	const index = skipProgramWhitespace(program, start);
	return program[index] === "/" && program[index + 1] !== "/" && program[index + 1] !== "=";
}

function directRootJoin(program: string, interpolationEnds: ReadonlySet<number>, rootStart: number, rootEnd: number, language: "js" | "python"): boolean {
	let index = skipProgramWhitespace(program, rootEnd);
	if (program[index] === "+" && slashStringAt(program, skipProgramWhitespace(program, index + 1), language)) return true;
	if (interpolationEnds.has(index) && program[index + 1] === "/") return true;
	if (language !== "python") return false;
	if (pathlibSlashAt(program, index)) return true;
	if (program[index] !== ")" || !pathlibSlashAt(program, index + 1)) return false;
	index = rootStart - 1;
	while (index >= 0 && /\s/.test(program[index]!)) index--;
	const open = index - 4;
	return open >= 0 && program.startsWith("Path(", open) && !/[\w$]/.test(program[open - 1] ?? "");
}

function wholeRootArgument(program: string, scanned: string, range: ProgramArgumentRange, language: "js" | "python"): { index: number; expression: string } | null {
	const index = skipProgramWhitespace(program, range.start);
	const rootAt = JOINABLE_PROGRAM_ROOT_AT[language];
	rootAt.lastIndex = index;
	const match = rootAt.exec(scanned);
	if (match === null) return null;
	const end = index + match[0].length;
	if (end > range.end || program.slice(end, range.end).trim() !== "") return null;
	return { index, expression: program.slice(index, end) };
}

export function joinedProgramOutsideRoot(program: string, language: "js" | "python"): string | null {
	const executable = executableProgram(program, language);
	if (executable === null) return null;
	const { text: scanned, interpolationEnds } = executable;
	let found: { index: number; expression: string } | null = null;
	const roots = JOINABLE_PROGRAM_ROOTS[language];
	roots.lastIndex = 0;
	for (let match = roots.exec(scanned); match !== null; match = roots.exec(scanned)) {
		if (!directRootJoin(program, interpolationEnds, match.index, match.index + match[0].length, language)) continue;
		found = { index: match.index, expression: program.slice(match.index, match.index + match[0].length) };
		break;
	}
	const calls = PATH_JOIN_CALLS[language];
	const budget = { remaining: MAX_PATH_JOIN_SCAN_CHARACTERS };
	calls.lastIndex = 0;
	for (let match = calls.exec(scanned); match !== null; match = calls.exec(scanned)) {
		const open = match.index + match[0].length - 1;
		const ranges = readPathJoinArguments(program, open, language, budget);
		if (budget.remaining <= 0) break;
		if (ranges === null || ranges.filter((range) => program.slice(range.start, range.end).trim() !== "").length < 2) continue;
		for (const range of ranges) {
			const root = wholeRootArgument(program, scanned, range, language);
			if (root === null || (found !== null && found.index <= root.index)) continue;
			found = root;
		}
		if (found !== null && found.index < match.index) break;
	}
	return found?.expression ?? null;
}

const URL_WITH_OUTSIDE_PATH = /^(?=[\s\S]*:\/\/)[\s\S]*(?:^|\s)(?:\/|~|\.\.(?:\/|\s|$))/;

interface ModuleSpecifierToken {
	value: string;
	start: number;
	end: number;
	kind: "require" | "import";
}

interface SpecifierScan {
	tokens: ModuleSpecifierToken[];
	shadowed: boolean;
}

const DECLARING_REQUIRE: ReadonlySet<string> = new Set(["const", "let", "var", "function", "class"]);

export interface ProgramLiterals {
	literals: ProgramLiteral[];
	specifiers: string[];
}

const JS_WORD_CHARACTER = /[$_\p{ID_Continue}\u200C\u200D]/u;
const JS_WHITE_SPACE = /\s/;

function wordStarts(program: string, index: number): boolean {
	const point = program.codePointAt(index)!;
	return JS_WORD_CHARACTER.test(String.fromCodePoint(point));
}

function identifierEnd(program: string, index: number): number {
	let end = index;
	let i = index;
	while (i < program.length) {
		const point = program.codePointAt(i)!;
		if (!JS_WORD_CHARACTER.test(String.fromCodePoint(point))) break;
		i += point > 0xffff ? 2 : 1;
		end = i;
	}
	return end;
}

const NON_EXPRESSION_ENDING_WORDS: ReadonlySet<string> = new Set([
	"return", "typeof", "new", "delete", "void", "throw", "do", "else", "case", "yield",
]);

function lineEndIndex(program: string, index: number): number {
	for (let i = index; i < program.length; i++) {
		const code = program.charCodeAt(i);
		if (code === 10 || code === 13 || code === 8232 || code === 8233) return i;
	}
	return program.length;
}

function skipSpacesAndComments(program: string, index: number): number | null {
	let i = index;
	while (i < program.length) {
		const character = program[i]!;
		if (JS_WHITE_SPACE.test(character)) {
			i++;
			continue;
		}
		if (character === "/" && program[i + 1] === "/") {
			const end = lineEndIndex(program, i);
			i = end < program.length ? end + 1 : program.length;
			continue;
		}
		if (character === "/" && program[i + 1] === "*") {
			const end = program.indexOf("*/", i + 2);
			if (end < 0) return null;
			i = end + 2;
			continue;
		}
		return i;
	}
	return i;
}

function quotedStringEnd(program: string, index: number): number | null {
	const quote = program[index]!;
	let i = index + 1;
	while (i < program.length) {
		const character = program[i]!;
		if (character === "\\") {
			i += 2;
			continue;
		}
		if (character === quote) return i + 1;
		if (character === "\n") return null;
		i++;
	}
	return null;
}

function plainQuotedValue(program: string, index: number): { value: string; end: number } | null {
	const quote = program[index];
	if (quote !== "'" && quote !== '"') return null;
	const end = quotedStringEnd(program, index);
	if (end === null) return null;
	const raw = program.slice(index + 1, end - 1);
	if (raw.includes("\\")) return null;
	return { value: raw, end };
}

function regexEnd(program: string, index: number): number | null {
	let inClass = false;
	let i = index + 1;
	while (i < program.length) {
		const character = program[i]!;
		if (character === "\\") {
			i += 2;
			continue;
		}
		if (character === "\n") return null;
		if (inClass) {
			if (character === "]") inClass = false;
		} else if (character === "[") {
			inClass = true;
		} else if (character === "/") {
			i = identifierEnd(program, i + 1);
			return i;
		}
		i++;
	}
	return null;
}

function recordIfRelative(value: string, start: number, end: number, scan: SpecifierScan, kind: "require" | "import"): void {
	if (value.startsWith("./") || value.startsWith("../")) scan.tokens.push({ value, start, end, kind });
}

function specifierArgument(program: string, start: number, scan: SpecifierScan, kind: "require" | "import"): number | null {
	const at = skipSpacesAndComments(program, start);
	if (at === null) return null;
	const quote = program[at];
	if (quote !== "'" && quote !== '"') return at;
	const value = plainQuotedValue(program, at);
	if (value === null) return null;
	const after = skipSpacesAndComments(program, value.end);
	if (after === null) return null;
	const closing = program[after];
	if (closing !== "," && closing !== ")") return value.end;
	recordIfRelative(value.value, at, value.end, scan, kind);
	return value.end;
}

function templateEnd(program: string, index: number, scan: SpecifierScan): number | null {
	let i = index + 1;
	while (i < program.length) {
		const character = program[i]!;
		if (character === "\\") {
			i += 2;
			continue;
		}
		if (character === "`") return i + 1;
		if (character === "$" && program[i + 1] === "{") {
			const end = scanCodeAt(program, i + 2, "}", scan);
			if (end === null) return null;
			i = end + 1;
			continue;
		}
		i++;
	}
	return null;
}

function fromScan(program: string, start: number, scan: SpecifierScan): number | null {
	let i = start;
	let closed = false;
	while (i < program.length) {
		const character = program[i]!;
		if (JS_WHITE_SPACE.test(character)) {
			i++;
			continue;
		}
		if (character === "/" && (program[i + 1] === "/" || program[i + 1] === "*")) {
			const skipped = skipSpacesAndComments(program, i);
			if (skipped === null) return null;
			i = skipped;
			continue;
		}
		if (character === "'" || character === '"') {
			const end = quotedStringEnd(program, i);
			if (end === null) return null;
			i = end;
			continue;
		}
		if (wordStarts(program, i)) {
			const j = identifierEnd(program, i);
			const word = program.slice(i, j);
			if (closed && word !== "from") return i;
			if (word === "require") scan.shadowed = true;
			if (word === "from") {
				const quoteAt = skipSpacesAndComments(program, j);
				if (quoteAt === null) return null;
				const quote = program[quoteAt];
				if (quote === "'" || quote === '"') {
					const value = plainQuotedValue(program, quoteAt);
					if (value === null) return null;
					recordIfRelative(value.value, quoteAt, value.end, scan, "import");
					return value.end;
				}
				return i;
			}
			if (word === "default" || word === "await") return i;
			i = j;
			continue;
		}
		if (character === "}") {
			closed = true;
			i++;
			continue;
		}
		if (character !== "{" && character !== "," && character !== "*") return i;
		i++;
	}
	return program.length;
}

function createRequireScriptBaseFollows(program: string, index: number): boolean {
	let i = skipSpacesAndComments(program, index);
	if (i === null) return false;
	if (program.startsWith("module", i) || program.startsWith("Module", i)) {
		i = skipSpacesAndComments(program, i + 6);
		if (i === null || program[i] !== ".") return false;
		i = skipSpacesAndComments(program, i + 1);
	}
	if (i === null || !program.startsWith("createRequire", i)) return false;
	i = skipSpacesAndComments(program, i + "createRequire".length);
	if (i === null || program[i] !== "(") return false;
	i = skipSpacesAndComments(program, i + 1);
	if (i === null) return false;
	if (program.startsWith("__filename", i)) {
		i += "__filename".length;
	} else if (program.startsWith("import", i)) {
		i = skipSpacesAndComments(program, i + "import".length);
		if (i === null || program[i] !== ".") return false;
		i = skipSpacesAndComments(program, i + 1);
		if (i === null || !program.startsWith("meta", i)) return false;
		i = skipSpacesAndComments(program, i + "meta".length);
		if (i === null || program[i] !== ".") return false;
		i = skipSpacesAndComments(program, i + 1);
		if (i === null || !program.startsWith("url", i)) return false;
		i += "url".length;
	} else {
		return false;
	}
	i = skipSpacesAndComments(program, i);
	if (i === null) return false;
	if (program[i] === ",") i = skipSpacesAndComments(program, i + 1);
	if (i === null || program[i] !== ")") return false;
	i = skipSpacesAndComments(program, i + 1);
	if (i === null) return true;
	return program[i] !== "(" && program[i] !== ".";
}

function propertyAssignmentFollows(program: string, index: number): boolean {
	const at = skipSpacesAndComments(program, index);
	if (at === null) return false;
	const character = program[at]!;
	if (character === "=" && program[at + 1] !== "=" && program[at + 1] !== ">") return true;
	return (character === "?" || character === "|" || character === "&" || character === "+" || character === "-" || character === "*" || character === "/" || character === "^")
		&& (program[at + 1] === character || program[at + 1] === "=");
}

function scanWord(
	program: string,
	word: string,
	end: number,
	previous: string,
	lastWord: string,
	scan: SpecifierScan,
): number | null {
	if (previous === "." || previous === "#") {
		if (word === "require" && propertyAssignmentFollows(program, end)) scan.shadowed = true;
		return end;
	}
	if (word === "require") {
		const open = skipSpacesAndComments(program, end);
		if (open === null) return null;
		const character = program[open]!;
		if (DECLARING_REQUIRE.has(lastWord)) {
			if (character === "=" && program[open + 1] !== "=" && program[open + 1] !== ">" && createRequireScriptBaseFollows(program, open + 1)) return end;
			scan.shadowed = true;
			return end;
		}
		if (lastWord === "typeof") return end;
		if (character === "(") return specifierArgument(program, open + 1, scan, "require");
		if (character === "." || (character === "?" && program[open + 1] === ".")) return end;
		if (character === "=" && program[open + 1] === "=") return end;
		scan.shadowed = true;
		return end;
	}
	if (word === "import") {
		const open = skipSpacesAndComments(program, end);
		if (open === null) return null;
		const character = program[open];
		if (character === "(") return specifierArgument(program, open + 1, scan, "import");
		if (character === "'" || character === '"') {
			const value = plainQuotedValue(program, open);
			if (value === null) return null;
			recordIfRelative(value.value, open, value.end, scan, "import");
			return value.end;
		}
		return fromScan(program, open, scan);
	}
	if (word === "export") {
		const open = skipSpacesAndComments(program, end);
		if (open === null) return null;
		return fromScan(program, open, scan);
	}
	return end;
}

function scanCodeAt(program: string, start: number, stop: string | null, scan: SpecifierScan): number | null {
	let i = start;
	let expressionEnds = false;
	let previous = "";
	let lastWord = "";
	let braceDepth = 0;
	while (i < program.length) {
		const character = program[i]!;
		if (stop !== null && character === stop && braceDepth === 0) return i;
		if (JS_WHITE_SPACE.test(character)) {
			i++;
			continue;
		}
		if (character === "\\") {
			i += 2;
			expressionEnds = false;
			continue;
		}
		if (character === "/" && program[i + 1] === "/") {
			const end = lineEndIndex(program, i);
			if (end >= program.length) return program.length;
			i = end + 1;
			continue;
		}
		if (character === "/" && program[i + 1] === "*") {
			const end = program.indexOf("*/", i + 2);
			if (end < 0) return null;
			i = end + 2;
			continue;
		}
		if (character === "'" || character === '"') {
			const end = quotedStringEnd(program, i);
			if (end === null) return null;
			i = end;
			expressionEnds = true;
			previous = character;
			continue;
		}
		if (character === "`") {
			const end = templateEnd(program, i, scan);
			if (end === null) return null;
			i = end;
			expressionEnds = true;
			previous = character;
			continue;
		}
		if (character === "/") {
			if (expressionEnds) {
				i++;
				expressionEnds = false;
				previous = character;
				continue;
			}
			const end = regexEnd(program, i);
			if (end === null) return null;
			i = end;
			expressionEnds = true;
			previous = character;
			continue;
		}
		if (wordStarts(program, i)) {
			const j = identifierEnd(program, i);
			const word = program.slice(i, j);
			const after = scanWord(program, word, j, previous, lastWord, scan);
			if (after === null) return null;
			i = after;
			expressionEnds = !NON_EXPRESSION_ENDING_WORDS.has(word);
			previous = program[j - 1]!;
			lastWord = word;
			continue;
		}
		if (character === "." && program.startsWith("...", i)) {
			i += 3;
			expressionEnds = false;
			previous = "";
			continue;
		}
		if ((character === "+" || character === "-") && expressionEnds && program[i + 1] === character) {
			i += 2;
			previous = character;
			continue;
		}
		if (character === "{" && stop !== null) braceDepth++;
		if (character === "}" && stop !== null && braceDepth > 0) braceDepth--;
		i++;
		expressionEnds = character === ")" || character === "]";
		previous = character;
	}
	return program.length;
}

function relativeModuleSpecifiers(program: string): ModuleSpecifierToken[] | null {
	const scan: SpecifierScan = { tokens: [], shadowed: false };
	if (scanCodeAt(program, 0, null, scan) === null) return null;
	return scan.shadowed ? scan.tokens.filter((token) => token.kind === "import") : scan.tokens;
}

export function simpleProgramLiterals(program: string, language: "js" | "python"): ProgramLiterals | null {
	if (SHELL_ANALYSIS_TRIGGERS.some((trigger) => trigger.test(program))) return null;
	if (language === "js" && (JS_COMMENT_QUOTE.test(program) || JS_NESTED_TEMPLATE.test(program))) return null;
	const shebangLiterals: ProgramLiteral[] = [];
	if (language === "js" && (program.startsWith("#!") || program.startsWith("\ufeff#!"))) {
		const lineEnd = lineEndIndex(program, program.startsWith("#!") ? 2 : 3);
		const firstLine = program.slice(0, lineEnd);
		const found = extractProgramLiterals(firstLine, "js");
		if (found !== null) shebangLiterals.push(...found.map((literal) => ({ value: literal.value, call: "unknown" as const })));
		program = lineEnd < program.length ? program.slice(lineEnd + 1) : "";
	}
	const specifierTokens = language === "js" ? relativeModuleSpecifiers(program) : [];
	let masked = program;
	const specifiers: string[] = [];
	if (specifierTokens !== null) {
		for (const token of [...specifierTokens].reverse()) {
			masked = masked.slice(0, token.start) + " ".repeat(token.end - token.start) + masked.slice(token.end);
		}
		for (const token of specifierTokens) specifiers.push(token.value);
	}
	const literals = extractProgramLiterals(masked, language);
	if (literals === null) return null;
	if (literals.some((literal) => URL_WITH_OUTSIDE_PATH.test(literal.value))) return null;
	const changesDirectory = literals.some((literal) => literal.value.split("\n").some((line) => RUNS_CD.test(line.trim())));
	if (changesDirectory) return null;
	return { literals: [...shebangLiterals, ...literals], specifiers };
}
