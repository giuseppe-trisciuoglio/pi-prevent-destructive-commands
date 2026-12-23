/**
 * Shared helpers for the standalone test scripts. Does not depend on pi.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { checkTokens, type CheckResult } from "../src/checker";
import { PROJECT_CONFIG_RELATIVE_PATH, resetProjectConfigCache } from "../src/project-config";
import { tokenize } from "../src/tokenizer";

/**
 * Compares two values via `JSON.stringify` and either prints `✓ name` on
 * success or `✗ name: expected … got …` on mismatch. Failures are counted
 * process-wide; scripts read the total with `checkFailures()` at the end.
 */
let checkFailuresCount = 0;

export function check(name: string, actual: unknown, expected: unknown): boolean {
	const ok = JSON.stringify(actual) === JSON.stringify(expected);
	if (ok) {
		console.log(`✓ ${name}`);
	} else {
		checkFailuresCount++;
		console.error(`✗ ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
	}
	return ok;
}

/** Number of failed `check` calls so far in this process. */
export function checkFailures(): number {
	return checkFailuresCount;
}

/** Creates a temp project dir, optionally writing the project config into it. */
export function makeProject(content?: string, prefix = "pdc-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	if (content !== undefined) {
		mkdirSync(join(dir, ".pi"), { recursive: true });
		writeFileSync(join(dir, ...PROJECT_CONFIG_RELATIVE_PATH.split("/")), content);
	}
	resetProjectConfigCache();
	return dir;
}

/**
 * Runs a command through the destructive-command checker for a given cwd and
 * returns whether it was blocked. Mirrors what the `tool_call` handler does
 * for `bash` tool calls so opt-out flags can be unit-tested end-to-end.
 */
export function isBlocked(command: string, cwd: string, gitGuardsEnabled: boolean): boolean {
	return checkTokens(tokenize(command), cwd, 0, false, cwd, { gitGuardsEnabled }).dangerous;
}

export interface CheckCase {
	command: string;
	expectBlocked: boolean;
	note?: string;
}

/**
 * Runs each case through `run`, prints PASS/FAIL lines and a summary, and
 * exits with status 1 when any case fails. `label` renders the command for
 * output (e.g. first line only for multi-line heredoc commands).
 */
export function runCheckCases(
	cases: readonly CheckCase[],
	run: (command: string) => CheckResult,
	label: (command: string) => string = (command) => command,
): void {
	let passed = 0;
	let failed = 0;

	for (const c of cases) {
		const result = run(c.command);
		const blocked = result.dangerous;
		const ok = blocked === c.expectBlocked;
		const status = ok ? "PASS" : "FAIL";
		if (ok) passed++;
		else failed++;
		const tag = c.expectBlocked ? "block " : "allow";
		const note = c.note ? `  (${c.note})` : "";
		const reason = blocked && !ok ? `  -> ${result.reason}` : "";
		console.log(`${status}  [${tag}]  ${label(c.command)}${note}${reason}`);
	}

	console.log("");
	console.log(`Result: ${passed} passed, ${failed} failed out of ${cases.length} cases.`);
	if (failed > 0) process.exit(1);
}

/**
 * Runs an assertion-style test in its own temp directory and cleans up
 * afterward. Prints `PASS  <name>` on success. Catches rejections and exits
 * the process with status 1 so a single failure short-circuits the run, like
 * the test scripts already did.
 */
export async function runIsolatedTest(name: string, body: (root: string) => Promise<void>): Promise<void> {
	async function main(): Promise<void> {
		const root = mkdtempSync(join(tmpdir(), "pdc-isolated-"));
		try {
			await body(root);
			console.log(`PASS  ${name}`);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	}

	main().catch((error: unknown) => {
		console.error(error);
		process.exit(1);
	});
}

export interface RecordedNotification {
	message: string;
	type: string;
}

export type FakeCommandHandler = (args: string, ctx: unknown) => Promise<void> | void;

export interface FakePi {
	commands: Map<string, { description?: string; handler: FakeCommandHandler }>;
	registerCommand: (name: string, options: { description?: string; handler: FakeCommandHandler }) => void;
}

export function fakePi(): FakePi {
	const commands = new Map<string, { description?: string; handler: FakeCommandHandler }>();
	return {
		commands,
		registerCommand: (name, options) => {
			commands.set(name, options);
		},
	};
}

export function fakeCtx(cwd: string) {
	const notifications: RecordedNotification[] = [];
	return {
		notifications,
		ctx: { cwd, ui: { notify: (message: string, type = "info") => notifications.push({ message, type }) } },
	};
}

export interface CommandHarness {
	handler: FakeCommandHandler;
	ctx: { cwd: string; ui: { notify: (message: string, type?: string) => void } };
	notifications: RecordedNotification[];
}

export function setupCommandHarness(
	project: string,
	commandName: string,
	register: (pi: FakePi) => void,
): CommandHarness {
	const pi = fakePi();
	register(pi);
	check(`command registered as ${commandName}`, pi.commands.has(commandName), true);
	check("command has a description", typeof pi.commands.get(commandName)?.description, "string");

	const handler = pi.commands.get(commandName)!.handler;
	const { ctx, notifications } = fakeCtx(project);
	ctx.cwd = project;

	return { handler, ctx, notifications };
}

export function checkUnknownArgument(
	handler: FakeCommandHandler,
	ctx: unknown,
	notifications: RecordedNotification[],
): void {
	const before = notifications.length;
	handler("bogus", ctx);
	check("unknown arg notifies once", notifications.length, before + 1);
	const last = notifications[notifications.length - 1];
	check("unknown arg shows usage", last.message.includes("Usage:"), true);
	check("unknown arg notification is an error", last.type, "error");
}

export interface ConfigFileStatus {
	fileExists: boolean;
	fileValid: boolean;
}

export function checkFileStatusOnInvalidConfig<T extends ConfigFileStatus>(
	label: string,
	statusFn: (cwd: string) => T,
	extra?: (status: T) => void,
): void {
	const project = makeProject("{ not json");
	try {
		const status = statusFn(project);
		extra?.(status);
		check(`${label}: invalid JSON → fileExists true`, status.fileExists, true);
		check(`${label}: invalid JSON → fileValid false`, status.fileValid, false);
	} finally {
		rmSync(project, { recursive: true, force: true });
	}
}

export function finishTest(label: string): void {
	if (checkFailures() > 0) {
		console.error(`\n${checkFailures()} ${label} test(s) failed.`);
		process.exit(1);
	} else {
		console.log(`\nAll ${label} tests passed.`);
	}
}

const TIMING_MIN_RUNS = 5;
const TIMING_MAX_RUNS = 40;
const TIMING_ABSOLUTE_LIMIT_MS = 10_000;
const TIMING_TOTAL_LIMIT_MS = 20_000;

function scalingIsLinear(smallSize: number, largeSize: number, smallMs: number, largeMs: number): boolean {
	const sizeRatio = largeSize / smallSize;
	return largeMs <= TIMING_ABSOLUTE_LIMIT_MS && largeMs <= smallMs * sizeRatio * 2;
}

export function hasLinearScaling(run: (size: number) => unknown, smallSize: number, largeSize: number): boolean {
	let smallMs = Number.POSITIVE_INFINITY;
	let largeMs = Number.POSITIVE_INFINITY;
	const totalStarted = performance.now();
	for (let attempt = 0; attempt < TIMING_MAX_RUNS; attempt++) {
		const smallStarted = performance.now();
		run(smallSize);
		const smallElapsed = performance.now() - smallStarted;
		if (smallElapsed > TIMING_ABSOLUTE_LIMIT_MS || performance.now() - totalStarted > TIMING_TOTAL_LIMIT_MS) return false;
		smallMs = Math.min(smallMs, smallElapsed);
		const largeStarted = performance.now();
		run(largeSize);
		const largeElapsed = performance.now() - largeStarted;
		if (largeElapsed > TIMING_ABSOLUTE_LIMIT_MS || performance.now() - totalStarted > TIMING_TOTAL_LIMIT_MS) return false;
		largeMs = Math.min(largeMs, largeElapsed);
		if (attempt + 1 >= TIMING_MIN_RUNS && scalingIsLinear(smallSize, largeSize, smallMs, largeMs)) return true;
	}
	return false;
}

export async function hasLinearScalingAsync(
	run: (size: number) => Promise<unknown>,
	smallSize: number,
	largeSize: number,
): Promise<boolean> {
	let smallMs = Number.POSITIVE_INFINITY;
	let largeMs = Number.POSITIVE_INFINITY;
	const totalStarted = performance.now();
	for (let attempt = 0; attempt < TIMING_MAX_RUNS; attempt++) {
		const smallStarted = performance.now();
		await run(smallSize);
		const smallElapsed = performance.now() - smallStarted;
		if (smallElapsed > TIMING_ABSOLUTE_LIMIT_MS || performance.now() - totalStarted > TIMING_TOTAL_LIMIT_MS) return false;
		smallMs = Math.min(smallMs, smallElapsed);
		const largeStarted = performance.now();
		await run(largeSize);
		const largeElapsed = performance.now() - largeStarted;
		if (largeElapsed > TIMING_ABSOLUTE_LIMIT_MS || performance.now() - totalStarted > TIMING_TOTAL_LIMIT_MS) return false;
		largeMs = Math.min(largeMs, largeElapsed);
		if (attempt + 1 >= TIMING_MIN_RUNS && scalingIsLinear(smallSize, largeSize, smallMs, largeMs)) return true;
	}
	return false;
}