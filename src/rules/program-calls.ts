import { skipProgramString } from "./program-operands";

export interface ProgramCall {
	value: string;
	call: "write" | "shell";
}

type ProgramLiteralCall = "write" | "read" | "shell" | "unknown";

interface ProgramCallFrame {
	name: string | null;
	nameStart: number;
	kind: "call" | "group" | "collection";
	closer: string;
	parent: ProgramCallFrame | null;
	argStart: number;
	ranges: [number, number][];
	close: number | null;
	args?: string[];
	shell?: boolean;
}

interface FoundLiteral {
	start: number;
	value: string;
	frame: ProgramCallFrame | null;
	argIndex: number;
	argStart: number;
}

interface ProgramScan {
	code: string;
	calls: ReadonlyMap<number, ProgramCallFrame>;
}

interface OpenTemplate {
	value: string;
	depth: number;
	literal: Omit<FoundLiteral, "value">;
}

const MAX_ENCLOSING_FRAMES = 64;

const CLOSERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "\n": "" };

const JS_REGEX_PREFIX_WORDS: ReadonlySet<string> = new Set([
	"return", "typeof", "case", "in", "of", "delete", "void", "new", "do", "else", "yield", "await", "throw",
]);

function identifierEndingAt(program: string, last: number): { name: string; start: number } | null {
	let start = last;
	while (start >= 0 && /[A-Za-z0-9_$]/.test(program[start]!)) start--;
	return start === last ? null : { name: program.slice(start + 1, last + 1), start: start + 1 };
}

function jsRegexEnd(program: string, start: number, last: number): number | null {
	if (last >= 0 && !"([{,;:=!?&|+-*%^~<>/".includes(program[last]!)) {
		const word = identifierEndingAt(program, last);
		if (word === null || !JS_REGEX_PREFIX_WORDS.has(word.name)) return null;
	}
	let inClass = false;
	for (let index = start + 1; index < program.length; index++) {
		const character = program[index]!;
		if (character === "\\") {
			index++;
			continue;
		}
		if (character === "\n" || character === "\r") return null;
		if (inClass) inClass = character !== "]";
		else if (character === "[") inClass = true;
		else if (character === "/") return index + 1;
	}
	return null;
}

function readString(program: string, start: number, delimiter: string, raw: boolean): { value: string; end: number } | null {
	let value = "";
	for (let index = start + delimiter.length; index < program.length; index++) {
		const character = program[index]!;
		if (character === "\\" && index + 1 < program.length) {
			const next = program[++index]!;
			value += raw ? character + next : ESCAPES[next] ?? next;
			continue;
		}
		if (program.startsWith(delimiter, index)) return { value, end: index + delimiter.length };
		if (character === "\n" && delimiter.length === 1) return null;
		value += character;
	}
	return null;
}

