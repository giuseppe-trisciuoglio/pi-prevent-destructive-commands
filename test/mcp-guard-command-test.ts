import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	MCP_GUARD_USAGE,
	applyMcpGuard,
	parseMcpGuardArgs,
	isMcpTool,
	mcpGuardBlockResult,
	registerMcpGuardCommand,
	mcpGuardStatus,
} from "../src/mcp-guard-command";
import { PROJECT_CONFIG_RELATIVE_PATH, loadProjectConfig } from "../src/project-config";
import {
	check,
	checkFileStatusOnInvalidConfig,
	checkUnknownArgument,
	finishTest,
	makeProject,
	setupCommandHarness,
} from "./helpers";

check("no args -> status", parseMcpGuardArgs(""), "status");
check("blank -> status", parseMcpGuardArgs("   "), "status");
check("status -> status", parseMcpGuardArgs("status"), "status");
check("STATUS -> status", parseMcpGuardArgs("STATUS"), "status");
check("on -> on", parseMcpGuardArgs("on"), "on");
check("enable -> on", parseMcpGuardArgs("enable"), "on");
check("off -> off", parseMcpGuardArgs("off"), "off");
check("disable -> off", parseMcpGuardArgs("disable"), "off");
check("bogus -> usage", parseMcpGuardArgs("bogus"), "usage");

for (const tool of [
	"mcp__github__create_issue",
	"mcp__chrome_devtools__click",
	"mcp__",
	"mcp",
	"list_mcp_resources",
	"list_mcp_resource_templates",
	"read_mcp_resource",
]) {
	check(`${tool} is an MCP tool`, isMcpTool(tool), true);
}
for (const tool of ["bash", "read", "write", "edit", "codemode", "tool_search", "mcpfoo", "mcp_single", "my_mcp__tool"]) {
	check(`${tool} is not an MCP tool`, isMcpTool(tool), false);
	check(`${tool} is never blocked`, mcpGuardBlockResult(tool, { disableMcpGuard: false }), undefined);
}

const gateDefault = makeProject();
{
	const config = loadProjectConfig(gateDefault);
	const result = mcpGuardBlockResult("mcp__github__create_issue", config);
	check("default config blocks mcp__ tools", result?.block, true);
	check("block reason names the tool", result?.reason.includes("mcp__github__create_issue"), true);
	check("block reason points to /mcp-guard off", result?.reason.includes("/mcp-guard off"), true);
	for (const tool of ["mcp", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]) {
		check(`default config blocks ${tool}`, mcpGuardBlockResult(tool, config)?.block, true);
	}
}
rmSync(gateDefault, { recursive: true, force: true });

const gateAuthorized = makeProject('{"disableMcpGuard": true}');
{
	const config = loadProjectConfig(gateAuthorized);
	for (const tool of ["mcp__github__create_issue", "mcp", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource"]) {
		check(`authorized project allows ${tool}`, mcpGuardBlockResult(tool, config), undefined);
	}
}
rmSync(gateAuthorized, { recursive: true, force: true });

const gateInvalid = makeProject("{ not json");
check("invalid JSON still blocks mcp__ tools", mcpGuardBlockResult("mcp__x__y", loadProjectConfig(gateInvalid))?.block, true);
rmSync(gateInvalid, { recursive: true, force: true });

const noFile = makeProject();
{
	const status = mcpGuardStatus(noFile);
	check("missing file -> guard enabled", status.guardEnabled, true);
	check("missing file -> fileExists false", status.fileExists, false);
	check("missing file -> fileValid true", status.fileValid, true);
}

const disabledFile = makeProject('{"disableMcpGuard": true}');
{
	const status = mcpGuardStatus(disabledFile);
	check("disableMcpGuard true -> guard disabled", status.guardEnabled, false);
	check("disableMcpGuard true -> fileExists true", status.fileExists, true);
	check("disableMcpGuard true -> fileValid true", status.fileValid, true);
}
rmSync(disabledFile, { recursive: true, force: true });

checkFileStatusOnInvalidConfig("mcp-guard", mcpGuardStatus, (status) => {
	check("invalid JSON -> guard enabled", status.guardEnabled, true);
});

const empty = makeProject();
{
	const replacedInvalid = applyMcpGuard(empty, true);
	check("off on missing file -> no replaced-invalid flag", replacedInvalid, false);
	check("off creates the file", existsSync(join(empty, ...PROJECT_CONFIG_RELATIVE_PATH.split("/"))), true);
	const raw: unknown = JSON.parse(readFileSync(join(empty, ...PROJECT_CONFIG_RELATIVE_PATH.split("/")), "utf8"));
	check("off writes disableMcpGuard: true", (raw as Record<string, unknown>).disableMcpGuard, true);
	check("off visible via loadProjectConfig", loadProjectConfig(empty).disableMcpGuard, true);

	writeFileSync(
		join(empty, ...PROJECT_CONFIG_RELATIVE_PATH.split("/")),
		'{"readOnly": true, "futureOption": 42}',
	);
	applyMcpGuard(empty, false);
	const merged: unknown = JSON.parse(readFileSync(join(empty, ...PROJECT_CONFIG_RELATIVE_PATH.split("/")), "utf8"));
	check("on writes disableMcpGuard: false", (merged as Record<string, unknown>).disableMcpGuard, false);
	check("on preserves readOnly", (merged as Record<string, unknown>).readOnly, true);
	check("on preserves unrelated keys", (merged as Record<string, unknown>).futureOption, 42);
	check("on visible via loadProjectConfig", loadProjectConfig(empty).disableMcpGuard, false);
}
rmSync(empty, { recursive: true, force: true });

const broken = makeProject("{ not json");
{
	const replacedInvalid = applyMcpGuard(broken, true);
	check("off on invalid file -> reports replacement", replacedInvalid, true);
	const status = mcpGuardStatus(broken);
	check("invalid file normalized after off", status.fileValid, true);
	check("normalized file -> guard disabled", status.guardEnabled, false);
}
rmSync(broken, { recursive: true, force: true });

const commandProject = makeProject();
{
	const { handler, ctx, notifications } = setupCommandHarness(
		commandProject,
		"mcp-guard",
		(pi) => registerMcpGuardCommand(pi as unknown as Parameters<typeof registerMcpGuardCommand>[0]),
	);

	handler("", ctx);
	check("status notifies once", notifications.length, 1);
	check("status mentions ACTIVE", notifications[0].message.includes("ACTIVE"), true);
	check("status mentions missing file", notifications[0].message.includes("missing"), true);

	handler("off", ctx);
	check("off notifies once", notifications.length, 2);
	check("off notification is a warning", notifications[1].type, "warning");
	check("off effect via loadProjectConfig", loadProjectConfig(commandProject).disableMcpGuard, true);

	handler("", ctx);
	check("status after off mentions INACTIVE", notifications[2].message.includes("INACTIVE"), true);

	handler("on", ctx);
	check("on notifies once", notifications.length, 4);
	check("on effect via loadProjectConfig", loadProjectConfig(commandProject).disableMcpGuard, false);

	checkUnknownArgument(handler, ctx, notifications);
	check("usage documents the off form", MCP_GUARD_USAGE.includes("/mcp-guard [on|off|status]"), true);
}
rmSync(commandProject, { recursive: true, force: true });

rmSync(noFile, { recursive: true, force: true });

finishTest("mcp-guard command");
