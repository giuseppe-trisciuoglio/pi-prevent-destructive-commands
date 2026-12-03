import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	loadProjectConfig,
	PROJECT_CONFIG_RELATIVE_PATH,
	projectConfigFileStatus,
	writeProjectConfigFlag,
} from "./project-config";

export type McpGuardAction = "status" | "off" | "on" | "usage";

export function parseMcpGuardArgs(args: string): McpGuardAction {
	switch (args.trim().toLowerCase()) {
		case "":
		case "status":
			return "status";
		case "off":
		case "disable":
			return "off";
		case "on":
		case "enable":
			return "on";
		default:
			return "usage";
	}
}

const MCP_TOOL_PREFIX = "mcp__";

const MCP_SUPPORT_TOOLS: ReadonlySet<string> = new Set([
	"mcp",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]);

export function isMcpTool(toolName: string): boolean {
	return toolName.startsWith(MCP_TOOL_PREFIX) || MCP_SUPPORT_TOOLS.has(toolName);
}

export function mcpGuardBlockReason(toolName: string): string {
	return `[prevent-destructive-commands] Blocked: MCP tool "${toolName}" is not authorized for this project — the user can allow MCP tools with /mcp-guard off.`;
}

export interface McpGuardBlockResult {
	block: true;
	reason: string;
}

export function mcpGuardBlockResult(
	toolName: string,
	config: { disableMcpGuard: boolean },
): McpGuardBlockResult | undefined {
	if (config.disableMcpGuard || !isMcpTool(toolName)) return undefined;
	return { block: true, reason: mcpGuardBlockReason(toolName) };
}

export interface McpGuardStatus {
	guardEnabled: boolean;
	fileExists: boolean;
	fileValid: boolean;
}

export function mcpGuardStatus(cwd: string): McpGuardStatus {
	const { fileExists, fileValid } = projectConfigFileStatus(cwd);
	const disabledByFile = loadProjectConfig(cwd).disableMcpGuard;

	return {
		guardEnabled: !disabledByFile,
		fileExists,
		fileValid,
	};
}

export function applyMcpGuard(cwd: string, disable: boolean): boolean {
	return writeProjectConfigFlag(cwd, (config) => {
		config.disableMcpGuard = disable;
	});
}

function statusMessage(cwd: string): { text: string; level: "info" | "warning" | "error" } {
	const status = mcpGuardStatus(cwd);

	const lines: string[] = [];
	if (status.guardEnabled) {
		lines.push("MCP guard is ACTIVE for this project: MCP tool calls are blocked.");
	} else {
		lines.push("MCP guard is INACTIVE for this project: MCP tool calls are allowed.");
	}

	if (!status.fileExists) {
		lines.push(`configuration file: none (${PROJECT_CONFIG_RELATIVE_PATH} missing — safe default: guard active)`);
	} else if (!status.fileValid) {
		lines.push(`configuration file: ${PROJECT_CONFIG_RELATIVE_PATH} exists but is not valid JSON — ignored, guard active`);
	} else {
		lines.push(`configuration file: ${PROJECT_CONFIG_RELATIVE_PATH}`);
	}

	const level = status.guardEnabled ? "info" : "warning";
	return { text: lines.join("\n"), level };
}

export const MCP_GUARD_USAGE = `Usage: /mcp-guard [on|off|status]
  (no args)  show whether the MCP guard is active for this project
  off        write {"disableMcpGuard": true} to ${PROJECT_CONFIG_RELATIVE_PATH}
  on         write {"disableMcpGuard": false} to ${PROJECT_CONFIG_RELATIVE_PATH}`;

export function registerMcpGuardCommand(pi: ExtensionAPI): void {
	pi.registerCommand("mcp-guard", {
		description: "Show or toggle the per-project MCP guard for MCP tool calls (/mcp-guard [on|off])",
		handler: async (args: string, ctx: { cwd: string; ui: { notify: (message: string, type?: "info" | "warning" | "error") => void } }) => {
			switch (parseMcpGuardArgs(args)) {
				case "status": {
					const { text, level } = statusMessage(ctx.cwd);
					ctx.ui.notify(text, level);
					return;
				}
				case "off": {
					const replacedInvalid = applyMcpGuard(ctx.cwd, true);
					ctx.ui.notify(
						`MCP guard DISABLED for this project (MCP tool calls are allowed).${replacedInvalid ? ` Note: previous ${PROJECT_CONFIG_RELATIVE_PATH} was invalid JSON and was replaced.` : ""}`,
						"warning",
					);
					return;
				}
				case "on": {
					const replacedInvalid = applyMcpGuard(ctx.cwd, false);
					ctx.ui.notify(
						`MCP guard ENABLED for this project (MCP tool calls are blocked).${replacedInvalid ? ` Note: previous ${PROJECT_CONFIG_RELATIVE_PATH} was invalid JSON and was replaced.` : ""}`,
						"info",
					);
					return;
				}
				case "usage":
					ctx.ui.notify(MCP_GUARD_USAGE, "error");
					return;
			}
		},
	});
}
