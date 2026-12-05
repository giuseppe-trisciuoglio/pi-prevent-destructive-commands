/** Detects destructive system commands (`crontab -r`, `shutdown`, ...). */

import { POWER_COMMANDS, SHELL_OPERATORS, WRAPPER_COMMANDS } from "../config";
import { isCommandPosition } from "../cwd-tracking";
import { type CheckResult, SAFE, block } from "./types";

const CRONTAB_REMOVE_REASON = "crontab -r removes every cron job of the user without confirmation";

const POWER_REASON =
	"shutdown/reboot/poweroff/halt powers off or reboots the host and would kill the unattended agent session";

/** Result of scanning one short-option cluster such as `-ri` or `-urobert`. */
interface ClusterScan {
	hasRemove: boolean;
	/** True when the next token is the value of a trailing `u` option. */
	consumesNext: boolean;
}

/** Scans the flags after the leading dash; everything after `u` is the user name, not more flags. */
function scanShortCluster(cluster: string): ClusterScan {
	for (let k = 1; k < cluster.length; k++) {
		const flag = cluster[k];
		if (flag === "r") return { hasRemove: true, consumesNext: false };
		if (flag === "u") return { hasRemove: false, consumesNext: k === cluster.length - 1 };
	}
	return { hasRemove: false, consumesNext: false };
}

/** Checks `crontab` arguments up to the first shell operator, ignoring file operands and option values. */
export function checkCrontab(tokens: string[], i: number): CheckResult {
	for (let j = i + 1; j < tokens.length; j++) {
		const arg = tokens[j];
		if (SHELL_OPERATORS.has(arg) || arg === "--") break;
		if (!arg.startsWith("-") || arg.startsWith("--") || arg === "-") continue;
		const scan = scanShortCluster(arg);
		if (scan.hasRemove) return block(CRONTAB_REMOVE_REASON);
		if (scan.consumesNext) j++;
	}
	return SAFE;
}

/** Last path segment of a command word (`/sbin/shutdown` -> `shutdown`). */
function commandBasename(token: string): string {
	return token.slice(token.lastIndexOf("/") + 1);
}

/** Whether the token is a power verb, optionally path-qualified. */
export function isPowerCommandWord(token: string): boolean {
	return POWER_COMMANDS.has(commandBasename(token));
}

/**
 * Whether `tokens[i]` is run as a command: either the command word of its simple
 * command, or anywhere after a wrapper (`sudo -u root poweroff`) because wrapper
 * option values cannot be told apart from the command. Conservative on purpose.
 */
function isRunAsCommand(tokens: string[], i: number): boolean {
	if (isCommandPosition(tokens, i)) return true;
	for (let k = i - 1; k >= 0 && !SHELL_OPERATORS.has(tokens[k]); k--) {
		if (WRAPPER_COMMANDS.has(tokens[k]) && isCommandPosition(tokens, k)) return true;
	}
	return false;
}

/** Blocks `shutdown`, `reboot`, `poweroff` and `halt` when `tokens[i]` is the command being run. */
export function checkPowerCommand(tokens: string[], i: number): CheckResult {
	if (!isPowerCommandWord(tokens[i])) return SAFE;
	return isRunAsCommand(tokens, i) ? block(POWER_REASON) : SAFE;
}
