/** Detects destructive Docker operations (`docker rm`, `docker system prune`, ...). */

import { DOCKER_DESTRUCTIVE_COMPOUND, DOCKER_DESTRUCTIVE_SUBCOMMANDS } from "../config";
import { type CheckResult, SAFE, block } from "./types";

/** Checks the arguments that follow `docker compose` / `docker-compose` (subcommand first). */
function checkComposeArgs(args: string[], label: string): CheckResult {
	const composeSub = args[0];
	if (composeSub === "down" && args.includes("-v")) {
		return block(`${label} down -v removes volumes with data loss risk`);
	}
	if (composeSub === "rm") {
		return block(`${label} rm removes stopped containers`);
	}
	return SAFE;
}

/** Checks the legacy standalone `docker-compose` binary, an alias for `docker compose`. */
export function checkDockerCompose(tokens: string[], i: number): CheckResult {
	return checkComposeArgs(tokens.slice(i + 1), "docker-compose");
}

export function checkDocker(tokens: string[], i: number): CheckResult {
	if (i + 1 >= tokens.length) return SAFE;
	const sub1 = tokens[i + 1];
	const rest = tokens.slice(i + 2);

	if (i + 2 < tokens.length) {
		const compound = `${sub1} ${tokens[i + 2]}`;
		if (DOCKER_DESTRUCTIVE_COMPOUND.has(compound)) {
			return block(`destructive Docker operation: docker ${compound}`);
		}
	}
	if (DOCKER_DESTRUCTIVE_SUBCOMMANDS.has(sub1)) {
		return block(`destructive Docker operation: docker ${sub1}`);
	}
	if (sub1 === "compose" && i + 2 < tokens.length) {
		const r = checkComposeArgs(tokens.slice(i + 2), "docker compose");
		if (r.dangerous) return r;
	}
	if (sub1 === "context" && i + 2 < tokens.length && tokens[i + 2] === "rm") {
		return block("docker context rm removes Docker contexts");
	}
	if (
		sub1 === "swarm" &&
		i + 2 < tokens.length &&
		tokens[i + 2] === "leave" &&
		rest.includes("--force")
	) {
		return block("docker swarm leave --force forcibly removes the node from the swarm");
	}
	return SAFE;
}
