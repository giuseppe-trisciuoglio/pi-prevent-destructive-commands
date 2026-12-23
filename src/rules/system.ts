/** Detects destructive system commands (`crontab -r`, `shutdown`, ...). */

import {
	POWER_COMMANDS,
	SHELL_OPERATORS,
	SYSTEMCTL_FLAG_OPTIONS,
	SYSTEMCTL_POWER_VERBS,
	SYSTEMCTL_VALUE_OPTIONS,
} from "../config";
import { isRunAsCommand } from "../cwd-tracking";
import { findSubcommandIndex, argumentIndicesAroundRedirections, isOption, redirectionEndAt } from "./args";
import { isAttachedValue, joinedWord } from "../tokenizer";
import { hasUnverifiableWrapperWords, isWrappedCommandWord } from "./workdir-guard";
import { type CheckResult, SAFE, block } from "./types";

const CRONTAB_REMOVE_REASON = "crontab -r removes every cron job of the user without confirmation";

const POWER_REASON = "this command powers off, reboots or suspends the host and would kill the unattended agent session";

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
	const indices = argumentIndicesAroundRedirections(tokens, i + 1);
	for (let k = 0; k < indices.length; k++) {
		const arg = tokens[indices[k]!]!;
		if (arg === "--") break;
		if (!arg.startsWith("-") || arg.startsWith("--") || arg === "-") continue;
		const scan = scanShortCluster(arg);
		if (scan.hasRemove) return block(CRONTAB_REMOVE_REASON);
		if (scan.consumesNext) k++;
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

export function isSystemctlCommandWord(token: string): boolean {
	return commandBasename(token) === "systemctl";
}

export function isInitCommandWord(token: string): boolean {
	const name = commandBasename(token);
	return name === "init" || name === "telinit";
}

/** Blocks `shutdown`, `reboot`, `poweroff` and `halt` when `tokens[i]` is the command being run. */
export function checkPowerCommand(tokens: string[], i: number): CheckResult {
	if (!isPowerCommandWord(tokens[i])) return SAFE;
	return isRunAsCommand(tokens, i) ? block(POWER_REASON) : SAFE;
}

const PLAIN_OPERAND = /^[A-Za-z-]+$/;

type SystemctlOptionKind = "flag" | "separate-value" | "unknown";

function systemctlOptionKind(word: string): SystemctlOptionKind {
	if (word.startsWith("--")) {
		const equals = word.indexOf("=");
		const name = equals === -1 ? word : word.slice(0, equals);
		if (SYSTEMCTL_VALUE_OPTIONS.has(name)) return equals === -1 ? "separate-value" : "flag";
		return SYSTEMCTL_FLAG_OPTIONS.has(name) ? "flag" : "unknown";
	}
	for (let k = 1; k < word.length; k++) {
		const option = `-${word[k]}`;
		if (SYSTEMCTL_VALUE_OPTIONS.has(option)) return k === word.length - 1 ? "separate-value" : "flag";
		if (!SYSTEMCTL_FLAG_OPTIONS.has(option)) return "unknown";
	}
	return "flag";
}

function systemctlPowerVerbInWord(tokens: string[], start: number, end: number): number {
	for (let k = start; k < end; k++) {
		if (SYSTEMCTL_POWER_VERBS.has(tokens[k]!)) return k;
	}
	return -1;
}

function findSystemctlPowerVerb(tokens: string[], start: number): number {
	let optionsEnded = false;
	for (let j = start; j < tokens.length;) {
		const afterRedirect = redirectionEndAt(tokens, j);
		if (afterRedirect !== j) {
			j = afterRedirect;
			continue;
		}
		const arg = tokens[j]!;
		if (!arg || SHELL_OPERATORS.has(arg)) return -1;
		if (!optionsEnded && arg === "--") {
			optionsEnded = true;
			j = joinedWord(tokens, j).end;
			continue;
		}
		if (!optionsEnded && isOption(arg)) {
			const word = joinedWord(tokens, j);
			const kind = systemctlOptionKind(word.word);
			if (kind === "unknown") return findSubcommandIndex(tokens, j, SYSTEMCTL_POWER_VERBS);
			if (kind === "separate-value") {
				let valueIndex = word.end;
				for (;;) {
					const afterValueRedirect = redirectionEndAt(tokens, valueIndex);
					if (afterValueRedirect === valueIndex) break;
					valueIndex = afterValueRedirect;
				}
				const value = tokens[valueIndex];
				if (!value || SHELL_OPERATORS.has(value)) return -1;
				const valueWord = joinedWord(tokens, valueIndex);
				const powerVerb = systemctlPowerVerbInWord(tokens, valueIndex, valueWord.end);
				if (powerVerb !== -1) return powerVerb;
				j = valueWord.end;
				continue;
			}
			const powerVerb = systemctlPowerVerbInWord(tokens, j + 1, word.end);
			if (powerVerb !== -1) return powerVerb;
			j = word.end;
			continue;
		}
		if (SYSTEMCTL_POWER_VERBS.has(arg)) return j;
		return PLAIN_OPERAND.test(joinedWord(tokens, j).word) ? -1 : findSubcommandIndex(tokens, start, SYSTEMCTL_POWER_VERBS);
	}
	return -1;
}

export function checkSystemctlPowerCommand(tokens: string[], i: number): CheckResult {
	if (!isRunAsCommand(tokens, i)) return SAFE;
	return findSystemctlPowerVerb(tokens, i + 1) === -1 ? SAFE : block(POWER_REASON);
}

function firstInitOperand(tokens: string[], start: number): string | undefined {
	let j = start;
	while (j < tokens.length) {
		const afterRedirect = redirectionEndAt(tokens, j);
		if (afterRedirect !== j) {
			j = afterRedirect;
			continue;
		}
		const arg = tokens[j];
		if (!arg || SHELL_OPERATORS.has(arg)) return undefined;
		if (!arg.startsWith("-")) return arg;
		if (arg === "-t" || isAttachedValue(tokens, j + 1)) {
			const value = tokens[j + 1];
			if (!value || SHELL_OPERATORS.has(value)) return undefined;
			j += 2;
			continue;
		}
		j++;
	}
	return undefined;
}

export function checkInitPowerCommand(tokens: string[], i: number): CheckResult {
	if (!isRunAsCommand(tokens, i)) return SAFE;
	const runlevel = isWrappedCommandWord(tokens, i)
		? firstInitOperand(tokens, i + 1)
		: hasUnverifiableWrapperWords(tokens, i) ? tokens[i + 1] : undefined;
	return runlevel === "0" || runlevel === "6" ? block(POWER_REASON) : SAFE;
}
