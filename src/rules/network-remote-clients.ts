/**
 * Target extraction for the network guard clients beyond curl/wget: HTTPie/xh
 * (`http`, `https`, `xh`, `xhs`) and the remote-exec/transfer tools `ssh`,
 * `scp`, `sftp` and `rsync`. Each parser returns the raw host-bearing values
 * of one invocation; `network-guard.ts` classifies them (loopback or not).
 *
 * Only the client's own arguments are given to these parsers. Option values
 * and request items are never targets, except where an option redirects the
 * connection (proxies, jump hosts, `-o HostName=`).
 */

import { HTTPIE_VALUE_FLAGS } from "./workdir-guard";
import { shortClusterConsumesNext, shortClusterValue, splitLongOption } from "./remote-api";
import type { RequestTargets } from "./network-guard";

/** HTTP methods that HTTPie/xh accept as the optional first positional. */
const HTTP_METHODS: ReadonlySet<string> = new Set([
	"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "TRACE", "CONNECT",
]);

/** ssh short options that take a value. */
const SSH_VALUE_LETTERS = "BbcDEeFIiJLlmOopQRSWw";

/** scp short options that take a value. */
const SCP_VALUE_LETTERS = "cDFiJloPSX";

/** sftp short options that take a value. */
const SFTP_VALUE_LETTERS = "BbcDFiJloPRSs";

/** rsync short options that take a value. */
const RSYNC_VALUE_LETTERS = "BefMT@";

/** rsync long options that take a separate value (`--opt value`). */
const RSYNC_LONG_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--rsh", "--rsync-path", "--port", "--address", "--sockopts", "--bwlimit", "--exclude", "--exclude-from",
	"--include", "--include-from", "--filter", "--files-from", "--compare-dest", "--copy-dest", "--link-dest",
	"--backup-dir", "--suffix", "--partial-dir", "--temp-dir", "--log-file", "--log-file-format",
	"--out-format", "--max-size", "--min-size", "--max-delete", "--modify-window", "--block-size",
	"--compress-level", "--compress-choice", "--skip-compress", "--checksum-choice", "--chmod", "--chown",
	"--usermap", "--groupmap", "--timeout", "--contimeout", "--iconv", "--read-batch", "--write-batch",
	"--only-write-batch", "--protocol", "--outbuf", "--stop-after", "--stop-at", "--time-limit",
	"--password-file", "--early-input", "--remote-option", "--info", "--debug", "--max-alloc", "--stderr",
	"--copy-as",
]);

/** Matches `scheme://` prefixes such as `ssh://`, `scp://` and `rsync://`. */
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;

/** Proxy values `PROTOCOL:URL` (HTTPie/xh `--proxy`): drops the protocol key. */
function httpieProxyHost(value: string): string {
	const match = /^[A-Za-z]+:(?!\/\/)(.+)$/.exec(value);
	return match ? match[1]! : value;
}

/**
 * Whether a positional looks like a request item (`name=v`, `name==v`,
 * `name:=json`, `name@file`, `Header:value`) rather than a `host:port` URL.
 */
