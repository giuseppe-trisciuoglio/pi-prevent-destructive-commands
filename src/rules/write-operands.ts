import { FIND_EXEC_FLAGS, SHELL_OPERATORS } from "../config";
import { isEscapedOrQuotedOperator, isShellOperator, joinedWord, tokenSource } from "../tokenizer";
import { COMMAND_SEPARATORS } from "../token-segments";

interface Word {
	text: string;
	index: number;
}

interface Options {
	short?: string;
	attached?: string;
	long?: readonly string[];
	grouped?: (word: string, position: number) => boolean;
	stopAtOperand?: boolean;
}

interface Arguments {
	options: Map<string, Word[]>;
	operands: Word[];
}

type WrittenOperands = (args: Arguments) => { files?: Word[]; directories?: Word[] };

interface CommandSpec extends Options {
	written: WrittenOperands;
}

function values(args: Arguments, ...names: string[]): Word[] {
	return names.flatMap((name) => args.options.get(name) ?? []);
}

function has(args: Arguments, ...names: string[]): boolean {
	return names.some((name) => args.options.has(name));
}

function inPlace(editOptions: string[], scriptOptions: string[]): WrittenOperands {
	return (args) => {
		if (!has(args, ...editOptions)) return {};
		return { files: has(args, ...scriptOptions) ? args.operands : args.operands.slice(1) };
	};
}

const allOperands: WrittenOperands = (args) => ({ files: args.operands });

const SED: CommandSpec = {
	short: "ef",
	attached: "iI",
	long: ["--expression", "--file", "--line-length"],
	written: inPlace(["i", "I", "--in-place"], ["e", "f", "--expression", "--file"]),
};

const COMMANDS: ReadonlyMap<string, CommandSpec> = new Map<string, CommandSpec>([
	["sed", SED],
	["gsed", SED],
	["perl", { short: "eEIMm", attached: "iFxdDC", stopAtOperand: true, written: inPlace(["i"], ["e", "E"]) }],
	["touch", { short: "rtdA", long: ["--reference", "--date", "--time"], written: allOperands }],
	["mkdir", { short: "m", long: ["--mode"], written: allOperands }],
	["rsync", {
		short: "eTfMB@",
		long: [
			"--rsh", "--exclude", "--exclude-from", "--include", "--include-from", "--filter", "--files-from",
			"--timeout", "--temp-dir", "--backup-dir", "--suffix", "--partial-dir", "--password-file", "--rsync-path",
			"--port", "--max-size", "--min-size", "--max-delete", "--max-alloc", "--modify-window", "--link-dest",
			"--compare-dest", "--copy-dest", "--bwlimit", "--contimeout", "--address", "--config", "--log-file",
			"--log-file-format", "--log-format", "--out-format", "--sockopts", "--iconv", "--chmod", "--chown",
			"--usermap", "--groupmap", "--remote-option", "--block-size", "--compress-level", "--compress-choice",
			"--checksum-choice", "--checksum-seed", "--skip-compress", "--protocol", "--stop-after", "--stop-at",
			"--time-limit", "--outbuf", "--info", "--debug", "--early-input", "--write-batch", "--only-write-batch",
			"--read-batch",
		],
		written: (args) => ({ files: args.operands.length > 1 ? args.operands.slice(-1) : [] }),
	}],
	["cp", {
		short: "t",
		long: ["--target-directory"],
		written: (args) => ({ directories: values(args, "t", "--target-directory") }),
	}],
	["mv", {
		short: "t",
		long: ["--target-directory"],
		written: (args) => ({ directories: values(args, "t", "--target-directory") }),
	}],
	["patch", {
		short: "iodpFzBDgVYr",
		long: [
			"--input", "--output", "--directory", "--strip", "--fuzz", "--suffix", "--prefix", "--ifdef", "--get",
			"--version-control", "--basename-prefix", "--reject-file", "--reject-format", "--quoting-style",
		],
		written: (args) => ({
			files: [
				...args.operands.slice(0, 1),
				...(has(args, "--dry-run") ? [] : values(args, "r", "--reject-file")),
			],
			directories: values(args, "d", "--directory"),
		}),
	}],
	["tar", {
		short: "fCbXTIKNVgHFL",
		long: [
			"--file", "--directory", "--exclude", "--exclude-from", "--exclude-tag", "--files-from", "--transform",
			"--xform", "--use-compress-program", "--newer", "--newer-mtime", "--after-date", "--label",
			"--listed-incremental", "--format", "--blocking-factor", "--record-size", "--owner", "--group", "--mode",
			"--mtime", "--strip-components", "--to-command", "--starting-file", "--index-file", "--warning",
			"--rmt-command", "--rsh-command", "--checkpoint-action", "--sort",
		],
		grouped: (word, position) => !word.startsWith("-")
			? position === 0
			: /^-[A-Za-z]*(?:f[A-Za-z]*C|C[A-Za-z]*f)[A-Za-z]*$/.test(word),
		written: (args) => (has(args, "x", "--extract", "--get")
			? { directories: values(args, "C", "--directory", "--one-top-level") }
			: {}),
	}],
	["unzip", {
		short: "dP",
		written: (args) => (has(args, "l", "t", "v", "p", "c", "z", "Z") ? {} : { directories: values(args, "d") }),
	}],
]);

