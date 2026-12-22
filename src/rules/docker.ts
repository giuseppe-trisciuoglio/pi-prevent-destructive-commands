/** Detects destructive Docker operations (`docker rm`, `docker system prune`, ...). */

import { DOCKER_DESTRUCTIVE_COMPOUND, DOCKER_DESTRUCTIVE_SUBCOMMANDS, SHELL_OPERATORS } from "../config";
import { findSubcommandIndex } from "./args";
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
const DOCKER_VALUELESS_OPTIONS: ReadonlySet<string> = new Set(["-D", "--tls", "--tlsverify"]);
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
const NO_VALUELESS_OPTIONS: ReadonlySet<string> = new Set();

/** Checks the arguments that follow `docker compose` / `docker-compose` (subcommand first). */
function checkComposeArgs(tokens: string[], start: number, label: string): CheckResult {
	const subcommandIndex = findAfterGlobalOptions(
		tokens,
		start,
		COMPOSE_SUBCOMMANDS,
		COMPOSE_SHORT_VALUE_OPTIONS,
		COMPOSE_LONG_VALUE_OPTIONS,
		NO_VALUELESS_OPTIONS,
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
		if (valuelessOptions.has(arg)) {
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
				position++;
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
		if (!arg || SHELL_OPERATORS.has(arg)) return false;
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
	return checkComposeArgs(tokens, i + 1, "docker-compose");
}

export function checkDocker(tokens: string[], i: number): CheckResult {
	const subcommandIndex = findAfterGlobalOptions(
		tokens,
		i + 1,
		DOCKER_SUBCOMMANDS,
		DOCKER_SHORT_VALUE_OPTIONS,
		DOCKER_LONG_VALUE_OPTIONS,
		DOCKER_VALUELESS_OPTIONS,
	);
	if (subcommandIndex < 0) return SAFE;
	const sub1 = tokens[subcommandIndex]!;
	const sub2 = tokens[subcommandIndex + 1];
	const rest = tokens.slice(subcommandIndex + 1);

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
	if (sub1 === "swarm" && sub2 === "leave" && rest.includes("--force")) {
		return block("docker swarm leave --force forcibly removes the node from the swarm");
	}
	return SAFE;
}