function isRequestItem(value: string): boolean {
	if (/^[^/?#:=@]+(?:==|:=|=|@)/.test(value)) return true;
	return /^[A-Za-z0-9-]+:(?!\d+(?:[/?#]|$))/.test(value);
}

/**
 * HTTPie/xh: `[flags] [METHOD] URL [ITEM...]`. The first positional is the
 * method only when it is a known one; an alphabetic first positional that is
 * not is also examined as a URL together with the one after it, because
 * HTTPie itself treats any alphabetic word as the method. `:3000/x` is
 * HTTPie's shorthand for localhost. `--offline` builds the request without
 * sending it, so such an invocation has no target.
 */
export function httpieTargets(args: readonly string[]): RequestTargets {
	const hosts: string[] = [];
	const positionals: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--offline") return { hosts: [], opaque: null };
		if (arg === "--") {
			positionals.push(...args.slice(k + 1));
			break;
		}
		if (arg.startsWith("-") && arg !== "-") {
			const { name, value: attached } = splitLongOption(arg);
			const value = attached ?? args[k + 1];
			if (name === "--proxy" && value !== undefined) hosts.push(httpieProxyHost(value));
			if (attached === undefined && HTTPIE_VALUE_FLAGS.has(name)) k++;
			continue;
		}
		positionals.push(arg);
	}

	const first = positionals[0];
	if (first === undefined) return { hosts, opaque: null };
	const second = positionals[1];
	const urls: string[] = [];
	if (second !== undefined && HTTP_METHODS.has(first.toUpperCase())) {
		urls.push(second);
	} else {
		urls.push(first);
		if (second !== undefined && /^[A-Za-z]+$/.test(first) && !isRequestItem(second)) urls.push(second);
	}
	hosts.push(...urls.filter((url) => !url.startsWith(":")));
	return { hosts, opaque: null };
}

/** Strips a leading `user@` from a host operand. */
function stripUser(value: string): string {
	const at = value.lastIndexOf("@");
	return at === -1 ? value : value.slice(at + 1);
}

/**
 * Normalizes an ssh destination (`[user@]host`, bare IPv6 included, or an
 * `ssh://` URL) into a value `classifyTarget` understands.
 */
function sshHost(destination: string): string {
	if (URL_SCHEME.test(destination)) return destination;
	const host = stripUser(destination);
	const colons = host.split(":").length - 1;
	return colons >= 2 && !host.startsWith("[") ? `[${host}]` : host;
}

/** Jump hosts of an ssh `-J` / `ProxyJump` value (comma separated, `none` disables). */
function jumpHosts(value: string): string[] {
	if (value === "none") return [];
	return value.split(",").map(sshHost);
}

/** Hosts named by an ssh `-o` value that redirects the connection (`ProxyJump`, `HostName`). */
function sshConfigHosts(option: string): string[] {
	const match = /^(ProxyJump|HostName)[\s=]+(.+)$/i.exec(option);
	if (!match) return [];
	return match[1]!.toLowerCase() === "proxyjump" ? jumpHosts(match[2]!) : [sshHost(match[2]!)];
}

/** What one short option of ssh/scp/sftp contributes. */
interface SshOption {
	/** Hosts named by `-J` or `-o ProxyJump=` / `-o HostName=`. */
	hosts: string[];
	/** Whether the option's value is the next token. */
	consumesNext: boolean;
}

function sshOption(arg: string, next: string | undefined, valueLetters: string): SshOption {
	const hosts: string[] = [];
	const jump = shortClusterValue(arg, next, "J", valueLetters);
	if (jump !== undefined) hosts.push(...jumpHosts(jump));
	const option = shortClusterValue(arg, next, "o", valueLetters);
	if (option !== undefined) hosts.push(...sshConfigHosts(option));
	return { hosts, consumesNext: shortClusterConsumesNext(arg, valueLetters) };
}

/**
 * ssh: `[options] [user@]host [command...]`. Options may follow the host;
 * the first word after it starts the remote command, which is not a target.
 */
export function sshTargets(args: readonly string[]): RequestTargets {
	const hosts: string[] = [];
	let destinationSeen = false;
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--") {
			if (!destinationSeen && args[k + 1] !== undefined) hosts.push(sshHost(args[k + 1]!));
			break;
		}
		if (arg.startsWith("-") && arg !== "-") {
			const option = sshOption(arg, args[k + 1], SSH_VALUE_LETTERS);
			hosts.push(...option.hosts);
			if (option.consumesNext) k++;
			continue;
		}
		if (destinationSeen) break;
		destinationSeen = true;
		hosts.push(sshHost(arg));
	}
	return { hosts, opaque: null };
}

/**
 * Host of a `[user@]host:path`, `[user@]host::module` or `scheme://` operand
 * as scp and rsync read it. Returns null for a local path: no colon, or a
 * `/` before the first colon. An operand whose host cannot be known before
 * the shell expands it is returned whole so it is classified as unresolvable.
 */
function remoteOperandHost(operand: string): string | null {
	if (URL_SCHEME.test(operand)) return operand;
	for (let k = 0; k < operand.length; k++) {
		const char = operand[k]!;
		if (char === "/") return null;
		if (char === "$" || char === "`") return operand;
		if (char === "[") {
			const close = operand.indexOf("]", k);
			if (close === -1) return null;
			k = close;
		} else if (char === ":") {
			return stripUser(operand.slice(0, k));
		}
	}
	return null;
}

/** Collects the remote hosts among the operands of scp or rsync. */
function remoteHosts(operands: readonly string[]): string[] {
	const hosts: string[] = [];
	for (const operand of operands) {
		const host = remoteOperandHost(operand);
		if (host !== null) hosts.push(host);
	}
	return hosts;
}

/** scp: `[options] source... target`; remote operands are `host:path` or `scp://`. */
export function scpTargets(args: readonly string[]): RequestTargets {
	const hosts: string[] = [];
	const operands: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--") {
			operands.push(...args.slice(k + 1));
			break;
		}
		if (arg.startsWith("-") && arg !== "-") {
			const option = sshOption(arg, args[k + 1], SCP_VALUE_LETTERS);
			hosts.push(...option.hosts);
			if (option.consumesNext) k++;
			continue;
		}
		operands.push(arg);
	}
	return { hosts: [...hosts, ...remoteHosts(operands)], opaque: null };
}

/** sftp: `[options] [user@]host[:path]` or `sftp://...`; the first operand is the destination. */
export function sftpTargets(args: readonly string[]): RequestTargets {
	const hosts: string[] = [];
	let destination: string | undefined;
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--") {
			destination ??= args[k + 1];
			break;
		}
		if (arg.startsWith("-") && arg !== "-") {
			const option = sshOption(arg, args[k + 1], SFTP_VALUE_LETTERS);
			hosts.push(...option.hosts);
			if (option.consumesNext) k++;
			continue;
		}
		destination ??= arg;
	}
	if (destination !== undefined) {
		hosts.push(remoteOperandHost(destination) ?? stripUser(destination));
	}
	return { hosts, opaque: null };
}

/** rsync: `[options] source... target`; remote operands are `host:path`, `host::module` or `rsync://`. */
export function rsyncTargets(args: readonly string[]): RequestTargets {
	const operands: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--") {
			operands.push(...args.slice(k + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const { name, value: attached } = splitLongOption(arg);
			if (attached === undefined && RSYNC_LONG_VALUE_OPTIONS.has(name)) k++;
			continue;
		}
		if (arg.startsWith("-") && arg !== "-") {
			if (shortClusterConsumesNext(arg, RSYNC_VALUE_LETTERS)) k++;
			continue;
		}
		operands.push(arg);
	}
	return { hosts: remoteHosts(operands), opaque: null };
}
