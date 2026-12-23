/** Detects destructive Docker operations (`docker rm`, `docker system prune`, ...). */

import { DOCKER_DESTRUCTIVE_COMPOUND, DOCKER_DESTRUCTIVE_SUBCOMMANDS, SHELL_OPERATORS } from "../config";
import { findSubcommandIndex, isRedirectionDescriptorAt, redirectionEndAt } from "./args";
import { isAttachedValue, transferAttachedValues } from "../tokenizer";
import { type CheckResult, SAFE, block } from "./types";

const DOCKER_SUBCOMMANDS: ReadonlySet<string> = new Set([
	...DOCKER_DESTRUCTIVE_SUBCOMMANDS,
	...[...DOCKER_DESTRUCTIVE_COMPOUND].map((compound) => compound.split(" ")[0]!),
	"compose",
	"context",
	"swarm",
]);
const COMPOSE_SUBCOMMANDS: ReadonlySet<string> = new Set(["down", "rm"]);
const DOCKER_SHORT_VALUE_OPTIONS: readonly string[] = ["-H", "-c", "-l"];
const DOCKER_LONG_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--host",
	"--context",
	"--log-level",
	"--config",
	"--tlscacert",
	"--tlscert",
	"--tlskey",
]);
const DOCKER_VALUELESS_OPTIONS: ReadonlySet<string> = new Set(["-D", "--debug", "--tls", "--tlsverify"]);
const COMPOSE_SHORT_VALUE_OPTIONS: readonly string[] = ["-f", "-p"];
const COMPOSE_LONG_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--file",
	"--project-name",
	"--profile",
	"--env-file",
	"--project-directory",
	"--ansi",
	"--progress",
	"--parallel",
]);
const COMPOSE_VALUELESS_OPTIONS: ReadonlySet<string> = new Set([
	"--all-resources",
	"--compatibility",
	"--dry-run",
	"--verbose",
]);
const REDIRECTION_OPERATORS: ReadonlySet<string> = new Set([">", ">>", "<", "<<", "2>", "2>>"]);
const VARIABLE_WORD = /^\$(?:[A-Za-z_]\w*|[@*0-9]|\{(?:[A-Za-z_]\w*(?:\[(?:[@*]|\d+)\])?|[@*0-9])\})$/;

function groupEnd(tokens: string[], open: number): number {
	let depth = 0;
	for (let position = open; position < tokens.length; position++) {
		if (tokens[position] === "(") depth++;
		if (tokens[position] === ")" && --depth === 0) return position;
	}
	return tokens.length;
}

function hasUnpairedBacktick(token: string): boolean {
	return token.split("`").length % 2 === 0;
}

function simpleCommandArgs(tokens: string[], start: number): string[] {
	const args: string[] = [];
	const sourceIndices: number[] = [];
	let position = start;
	const readWord = (): string | null => {
		let word = tokens[position];
		if (word === undefined) return null;
		const processSubstitution = (word === "<" || word === ">") && tokens[position + 1] === "(";
		if (SHELL_OPERATORS.has(word) && !processSubstitution) return null;
		position++;
		if (hasUnpairedBacktick(word)) {
			while (position < tokens.length && !hasUnpairedBacktick(tokens[position]!)) position++;
			position++;
			return word;
		}
		while ((processSubstitution || word.endsWith("$")) && tokens[position] === "(") {
			position = groupEnd(tokens, position) + 1;
			if (/^[/.]/.test(tokens[position] ?? "")) word += tokens[position++]!;
		}
		return processSubstitution ? "substitution" : word;
	};
	while (position < tokens.length) {
		if (isRedirectionDescriptorAt(tokens, position)) {
			position = redirectionEndAt(tokens, position);
			continue;
		}
		const sourceIndex = position;
		const word = readWord();
		if (word !== null) {
			sourceIndices.push(sourceIndex);
			args.push(word);
			continue;
		}
		if (tokens[position] === "&" && REDIRECTION_OPERATORS.has(tokens[position + 1] ?? "")) position++;
		if (!REDIRECTION_OPERATORS.has(tokens[position]!)) break;
		position++;
		if (["&", "|"].includes(tokens[position] ?? "")) position++;
		if (tokens[position] === "<" && tokens[position + 1] !== "(") position++;
		readWord();
	}
	transferAttachedValues(tokens, args, sourceIndices);
	return args;
}