function parseArguments(words: readonly Word[], spec: Options): Arguments {
	const options = new Map<string, Word[]>();
	const operands: Word[] = [];
	const add = (name: string, value?: Word): void => {
		const found = options.get(name) ?? [];
		if (value !== undefined) found.push(value);
		options.set(name, found);
	};
	let next = 0;
	let optionsEnded = false;
	for (let position = 0; next < words.length; position++) {
		const word = words[next++]!;
		const { text, index } = word;
		const grouped = !optionsEnded && spec.grouped?.(text, position) === true;
		if (!grouped && (optionsEnded || !text.startsWith("-") || text === "-")) {
			operands.push(word);
			optionsEnded ||= spec.stopAtOperand === true;
			continue;
		}
		if (text === "--") {
			optionsEnded = true;
			continue;
		}
		if (text.startsWith("--")) {
			const equals = text.indexOf("=");
			const name = equals < 0 ? text : text.slice(0, equals);
			if (equals >= 0) add(name, { text: text.slice(equals + 1), index });
			else add(name, spec.long?.includes(name) ? words[next++] : undefined);
			continue;
		}
		for (let k = text.startsWith("-") ? 1 : 0; k < text.length; k++) {
			const letter = text[k]!;
			const rest = text.slice(k + 1);
			if (spec.short?.includes(letter)) {
				if (grouped) {
					add(letter, words[next++]);
					continue;
				}
				add(letter, rest === "" ? words[next++] : { text: rest, index });
				break;
			}
			add(letter);
			if (spec.attached?.includes(letter)) {
				const suffix = words[next]?.text;
				if ((letter === "i" || letter === "I") && rest === "" && suffix !== undefined && /^(?:\.[^./][^/]*)?$/.test(suffix)) next++;
				break;
			}
		}
	}
	return { options, operands };
}

function commandWord(tokens: readonly string[], index: number): { word: string; end: number } {
	const joined = joinedWord(tokens, index);
	const source = tokenSource(tokens);
	const start = source?.starts[index];
	if (start === undefined) return joined;
	const token = tokens[index]!;
	const ansi = source?.text.startsWith("$'", start) ||
		(token.endsWith("=$") && source?.text[start + token.length] === "'");
	if (!ansi) return joined;
	const dollar = token === "$" ? 0 : token.length - 1;
	return { word: joined.word.slice(0, dollar) + joined.word.slice(dollar + 1), end: joined.end };
}

function simpleCommands(tokens: readonly string[]): Word[][] {
	const commands: Word[][] = [[]];
	for (let i = 0; i < tokens.length;) {
		const token = tokens[i]!;
		const current = commands.at(-1)!;
		const findParenthesis = (token === "(" || token === ")") &&
			isEscapedOrQuotedOperator(tokens, i) &&
			current.some((word) => word.text === "find") &&
			!current.some((word) => FIND_EXEC_FLAGS.has(word.text));
		if (findParenthesis) {
			i++;
			continue;
		}
		if (isShellOperator(tokens, i)) {
			const findTerminator = token === ";" &&
				isEscapedOrQuotedOperator(tokens, i) &&
				current.some((word) => word.text === "find") &&
				current.some((word) => FIND_EXEC_FLAGS.has(word.text));
			if (findTerminator) {
				current.push({ text: token, index: i });
				i++;
				continue;
			}
			if (token === "&" && tokens[i + 1]?.startsWith(">")) i++;
			else if (COMMAND_SEPARATORS.has(token) || token === "(" || token === ")") {
				commands.push([]);
				i++;
			} else {
				i++;
				while (tokens[i] === "&" || tokens[i] === "<") i++;
				if (i < tokens.length && !SHELL_OPERATORS.has(tokens[i]!)) i = joinedWord(tokens, i).end;
			}
			continue;
		}
		const { word, end } = commandWord(tokens, i);
		commands.at(-1)!.push({ text: word, index: i });
		i = end;
	}
	return commands.filter((command) => command.length > 0);
}

export function collectWrittenOperands(
	tokens: readonly string[],
	commandHead: (words: readonly string[], target: number) => { word: string; index: number } | null,
	findStartPaths: (words: string[], findIndex: number) => { roots: string[] },
): Map<number, string[]> {
	const written = new Map<number, string[]>();
	const visit = (command: readonly Word[], roots: readonly string[] | null): void => {
		const words = command.map((word) => word.text);
		const exec = words.findIndex((word) => FIND_EXEC_FLAGS.has(word));
		const head = commandHead(words, exec < 0 ? words.length - 1 : exec);
		if (head === null) return;
		if (head.word === "find") {
			const found = findStartPaths(words, head.index).roots;
			for (let j = head.index + 1; j < words.length; j++) {
				if (!FIND_EXEC_FLAGS.has(words[j]!)) continue;
				let end = j + 1;
				while (end < words.length && !["\\;", ";", "+"].includes(words[end]!)) end++;
				visit(command.slice(j + 1, end), found);
				j = end;
			}
			return;
		}
		const spec = COMMANDS.get(head.word);
		if (spec === undefined) return;
		const { files = [], directories = [] } = spec.written(parseArguments(command.slice(head.index + 1), spec));
		const add = ({ text, index }: Word, suffix: string): void => {
			const paths = roots !== null && text.includes("{}")
				? roots.map((root) => `${text.replace("{}", () => root)}/`)
				: [`${text}${suffix}`];
			written.set(index, [...(written.get(index) ?? []), ...paths]);
		};
		for (const file of files) add(file, "");
		for (const directory of directories) add(directory, "/");
	};
	for (const command of simpleCommands(tokens)) visit(command, null);
	return written;
}
