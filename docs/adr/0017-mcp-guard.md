# ADR 0017: MCP guard blocks MCP tool calls unless authorized per project

- Status: accepted
- Date: 2026-12-03
- Author: Giuseppe Trisciuoglio
- Issue: [#69](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/69)

## Context

pi 1.7 ships built-in MCP support. Each server tool is registered as
`mcp__<server>__<tool>`, resources are reached through `list_mcp_resources`,
`list_mcp_resource_templates` and `read_mcp_resource`, and every call — direct,
deferred, or issued from a `codemode` script — passes through the extension
`tool_call` pipeline.

The extension did not inspect those calls. A configured MCP server could
therefore read or send project data and act outside the working directory
without consent, a channel that neither the workdir guard
([ADR 0002](0002-workdir-guard.md)) nor the network guard
([ADR 0015](0015-network-guard.md)) covers.

## Decision

`src/mcp-guard-command.ts` adds a tool-call gate, `mcpGuardBlockResult`,
invoked from `src/index.ts` right after the read-only gate and before every
other guard.

- **MCP tools are recognized by name**: the `mcp__` prefix, the three resource
  tools, and `mcp` (the proxy tool registered by `pi-mcp-adapter`).
- **Blocked by default**: a missing flag, a missing file or invalid JSON keeps
  the guard active, like every other guard.
- **Authorization**: `disableMcpGuard` in
  `.pi/prevent-destructive-commands.json` (default `false`), toggled with
  `/mcp-guard [on|off|status]`. The file stays user-managed: the agent cannot
  write it.
- **Single switch**: no per-server or per-tool allowlist. Servers can already
  be enabled, disabled and scoped with pi's own `/mcp` and `mcp.json`.
- `codemode` and `tool_search` are not blocked: they are not MCP calls, and
  the MCP calls a `codemode` script issues are gated individually.

## Consequences

- Projects that use MCP servers must run `/mcp-guard off` once. This is a
  behavior change for existing installations.
- The block reason names the tool and the command the user can run, so the
  agent can report it instead of retrying.
- Tools that extensions register for an MCP bridge under other names (for
  example `<endpoint>__<tool>`) are not recognized and stay allowed.
- `pi mcp add/remove` shell commands and edits to `mcp.json` are out of scope.
- MCP annotations (`readOnlyHint`, `destructiveHint`) are not used: read-only
  MCP tools are blocked too, since reading through a remote server is itself
  a data flow the user has to authorize.
