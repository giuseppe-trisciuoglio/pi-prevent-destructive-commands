/** Detects destructive system commands (`crontab -r`, ...). */

import { SHELL_OPERATORS } from "../config";
import { type CheckResult, SAFE, block } from "./types";

const CRONTAB_REMOVE_REASON = "crontab -r removes every cron job of the user without confirmation";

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