function scanProgram(program: string, language: "js" | "python"): { scan: ProgramScan; literals: FoundLiteral[] } {
	const literals: FoundLiteral[] = [];
	const calls = new Map<number, ProgramCallFrame>();
	const comments: [number, number][] = [];
	const templates: OpenTemplate[] = [];
	let frame: ProgramCallFrame | null = null;
	let last = -1;
	let i = 0;
	const literalAt = (start: number) => ({
		start,
		frame,
		argIndex: frame?.ranges.length ?? 0,
		argStart: frame?.argStart ?? 0,
	});
	const open = (character: string, index: number) => {
		const callee = character === "(" && last >= 0 ? identifierEndingAt(program, last) : null;
		frame = {
			name: callee?.name ?? null,
			nameStart: callee?.start ?? index,
			kind: callee !== null ? "call" : character === "(" ? "group" : "collection",
			closer: CLOSERS[character]!,
			parent: frame,
			argStart: index + 1,
			ranges: [],
			close: null,
		};
		if (callee !== null) calls.set(index, frame);
	};
	const close = (character: string, index: number) => {
		let match: ProgramCallFrame | null = frame;
		for (let steps = 0; match !== null && match.closer !== character && steps < MAX_ENCLOSING_FRAMES; steps++) match = match.parent;
		if (match === null || match.closer !== character) return;
		match.ranges.push([match.argStart, index]);
		match.close = index;
		frame = match.parent;
	};
	const readTemplate = (from: number, template: OpenTemplate): number => {
		for (let index = from; index < program.length; index++) {
			const character = program[index]!;
			if (character === "\\" && index + 1 < program.length) {
				const next = program[++index]!;
				template.value += ESCAPES[next] ?? next;
				continue;
			}
			if (character === "`") {
				literals.push({ ...template.literal, value: template.value });
				last = index;
				return index + 1;
			}
			if (character === "$" && program[index + 1] === "{") {
				template.value += "_";
				templates.push(template);
				last = -1;
				open("{", index + 1);
				return index + 2;
			}
			template.value += character;
		}
		return program.length;
	};
	while (i < program.length) {
		const character = program[i]!;
		const next = program[i + 1] ?? "";
		if ((language === "python" && character === "#") || (language === "js" && ((character === "/" && next === "/") || (i === 0 && character === "#" && next === "!")))) {
			let end = i;
			while (end < program.length && program[end] !== "\n" && program[end] !== "\r") end++;
			comments.push([i, end]);
			i = end;
			continue;
		}
		if (language === "js" && character === "/" && next === "*") {
			const end = program.indexOf("*/", i + 2);
			if (end >= 0) {
				comments.push([i, end + 2]);
				i = end + 2;
				continue;
			}
		}
		if (language === "js" && character === "/") {
			const end = jsRegexEnd(program, i, last);
			if (end !== null) {
				last = end - 1;
				i = end;
				continue;
			}
		}
		if (language === "js" && character === "`") {
			i = readTemplate(i + 1, { value: "", depth: 0, literal: literalAt(i) });
			continue;
		}
		if (character === "'" || character === '"') {
			const delimiter = language === "python" && program.startsWith(character.repeat(3), i) ? character.repeat(3) : character;
			const prefix = language === "python" ? /(?<![A-Za-z0-9_])[rRbBuUfF]{1,2}$/.exec(program.slice(Math.max(0, i - 3), i))?.[0] ?? "" : "";
			const string = readString(program, i, delimiter, /[rR]/.test(prefix));
			if (string !== null) {
				literals.push({ ...literalAt(i - prefix.length), value: string.value });
				last = string.end - 1;
				i = string.end;
				continue;
			}
		}
		const template = templates[templates.length - 1];
		if (template !== undefined && character === "}" && template.depth === 0) {
			close("}", i);
			templates.pop();
			i = readTemplate(i + 1, template);
			continue;
		}
		if (template !== undefined && character === "{") template.depth++;
		if (template !== undefined && character === "}") template.depth--;
		if (CLOSERS[character] !== undefined) open(character, i);
		else if (character === ")" || character === "]" || character === "}") close(character, i);
		else if (character === ",") {
			const current = frame as ProgramCallFrame | null;
			if (current?.kind === "call") {
				current.ranges.push([current.argStart, i]);
				current.argStart = i + 1;
			}
		}
		if (!/\s/.test(character)) last = i;
		i++;
	}
	let code = "";
	let copied = 0;
	for (const [start, end] of comments) {
		code += program.slice(copied, start) + " ".repeat(end - start);
		copied = end;
	}
	return { scan: { code: code + program.slice(copied), calls }, literals };
}

