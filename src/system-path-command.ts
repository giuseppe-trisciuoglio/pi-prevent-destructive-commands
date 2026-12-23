import { basename, dirname } from "node:path";

const SYSTEM_PATH_DIRECTORIES: ReadonlySet<string> = new Set([
	"/bin",
	"/sbin",
	"/usr/bin",
	"/usr/sbin",
	"/usr/local/bin",
	"/usr/local/sbin",
	"/opt/homebrew/bin",
	"/opt/homebrew/sbin",
]);

export function systemPathCommandName(word: string): string | null {
	if (!word.startsWith("/")) return null;
	if (word.includes("..")) return null;
	const name = basename(word);
	const directory = dirname(word);
	return SYSTEM_PATH_DIRECTORIES.has(directory) ? name : null;
}