/** Checks the arguments that follow `docker compose` / `docker-compose` (subcommand first). */
function checkComposeArgs(tokens: string[], start: number, label: string): CheckResult {
	const subcommandIndex = findAfterGlobalOptions(
		tokens,
		start,
		COMPOSE_SUBCOMMANDS,
		COMPOSE_SHORT_VALUE_OPTIONS,
		COMPOSE_LONG_VALUE_OPTIONS,
		COMPOSE_VALUELESS_OPTIONS,
	);
	if (subcommandIndex < 0) return SAFE;
	const composeSub = tokens[subcommandIndex];
	if (composeSub === "down" && removesVolumes(tokens, subcommandIndex + 1)) {
		return block(`${label} down -v/--volumes removes volumes with data loss risk`);
	}
	if (composeSub === "rm") {
		return block(`${label} rm removes stopped containers`);
	}
	return SAFE;
}

function findAfterGlobalOptions(
	tokens: string[],
	start: number,
	verbs: ReadonlySet<string>,
	shortValueOptions: readonly string[],
	longValueOptions: ReadonlySet<string>,
	valuelessOptions: ReadonlySet<string>,
): number {
	let position = start;
	while (position < tokens.length) {
		const arg = tokens[position]!;
		if (!arg || SHELL_OPERATORS.has(arg)) break;
		if (valuelessOptions.has(arg) || VARIABLE_WORD.test(arg)) {
			position++;
			continue;
		}
		const equals = arg.indexOf("=");
		const optionName = equals < 0 ? arg : arg.slice(0, equals);
		if (longValueOptions.has(optionName)) {
			if (equals < 0) {
				if (position + 1 >= tokens.length || SHELL_OPERATORS.has(tokens[position + 1]!)) break;
				position += 2;
			} else {
				position += isAttachedValue(tokens, position + 1) && !verbs.has(tokens[position + 1]!) ? 2 : 1;
			}
			continue;
		}
		const shortOption = shortValueOptions.find((option) => arg.startsWith(option));
		if (shortOption === undefined) break;
		if (arg === shortOption) {
			if (position + 1 >= tokens.length || SHELL_OPERATORS.has(tokens[position + 1]!)) break;
			position += 2;
		} else {
			position++;
		}
	}
	return findSubcommandIndex(tokens, position, verbs);
}

function removesVolumes(tokens: string[], start: number): boolean {
	for (let position = start; position < tokens.length; position++) {
		const arg = tokens[position]!;
		if (arg === "--volumes" || arg === "--volumes=true") return true;
		if (arg === "--volumes=false" || !arg.startsWith("-") || arg.startsWith("--")) continue;
		const cluster = arg.slice(1);
		for (let index = 0; index < cluster.length; index++) {
			const option = cluster[index];
			if (option === "v") {
				if (cluster.slice(index + 1) === "=false") break;
				return true;
			}
			if (option === "t") break;
		}
	}
	return false;
}

/** Checks the legacy standalone `docker-compose` binary, an alias for `docker compose`. */
export function checkDockerCompose(tokens: string[], i: number): CheckResult {
	return checkComposeArgs(simpleCommandArgs(tokens, i + 1), 0, "docker-compose");
}

export function checkDocker(allTokens: string[], i: number): CheckResult {
	const tokens = simpleCommandArgs(allTokens, i + 1);
	const subcommandIndex = findAfterGlobalOptions(
		tokens,
		0,
		DOCKER_SUBCOMMANDS,
		DOCKER_SHORT_VALUE_OPTIONS,
		DOCKER_LONG_VALUE_OPTIONS,
		DOCKER_VALUELESS_OPTIONS,
	);
	if (subcommandIndex < 0) return SAFE;
	const sub1 = tokens[subcommandIndex]!;
	const sub2 = tokens[subcommandIndex + 1];

	if (sub2 !== undefined) {
		const compound = `${sub1} ${sub2}`;
		if (DOCKER_DESTRUCTIVE_COMPOUND.has(compound)) {
			return block(`destructive Docker operation: docker ${compound}`);
		}
	}
	if (DOCKER_DESTRUCTIVE_SUBCOMMANDS.has(sub1)) {
		return block(`destructive Docker operation: docker ${sub1}`);
	}
	if (sub1 === "compose") {
		const r = checkComposeArgs(tokens, subcommandIndex + 1, "docker compose");
		if (r.dangerous) return r;
	}
	if (sub1 === "context" && sub2 === "rm") {
		return block("docker context rm removes Docker contexts");
	}
	if (sub1 === "swarm" && sub2 === "leave" && (allTokens.includes("--force", i + 1) || tokens.includes("-f", subcommandIndex + 2))) {
		return block("docker swarm leave -f/--force forcibly removes the node from the swarm");
	}
	return SAFE;
}
