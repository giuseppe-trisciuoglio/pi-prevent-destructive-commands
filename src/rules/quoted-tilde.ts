import { HEREDOC_EXECUTOR_COMMANDS, QUOTED_COMMAND_WRAPPERS, SHELL_COMMANDS } from "../config";
import { joinedWord, tokenize } from "../tokenizer";

export const LINE_EXECUTORS: ReadonlySet<string> = new Set([
	...SHELL_COMMANDS,
	...HEREDOC_EXECUTOR_COMMANDS,
	...QUOTED_COMMAND_WRAPPERS,
	"exec", "su", "script", "tmux", "screen", "docker", "podman", "kubectl", "npx", "bunx", "concurrently",
	"hyperfine", "entr", "nodemon", "nodejs", "bun", "deno",
	"ash", "csh", "tcsh", "mksh", "rbash", "busybox", "nix-shell", "mosh", "autossh", "adb", "sem", "xterm",
	"watchexec", "at", "batch", "flock", "runuser", "sg",
	"trap", "alias", "mapfile", "readarray", "complete", "compgen", "bind",
	"wsl", "nu", "xonsh", "yash", "heroku", "pdsh", "pssh", "ansible", "pueue", "ts", "limactl",
]);

const INERT_COMMANDS: ReadonlySet<string> = new Set([
	"echo", "printf", "cat", "ls", "head", "tail", "wc", "grep", "sort", "uniq", "cut", "tr", "cd", "pwd",
	"true", "false", "mkdir", "touch", "tee", "read", "test", "[", "[[", ":",
]);

const PREFIX_WORDS: ReadonlySet<string> = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "{", "}"]);

const INERT_SEGMENT_STARTS: ReadonlySet<string> = new Set(["for", "done", "fi"]);

const DATA_CARRIER = /[$`|<>]/;

const ASSIGNMENT = /^[A-Za-z_]\w*\+?=/;

const EXPANSION_WITH_SPACE = /^[^}\s]*\s/;

const VERSION_CHARACTERS = "0123456789.";

function withoutVersion(name: string): string {
	let end = name.length;
	while (end > 0 && VERSION_CHARACTERS.includes(name[end - 1]!)) end--;
	return name.slice(0, end);
}

function hasSpacedAssignment(command: string): boolean {
	if (command.split("${").slice(1).some((part) => EXPANSION_WITH_SPACE.test(part))) return true;
	const tokens = tokenize(command);
	for (let index = 0; index < tokens.length; ) {
		const { word, end } = joinedWord(tokens, index);
		if (ASSIGNMENT.test(word) && /\s/.test(word)) return true;
		index = end;
	}
	return false;
}

function commandWord(segment: string): string | undefined {
	return segment.split(/\s+/).find((word) => word !== "" && !PREFIX_WORDS.has(word) && !ASSIGNMENT.test(word));
}

function isLineExecutor(word: string): boolean {
	const name = word.slice(word.lastIndexOf("/") + 1).toLowerCase().replace(/\.exe$/, "");
	return name !== "." && (LINE_EXECUTORS.has(name) || LINE_EXECUTORS.has(withoutVersion(name)));
}

export function lineMayExpandQuotedTilde(command: string): boolean {
	if (!command.includes("~")) return true;
	const text = command.replace(/\\\n/g, "").replace(/[\\'"]/g, "");
	if (text.includes("HOME") || hasSpacedAssignment(command)) return true;
	if (text.split(/[\s;&|()<>`{}=,]+/).some(isLineExecutor)) return true;
	const commandWords = text
		.replace(/[<>]&[\d-]/g, " ")
		.replace(/&>/g, ">")
		.split(/[;&|()`\n]/)
		.map(commandWord);
	if (commandWords.includes(".")) return true;
	if (!DATA_CARRIER.test(text)) return false;
	return commandWords.some((word) => word !== undefined && !INERT_COMMANDS.has(word) && !INERT_SEGMENT_STARTS.has(word));
}
