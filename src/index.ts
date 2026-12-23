import {
	isToolCallEventType,
	type ExtensionAPI,
	type ExtensionContext,
	type ToolCallEvent,
	type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { relative } from "node:path";
import { checkCommand } from "./checker";
import { findNewSourceComments, sourceCommentBlockReason } from "./comment-guard";
import { ENABLE_GIT_ADD_COMMIT_BLOCK } from "./config";
import {
	DRIZZLE_MIGRATION_BLOCK_REASON,
	findDrizzleMigrationDirectories,
	isDrizzleMigrationPath,
	isPotentialMigrationMutation,
} from "./migration-guard";
import { findNxConfigurationMutation, NX_CONFIG_BLOCK_REASON } from "./nx-guard";
import { extractPatchPaths, pathsWrittenByTool } from "./patch-paths";
import {
	CONFIG_MUTATING_COMMAND,
	DEFAULT_PROJECT_CONFIG,
	PROJECT_CONFIG_BLOCK_REASON,
	PROJECT_CONFIG_RELATIVE_PATH,
	commandReferencesProjectConfig,
	loadProjectConfig,
} from "./project-config";
import { tokenize } from "./tokenizer";
import { checkCommandWorkdir, checkToolInputWorkdir } from "./rules/workdir-guard";
import { registerGitGuardsCommand } from "./git-guards-command";
import { readOnlyBlockResult, registerReadOnlyCommand } from "./read-only-command";
import { mcpGuardBlockResult, registerMcpGuardCommand } from "./mcp-guard-command";
import { registerNetworkGuardCommand } from "./network-guard-command";
import { registerWorkdirGuardCommand } from "./workdir-guard-command";

function pathsFromPatch(patch: string): string[] {
	return extractPatchPaths(patch, [
		/^(?:---|\+\+\+)\s+(?:[ab]\/)?([^\t\n]+)$/gm,
		/^\*\*\* (?:Add|Delete|Update|Move to) File: (.+)$/gm,
	]);
}

function pathsWrittenByToolInput(toolName: string, input: Record<string, unknown>): string[] {
	return pathsWrittenByTool(toolName, input, pathsFromPatch, [
		{ suffix: "rename_refactoring", read: (i) => (typeof i.pathInProject === "string" ? i.pathInProject : undefined) },
	]);
}

function commandReferencesMigrationPath(command: string, cwd: string, migrationDirectories: readonly string[]): boolean {
	const normalizedCommand = command.replaceAll("\\", "/");
	return migrationDirectories.some((directory) => {
		const relativeDirectory = relative(cwd, directory).replaceAll("\\", "/");
		const absoluteDirectory = directory.replaceAll("\\", "/");
		return (
			normalizedCommand.includes(absoluteDirectory) ||
			normalizedCommand.includes(relativeDirectory) ||
			normalizedCommand.includes(`./${relativeDirectory}`)
		);
	}) || tokenize(command).some((token) =>
		!token.startsWith("-") && isDrizzleMigrationPath(token, cwd, migrationDirectories),
	);
}

const ANALYSIS_FAILURE_BLOCK_REASON =
	"[prevent-destructive-commands] Blocked: the prevent-destructive-commands extension could not analyze this tool call because of an internal error. Please report this command to the maintainers.";

export default function (pi: ExtensionAPI) {
	registerGitGuardsCommand(pi);
	registerReadOnlyCommand(pi);
	registerWorkdirGuardCommand(pi);
	registerNetworkGuardCommand(pi);
	registerMcpGuardCommand(pi);

	async function analyzeToolCall(
		event: ToolCallEvent,
		ctx: ExtensionContext,
	): Promise<ToolCallEventResult | undefined> {
		const projectConfig = ctx.cwd
			? loadProjectConfig(ctx.cwd)
			: DEFAULT_PROJECT_CONFIG;

		const readOnlyBlock = readOnlyBlockResult(event.toolName, projectConfig);
		if (readOnlyBlock) {
			return readOnlyBlock;
		}

		const mcpBlock = mcpGuardBlockResult(event.toolName, projectConfig);
		if (mcpBlock) {
			return mcpBlock;
		}

		// The per-project opt-out file is user-only: the agent must never create
		// or edit it, neither through the writing tools nor through bash.
		if (isToolCallEventType("bash", event)) {
			const command = event.input.command;
			if (
				typeof command === "string" &&
				CONFIG_MUTATING_COMMAND.test(command) &&
				commandReferencesProjectConfig(command)
			) {
				return { block: true, reason: PROJECT_CONFIG_BLOCK_REASON };
			}
		} else {
			const input = event.input as Record<string, unknown>;
			const touchedConfig = pathsWrittenByToolInput(event.toolName, input).some(
				(path) => path.replaceAll("\\", "/").replace(/^\.\//, "") === PROJECT_CONFIG_RELATIVE_PATH,
			);
			if (touchedConfig) {
				return { block: true, reason: PROJECT_CONFIG_BLOCK_REASON };
			}
		}

		const nxConfigurationPath = await findNxConfigurationMutation(
			event.toolName,
			event.input as Record<string, unknown>,
			ctx.cwd,
		);
		if (nxConfigurationPath) {
			return { block: true, reason: NX_CONFIG_BLOCK_REASON };
		}

		if (!projectConfig.disableCommentGuard) {
			const commentViolation = await findNewSourceComments(
				event.toolName,
				event.input as Record<string, unknown>,
				ctx.cwd,
			);
			if (commentViolation) {
				return { block: true, reason: sourceCommentBlockReason(commentViolation) };
			}
		}

		const migrationDirectories = await findDrizzleMigrationDirectories(ctx.cwd);

		if (migrationDirectories.length > 0) {
			if (isToolCallEventType("bash", event)) {
				const command = event.input.command;
				if (
					typeof command === "string" &&
					isPotentialMigrationMutation(command) &&
					commandReferencesMigrationPath(command, ctx.cwd, migrationDirectories)
				) {
					return { block: true, reason: DRIZZLE_MIGRATION_BLOCK_REASON };
				}
			} else {
				const input = event.input as Record<string, unknown>;
				const protectedPath = pathsWrittenByToolInput(event.toolName, input).find((path) =>
					isDrizzleMigrationPath(path, ctx.cwd, migrationDirectories),
				);
				if (protectedPath) {
					return { block: true, reason: DRIZZLE_MIGRATION_BLOCK_REASON };
				}
			}
		}

		if (!projectConfig.disableWorkdirGuard) {
			const input = event.input as Record<string, unknown>;
			const isShellTool = event.toolName === "bash" || event.toolName === "powershell";

			if (isShellTool) {
				const command = input.command;
				if (typeof command === "string" && command.length > 0) {
					const workdirBlock = checkCommandWorkdir(command, ctx.cwd, 0, true, event.toolName === "powershell");
					if (workdirBlock.dangerous) {
						return { block: true, reason: `[prevent-destructive-commands] Blocked: ${workdirBlock.reason}` };
					}
				}
			} else {
				const extraPaths: string[] = [];
				if (typeof input.path === "string") {
					extraPaths.push(input.path);
				}
				const workdirBlock = checkToolInputWorkdir(
					event.toolName,
					input,
					pathsFromPatch,
					ctx.cwd,
					extraPaths,
				);
				if (workdirBlock.dangerous) {
					return { block: true, reason: `[prevent-destructive-commands] Blocked: ${workdirBlock.reason}` };
				}
			}
		}

		if (!isToolCallEventType("bash", event)) return undefined;

		const command = event.input.command;
		if (typeof command !== "string" || command.length === 0) return undefined;

		const gitGuardsEnabled =
			ENABLE_GIT_ADD_COMMIT_BLOCK && !projectConfig.disableGitGuards;

		const { dangerous, reason } = checkCommand(command, ctx.cwd, 0, ctx.cwd, {
			gitGuardsEnabled,
			networkGuardEnabled: !projectConfig.disableNetworkGuard,
		});
		if (!dangerous) return undefined;

		return {
			block: true,
			reason: `[prevent-destructive-commands] Blocked: ${reason}`,
		};
	}

	pi.on("tool_call", async (event, ctx) => {
		try {
			return await analyzeToolCall(event, ctx);
		} catch {
			return { block: true, reason: ANALYSIS_FAILURE_BLOCK_REASON };
		}
	});
}