function argumentsOf(scan: ProgramScan, frame: ProgramCallFrame): string[] | null {
	if (frame.close === null) return null;
	frame.args ??= frame.ranges.map(([start, end]) => scan.code.slice(start, end));
	return frame.args;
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
	const receiver = r >= 0 ? identifierEndingAt(program, r)?.name ?? "" : "";
	return { dotted, receiver, text };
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
	["mkdir", [0]], ["mkdirSync", [0]], ["mkdtemp", [0]], ["mkdtempSync", [0]], ["chmod", [0]], ["chmodSync", [0]],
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

function pythonSubprocessShell(frame: ProgramCallFrame, args: readonly string[] | null): boolean {
	if (args === null) return false;
	frame.shell ??= args.some((arg) => /\bshell\s*=\s*True\b/.test(stripQuotedText(arg, "python")));
	return frame.shell;
}

function isChildProcessContext(context: CalleeContext): boolean {
	if (/child_process|child-process|childProcess/.test(context.text)) return true;
	return /^(?:cp|proc|child|childProcess|child_process|sh|shell)$/.test(context.receiver);
}

function jsFrameKind(name: string, context: CalleeContext, argIndex: number, args: readonly string[] | null): ProgramLiteralCall | "preserve" {
	if (name === "execSync" || name === "exec") {
		if (!context.dotted || isChildProcessContext(context)) return "shell";
	}
	if (name === "open" || name === "openSync") {
		if (argIndex !== 0 || args === null) return "unknown";
		return openModeKind(args[1], "js");
	}
	const writeArgs = JS_WRITE_PATH_ARGS.get(name);
	if (writeArgs !== undefined) return writeArgs.includes(argIndex) ? "write" : "unknown";
	if (JS_READ_NAMES.has(name)) return argIndex === 0 ? "read" : "unknown";
	if (JS_PATH_PRESERVING.has(name)) {
		if (!context.dotted || context.receiver === "path" || context.receiver === "p" || context.receiver === "posix" || /\.(?:path|posix)\s*\.\s*$/.test(context.text) || /require\s*\(\s*['"](?:node:)?path['"]\s*\)\s*\.\s*$/.test(context.text)) return "preserve";
	}
	return "unknown";
}

function pythonOpenKind(argIndex: number, args: readonly string[] | null): ProgramLiteralCall {
	if (args === null) return "unknown";
	const current = args[argIndex]?.trim() ?? "";
	const keyword = /^([A-Za-z_]\w*)\s*=/.exec(current);
	if (keyword !== null && keyword[1] !== "file") return "unknown";
	if (keyword === null && argIndex !== 0) return "unknown";
	return openModeKind(modeArgument(args, 1), "python");
}

function skipSpacesForward(text: string, start: number): number {
	let i = start;
	while (i < text.length && /\s/.test(text[i]!)) i++;
	return i;
}

function pathlibChainKind(scan: ProgramScan, start: number): ProgramLiteralCall | "preserve" {
	const program = scan.code;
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
			const frame = scan.calls.get(p);
			const args = frame === undefined ? null : argumentsOf(scan, frame);
			if (PY_PATHLIB_WRITE_METHODS.has(name)) return "write";
			if (PY_PATHLIB_READ_METHODS.has(name)) return "read";
			if (name === "open") {
				if (args === null) return "unknown";
				return openModeKind(modeArgument(args, 0), "python");
			}
			if (PY_PATHLIB_BUILDER_METHODS.has(name)) {
				if (p < program.length && program[p] === "(") {
					if (frame === undefined || frame.close === null) return "unknown";
					i = frame.close + 1;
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
				const end = skipProgramString(program, i, "python");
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

function pathlibPathKind(scan: ProgramScan, frame: ProgramCallFrame): ProgramLiteralCall | "preserve" {
	return frame.close === null ? "unknown" : pathlibChainKind(scan, frame.close + 1);
}

function pathlibReceiverContext(context: CalleeContext): boolean {
	return context.dotted && /(?:Path|PurePath|PosixPath|WindowsPath|PurePosixPath|PureWindowsPath)\s*\([^()]*\)\s*\.\s*$/.test(context.text);
}

function pythonFrameKind(name: string, context: CalleeContext, frame: ProgramCallFrame, argIndex: number, scan: ProgramScan, args: readonly string[] | null): ProgramLiteralCall | "preserve" {
	if (pathlibReceiverContext(context) && ["rename", "replace", "symlink_to", "hardlink_to", "link_to"].includes(name) && argIndex === 0) return "write";
	if (name === "system" || name === "popen") {
		if (!context.dotted || context.receiver === "os" || context.receiver === "posix") return "shell";
	}
	if (name === "create_subprocess_shell") return "shell";
	if (PY_SUBPROCESS_NAMES.has(name)) {
		const subprocessContext = context.receiver === "subprocess" || /\bsubprocess\b/.test(context.text);
		if ((!context.dotted || subprocessContext) && pythonSubprocessShell(frame, args)) {
			const current = args !== null ? (args[argIndex]?.trim() ?? "") : "";
			const keyword = /^([A-Za-z_]\w*)\s*=/.exec(current);
			if (keyword === null || keyword[1] === "args" || keyword[1] === "command" || keyword[1] === "cmd") return "shell";
		}
	}
	if (name === "Path" || name === "PurePath" || name === "PosixPath" || name === "WindowsPath" || name === "PurePosixPath" || name === "PureWindowsPath") {
		if (!context.dotted || context.receiver === "pathlib") return pathlibPathKind(scan, frame);
		return "unknown";
	}
	if (name === "open") {
		if (context.receiver === "os") {
			if (argIndex !== 0 || args === null) return "unknown";
			return openModeKind(args[1], "python");
		}
		if (!context.dotted || context.receiver === "io" || context.receiver === "builtins") {
			return pythonOpenKind(argIndex, args);
		}
		return "unknown";
	}
	const osContext = !context.dotted || context.receiver === "os" || context.receiver === "posix" || context.receiver === "nt";
	if (osContext) {
		const writeArgs = PY_OS_WRITE_PATH_ARGS.get(name);
		if (writeArgs !== undefined) return writeArgs.includes(argIndex) ? "write" : "unknown";
	}
	const shutilContext = !context.dotted || context.receiver === "shutil";
	if (shutilContext) {
		const writeArgs = PY_SHUTIL_WRITE_PATH_ARGS.get(name);
		if (writeArgs !== undefined) return writeArgs.includes(argIndex) ? "write" : "unknown";
	}
	if (PY_PATH_PRESERVING.has(name)) {
		if (context.receiver === "path" || context.receiver === "posixpath" || context.receiver === "ntpath" || !context.dotted) return "preserve";
	}
	if (osContext && ["listdir", "scandir", "stat", "lstat", "access", "readlink", "walk", "getsize"].includes(name)) return argIndex === 0 ? "read" : "unknown";
	return "unknown";
}

function isConcatenated(code: string, start: number): boolean {
	let k = start - 1;
	while (k >= 0 && /\s/.test(code[k]!)) k--;
	if (code[k] === "=") k--;
	if (code[k] !== "+") return false;
	k--;
	while (k >= 0 && /\s/.test(code[k]!)) k--;
	return k >= 0 && !/['"`+]/.test(code[k]!);
}

function literalCall(scan: ProgramScan, literal: FoundLiteral, language: "js" | "python"): ProgramLiteralCall {
	let checkedPrefix = false;
	let argIndex = literal.argIndex;
	let frame = literal.frame;
	for (let steps = 0; frame !== null && steps < MAX_ENCLOSING_FRAMES; steps++) {
		if (frame.kind === "collection") return "unknown";
		if (frame.kind === "call" && frame.name !== null) {
			if (!checkedPrefix) {
				checkedPrefix = true;
				const prefix = scan.code.slice(literal.argStart, literal.start);
				if (!/^[\s(]*(?:(?:[A-Za-z_$][\w$]*)\s*=\s*)?$/.test(prefix)) return "unknown";
			}
			const context = calleeContext(scan.code, frame);
			const args = argumentsOf(scan, frame);
			const kind = language === "js"
				? jsFrameKind(frame.name, context, argIndex, args)
				: pythonFrameKind(frame.name, context, frame, argIndex, scan, args);
			if (kind !== "preserve") return kind;
		}
		if (frame.parent !== null) argIndex = argumentIndexOf(frame.parent, frame.nameStart);
		frame = frame.parent;
	}
	return "unknown";
}

function argumentIndexOf(frame: ProgramCallFrame, position: number): number {
	let low = 0;
	let high = frame.ranges.length;
	while (low < high) {
		const middle = (low + high) >> 1;
		if (frame.ranges[middle]![1] < position) low = middle + 1;
		else high = middle;
	}
	return low;
}

export function programCalls(program: string, language: "js" | "python"): ProgramCall[] {
	const { scan, literals } = scanProgram(program, language);
	const found: ProgramCall[] = [];
	for (const literal of literals) {
		if (literal.frame === null || isConcatenated(scan.code, literal.start)) continue;
		const call = literalCall(scan, literal, language);
		if (call === "write" || call === "shell") found.push({ value: literal.value, call });
	}
	return found;
}
