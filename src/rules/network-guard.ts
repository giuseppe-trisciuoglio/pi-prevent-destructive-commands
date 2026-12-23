/**
 * Network guard: blocks `curl`, `wget`, HTTPie/xh (`http`, `https`, `xh`,
 * `xhs`) requests and `ssh`, `scp`, `sftp` and `rsync` connections to hosts
 * other than the local loopback interface unless the user authorized network
 * access for the project (`/network-guard off`). Private networks,
 * link-local addresses, mDNS `*.local` names and single-label hosts are all
 * treated as external.
 *
 * Classification is purely static: hostnames are never resolved through DNS,
 * and a target that cannot be resolved without running the shell (variable,
 * substitution, glob) is treated as external.
 */

import { isIPv4 } from "node:net";
import { SHELL_OPERATORS, WRAPPER_COMMANDS } from "../config";
import { runsAsCommandWord } from "./workdir-guard";
import { SHELL_COMMAND_KEYWORDS } from "../cwd-tracking";
import {
	httpieTargets,
	rsyncTargets,
	scpTargets,
	sftpTargets,
	sshTargets,
} from "./network-remote-clients";
import { isUnresolvable, shortClusterConsumesNext, shortClusterValue, splitLongOption } from "./remote-api";
import { isRedirectionContinuation, skipRedirectionTarget, wordExpansionsEnd } from "./args";
import { isEscapedOrQuotedOperator, tokenSource } from "../tokenizer";
import { type CheckResult, SAFE, block } from "./types";

/** Extracts the host-bearing values of one invocation from the client's own arguments. */
type TargetParser = (args: readonly string[]) => RequestTargets;

/** Clients covered by the network guard, with the parser that finds their targets. */
const TARGET_PARSERS: ReadonlyMap<string, TargetParser> = new Map([
	["curl", curlTargets],
	["wget", wgetTargets],
	["http", httpieTargets],
	["https", httpieTargets],
	["xh", httpieTargets],
	["xhs", httpieTargets],
	["ssh", sshTargets],
	["scp", scpTargets],
	["sftp", sftpTargets],
	["rsync", rsyncTargets],
]);

/** Clients covered by the network guard. */
export const NETWORK_GUARD_CLIENTS: ReadonlySet<string> = new Set(TARGET_PARSERS.keys());

/** Clients that open a connection or transfer files rather than send an HTTP request. */
const REMOTE_ACCESS_CLIENTS: ReadonlySet<string> = new Set(["ssh", "scp", "sftp", "rsync"]);

/** curl short options that take a value (they end a short-option cluster). */
const CURL_SHORT_VALUE_LETTERS = "AbcCdDEeFHKmoPQrTtuUwxyYzX";

/** curl long options that take a separate value. */
const CURL_LONG_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--abstract-unix-socket", "--alt-svc", "--aws-sigv4", "--cacert", "--capath", "--cert", "--cert-type",
	"--ciphers", "--config", "--connect-timeout", "--connect-to", "--cookie", "--cookie-jar",
	"--create-file-mode", "--crlfile", "--curves", "--data", "--data-ascii", "--data-binary", "--data-raw",
	"--data-urlencode", "--delegation", "--dns-interface", "--dns-ipv4-addr", "--dns-ipv6-addr",
	"--dns-servers", "--doh-url", "--dump-header", "--ech", "--egd-file", "--engine", "--etag-compare",
	"--etag-save", "--expect100-timeout", "--form", "--form-string", "--ftp-account",
	"--ftp-alternative-to-user", "--ftp-method", "--ftp-port", "--ftp-ssl-ccc-mode",
	"--happy-eyeballs-timeout-ms", "--header", "--hostpubmd5", "--hostpubsha256", "--hsts", "--interface",
	"--ip-tos", "--ipfs-gateway", "--json", "--keepalive-cnt", "--keepalive-time", "--key", "--key-type",
	"--krb", "--libcurl", "--limit-rate", "--local-port", "--login-options", "--mail-auth", "--mail-from",
	"--mail-rcpt", "--max-filesize", "--max-redirs", "--max-time", "--netrc-file", "--noproxy",
	"--oauth2-bearer", "--output", "--output-dir", "--parallel-max", "--pass", "--pinnedpubkey",
	"--preproxy", "--proto", "--proto-default", "--proto-redir", "--proxy", "--proxy-cacert",
	"--proxy-capath", "--proxy-cert", "--proxy-cert-type", "--proxy-ciphers", "--proxy-crlfile",
	"--proxy-header", "--proxy-key", "--proxy-key-type", "--proxy-pass", "--proxy-pinnedpubkey",
	"--proxy-service-name", "--proxy-tls13-ciphers", "--proxy-tlsauthtype", "--proxy-tlspassword",
	"--proxy-tlsuser", "--proxy-user", "--proxy1.0", "--pubkey", "--quote", "--random-file", "--range",
	"--rate", "--referer", "--request", "--request-target", "--resolve", "--retry", "--retry-delay",
	"--retry-max-time", "--sasl-authzid", "--service-name", "--socks4", "--socks4a", "--socks5",
	"--socks5-gssapi-service", "--socks5-hostname", "--speed-limit", "--speed-time", "--stderr",
	"--telnet-option", "--tftp-blksize", "--time-cond", "--tls-max", "--tls13-ciphers", "--tlsauthtype",
	"--tlspassword", "--tlsuser", "--trace", "--trace-ascii", "--trace-config", "--unix-socket",
	"--upload-file", "--url", "--url-query", "--user", "--user-agent", "--variable", "--vlan-priority",
	"--write-out",
]);

/** curl options whose value is a proxy URL the request is sent through. */
const CURL_PROXY_OPTIONS: ReadonlySet<string> = new Set([
	"--proxy", "--preproxy", "--proxy1.0", "--socks4", "--socks4a", "--socks5", "--socks5-hostname",
]);

/** wget short options that take a value (they end a short-option cluster). */
const WGET_SHORT_VALUE_LETTERS = "eoaiBtOTwQPlADRIXU";

/** wget long options that take a separate value. */
const WGET_LONG_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--output-file", "--append-output", "--execute", "--input-file", "--base", "--config", "--bind-address",
	"--bind-dns-address", "--dns-servers", "--tries", "--output-document", "--timeout", "--dns-timeout",
	"--connect-timeout", "--read-timeout", "--wait", "--waitretry", "--quota", "--limit-rate",
	"--directory-prefix", "--user-agent", "--level", "--accept", "--reject", "--domains",
	"--exclude-domains", "--include-directories", "--exclude-directories", "--header", "--method",
	"--body-data", "--body-file", "--post-data", "--post-file", "--user", "--password", "--http-user",
	"--http-password", "--ftp-user", "--ftp-password", "--proxy-user", "--proxy-password", "--referer",
	"--load-cookies", "--save-cookies", "--ca-certificate", "--ca-directory", "--certificate",
	"--private-key", "--certificate-type", "--private-key-type", "--secure-protocol", "--ciphers",
	"--restrict-file-names", "--local-encoding", "--remote-encoding", "--default-page", "--cut-dirs",
	"--progress", "--report-speed", "--backups", "--rejected-log", "--regex-type", "--accept-regex",
	"--reject-regex", "--crl-file", "--pinnedpubkey", "--random-file", "--egd-file", "--hsts-file",
	"--warc-file", "--warc-header", "--warc-max-size", "--warc-cdx", "--warc-dedup", "--warc-tempdir",
	"--use-askpass", "--prefer-family", "--max-redirect", "--start-pos", "--xattr",
]);

/** What a client invocation would contact, as far as static analysis can tell. */
export interface RequestTargets {
	/** Raw values naming a host (URLs, proxies, connect-to destinations). */
	hosts: string[];
	/** Reason the targets cannot be inspected at all, or null. */
	opaque: string | null;
}

/** Hosts a curl `--connect-to HOST1:PORT1:HOST2:PORT2` or `--resolve HOST:PORT:ADDR[,ADDR]` value redirects to. */
function curlRedirectHosts(name: string, value: string): string[] {
	if (isUnresolvable(value)) return [value];
	if (name === "--connect-to") {
		const match = /^(?:\[[^\]]*\]|[^:]*):[^:]*:(\[[^\]]*\]|[^:]*)(?::.*)?$/.exec(value);
		if (!match) return [value];
		return match[1] === "" ? [] : [match[1]!];
	}
	const parts = value.replace(/^[+-]/, "").match(/^(?:\[[^\]]*\]|[^:]*):[^:]*:(.*)$/);
	if (!parts) return [value];
	return parts[1]!.split(",").filter((addr) => addr !== "");
}

function curlTargets(args: readonly string[]): RequestTargets {
	const hosts: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--") {
			hosts.push(...args.slice(k + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const { name, value: attached } = splitLongOption(arg);
			const takesValue = CURL_LONG_VALUE_OPTIONS.has(name);
			const value = attached ?? (takesValue ? args[k + 1] : undefined);
			if (attached === undefined && takesValue) k++;
			if (value === undefined) continue;
			if (name === "--config") return { hosts, opaque: `curl ${name} ${JSON.stringify(value)} reads options from a file that cannot be inspected` };
			if (name === "--url") {
				if (value.startsWith("@")) return { hosts, opaque: `curl --url ${JSON.stringify(value)} reads URLs from a file that cannot be inspected` };
				hosts.push(value);
			} else if (CURL_PROXY_OPTIONS.has(name) || name === "--doh-url") {
				hosts.push(value);
			} else if (name === "--connect-to" || name === "--resolve") {
				hosts.push(...curlRedirectHosts(name, value));
			}
			continue;
		}
		if (arg.startsWith("-") && arg !== "-") {
			const config = shortClusterValue(arg, args[k + 1], "K", CURL_SHORT_VALUE_LETTERS);
			if (config !== undefined) return { hosts, opaque: `curl -K ${JSON.stringify(config)} reads options from a file that cannot be inspected` };
			const proxy = shortClusterValue(arg, args[k + 1], "x", CURL_SHORT_VALUE_LETTERS);
			if (proxy !== undefined) hosts.push(proxy);
			if (shortClusterConsumesNext(arg, CURL_SHORT_VALUE_LETTERS)) k++;
			continue;
		}
		hosts.push(arg);
	}
	return { hosts, opaque: null };
}

function wgetTargets(args: readonly string[]): RequestTargets {
	const hosts: string[] = [];
	for (let k = 0; k < args.length; k++) {
		const arg = args[k]!;
		if (arg === "--") {
			hosts.push(...args.slice(k + 1));
			break;
		}
		if (arg.startsWith("--")) {
			const { name, value: attached } = splitLongOption(arg);
			const takesValue = WGET_LONG_VALUE_OPTIONS.has(name);
			const value = attached ?? (takesValue ? args[k + 1] : undefined);
			if (attached === undefined && takesValue) k++;
			if (value === undefined) continue;
			if (name === "--input-file") return { hosts, opaque: `wget ${name} ${JSON.stringify(value)} reads URLs from a file that cannot be inspected` };
			if (name === "--config") return { hosts, opaque: `wget ${name} ${JSON.stringify(value)} reads options from a file that cannot be inspected` };
			if (name === "--base") hosts.push(value);
			continue;
		}
		if (arg.startsWith("-") && arg !== "-") {
			const input = shortClusterValue(arg, args[k + 1], "i", WGET_SHORT_VALUE_LETTERS);
			if (input !== undefined) return { hosts, opaque: `wget -i ${JSON.stringify(input)} reads URLs from a file that cannot be inspected` };
			const base = shortClusterValue(arg, args[k + 1], "B", WGET_SHORT_VALUE_LETTERS);
			if (base !== undefined) hosts.push(base);
			if (shortClusterConsumesNext(arg, WGET_SHORT_VALUE_LETTERS)) k++;
			continue;
		}
		hosts.push(arg);
	}
	return { hosts, opaque: null };
}

/** Result of classifying one target value. */
export type HostClass =
	| { kind: "local" }
	| { kind: "ignored" }
	| { kind: "external"; host: string }
	| { kind: "unresolvable"; value: string };

const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;

/**
 * Extracts and classifies the host named by a URL, proxy, or address value.
 * `file://` URLs are not network requests and are ignored.
 */
export function classifyTarget(value: string): HostClass {
	if (isUnresolvable(value) || value.includes("{{")) return { kind: "unresolvable", value };

	let rest = value;
	const scheme = SCHEME.exec(value);
	if (scheme) {
		if (scheme[1]!.toLowerCase() === "file") return { kind: "ignored" };
		rest = value.slice(scheme[0].length);
	}

	let authority = rest.split(/[/?#]/, 1)[0]!;
	const at = authority.lastIndexOf("@");
	if (at !== -1) authority = authority.slice(at + 1);

	const bracketed = /^\[[^\]]*\]/.exec(authority);
	const hostPart = bracketed ? bracketed[0] : authority.split(":", 1)[0]!;
	const remainder = authority.slice(hostPart.length);
	if (hostPart === "" || /[{}*?[\]]/.test(bracketed ? remainder : hostPart)) {
		return { kind: "unresolvable", value };
	}

	let hostname: string;
	try {
		hostname = new URL(`http://${hostPart}`).hostname;
	} catch {
		return { kind: "unresolvable", value };
	}
	hostname = hostname.toLowerCase().replace(/\.$/, "");

	return isLoopbackHost(hostname) ? { kind: "local" } : { kind: "external", host: hostname };
}

/**
 * Whether a normalized hostname (WHATWG URL form: IPv6 in brackets, IPv4 in
 * dotted decimal) is the local loopback interface.
 */
export function isLoopbackHost(hostname: string): boolean {
	if (hostname === "localhost" || hostname.endsWith(".localhost")) return true;
	if (isIPv4(hostname)) return hostname.startsWith("127.") || hostname === "0.0.0.0";
	if (hostname === "[::1]") return true;
	const mapped = /^\[::ffff:([0-9a-f]{1,4}):[0-9a-f]{1,4}\]$/.exec(hostname);
	if (mapped) return parseInt(mapped[1]!, 16) >> 8 === 127;
	return false;
}

/** Prefixes that run the next word as a command, besides `WRAPPER_COMMANDS`. */
const COMMAND_PREFIXES: ReadonlySet<string> = new Set(["command", "exec", "stdbuf", "builtin", "coproc", "function"]);

const REDIRECTION_OPERATORS: ReadonlySet<string> = new Set([">", ">>", "<", "<<", "2>", "2>>"]);

const REDIRECTION_MIDDLE_MARKS: ReadonlySet<string> = new Set(["|", "&"]);

const REDIRECT_FD_VARIABLE = /^\{[A-Za-z_][A-Za-z0-9_]*\}$/;

function gluedToNext(tokens: readonly string[], j: number): boolean {
	const source = tokenSource(tokens);
	return source !== undefined && source.starts[j] + tokens[j]!.length === source.starts[j + 1];
}

function isRedirectOperator(tokens: readonly string[], j: number): boolean {
	return REDIRECTION_OPERATORS.has(tokens[j] ?? "") && !isEscapedOrQuotedOperator(tokens, j);
}

function isRedirectMiddleMark(tokens: readonly string[], j: number): boolean {
	return REDIRECTION_MIDDLE_MARKS.has(tokens[j] ?? "") && !isEscapedOrQuotedOperator(tokens, j);
}

function insideRedirect(tokens: readonly string[], j: number): boolean {
	return isRedirectOperator(tokens, j - 1) && gluedToNext(tokens, j - 1);
}

function shellWordEnd(text: string, start: number): number {
	const closers: string[] = [];
	let k = start;
	if ((text[k] === "<" || text[k] === ">") && text[k + 1] === "(") {
		closers.push(")");
		k += 2;
	}
	for (; k < text.length; k++) {
		const ch = text[k]!;
		const inside = closers[closers.length - 1];
		if (inside === "'") {
			if (ch === inside) closers.pop();
		} else if (ch === "\\") {
			k++;
		} else if (ch === inside) {
			closers.pop();
		} else if (ch === "$" && (text[k + 1] === "(" || text[k + 1] === "{")) {
			closers.push(text[k + 1] === "(" ? ")" : "}");
			k++;
		} else if (ch === "`" || ch === '"') {
			closers.push(ch);
		} else if (inside === '"') {
			continue;
		} else if ((ch === "'" && inside !== "}") || (ch === "(" && inside === ")")) {
			closers.push(ch === "(" ? ")" : ch);
		} else if (inside === undefined && /[\s;&|()<>]/.test(ch)) {
			break;
		}
	}
	return k;
}

const redirections = new WeakMap<readonly string[], ReadonlyMap<number, number>>();

function redirectionsByLastToken(tokens: readonly string[]): ReadonlyMap<number, number> {
	const cached = redirections.get(tokens);
	if (cached !== undefined) return cached;
	const result = new Map<number, number>();
	const source = tokenSource(tokens);
	for (let first = 0; source !== undefined && first < tokens.length; first++) {
		if (!isRedirectOperator(tokens, first)) continue;
		let last = first;
		while (gluedToNext(tokens, last) && (isRedirectOperator(tokens, last + 1) || isRedirectMiddleMark(tokens, last + 1))) last++;
		const target = last + 1;
		if (target < tokens.length) {
			const end = shellWordEnd(source.text, source.starts[target]!);
			let next = target;
			while (next < tokens.length && source.starts[next]! < end) next++;
			if (next > target) result.set(next - 1, first);
		}
		first = last;
	}
	redirections.set(tokens, result);
	return result;
}

export function isCommandPosition(tokens: readonly string[], i: number): boolean {
	const previous = tokens[i - 1];
	const targets = redirectionsByLastToken(tokens);
	if (!targets.has(i - 1) && (previous === "function" || (previous === "coproc" && tokens[i + 1] === "{"))) return false;
	if (runsAsCommandWord(tokens, i)) return true;
	for (let j = i - 1; j >= 0; j--) {
		const redirection = targets.get(j);
		if (redirection !== undefined) {
			j = redirection;
			continue;
		}
		const token = tokens[j]!;
		if (isRedirectOperator(tokens, j)) {
			if (j === i - 1) return false;
			continue;
		}
		if (isRedirectMiddleMark(tokens, j)) {
			if (!insideRedirect(tokens, j)) {
				const startsRedirect = isRedirectOperator(tokens, j + 1) && gluedToNext(tokens, j);
				if (!startsRedirect) return true;
			} else if (j + 1 === i) return false;
			continue;
		}
		if (SHELL_OPERATORS.has(token) || token === "(" || token === ")") return true;
		if (SHELL_COMMAND_KEYWORDS.has(token)) return isCommandPosition(tokens, j);
		if (
			WRAPPER_COMMANDS.has(token) ||
			COMMAND_PREFIXES.has(token) ||
			token.startsWith("-") ||
			/^[A-Za-z_][A-Za-z0-9_]*=/.test(token) ||
			/^\d+(?:\.\d+)?[smhd]?$/.test(token)
		) {
			continue;
		}
		if (REDIRECT_FD_VARIABLE.test(token) && isRedirectOperator(tokens, j + 1)) continue;
		const before = tokens[j - 1];
		if (before !== undefined && (before === "function" || before === "coproc" || before.startsWith("-"))) continue;
		return false;
	}
	return true;
}

function isProcessSubstitutionHead(tokens: readonly string[], j: number): boolean {
	const token = tokens[j];
	return (token === "<" || token === ">")
		&& !isEscapedOrQuotedOperator(tokens, j)
		&& tokens[j + 1] === "("
		&& !isEscapedOrQuotedOperator(tokens, j + 1)
		&& gluedToNext(tokens, j);
}

function isDescriptorBeforeRedirect(tokens: readonly string[], j: number): boolean {
	return /^\d+$/.test(tokens[j] ?? "")
		&& isRedirectOperator(tokens, j + 1)
		&& gluedToNext(tokens, j);
}

function isInputRedirect(tokens: readonly string[], j: number): boolean {
	const token = tokens[j];
	return (token === "<" || token === "<<") && isRedirectOperator(tokens, j);
}

function previousArgumentIsOption(args: readonly string[]): boolean {
	const previous = args[args.length - 1];
	return previous !== undefined && previous.startsWith("-");
}

function skipRedirect(tokens: readonly string[], j: number): number {
	let k = j + 1;
	while (k < tokens.length && isRedirectionContinuation(tokens, k)) k++;
	return skipRedirectionTarget(tokens, k);
}

function joinedWordEnd(tokens: readonly string[], index: number): number {
	let end = wordExpansionsEnd(tokens, index);
	while (end < tokens.length && gluedToPreviousBySource(tokens, end) && !(SHELL_OPERATORS.has(tokens[end]!) && !isEscapedOrQuotedOperator(tokens, end) && !isProcessSubstitutionHead(tokens, end))) {
		end = wordExpansionsEnd(tokens, end);
	}
	return end;
}

function gluedToPreviousBySource(tokens: readonly string[], index: number): boolean {
	const source = tokenSource(tokens);
	const start = source?.starts[index];
	const prev = source?.starts[index - 1];
	return start !== undefined && prev !== undefined && prev + tokens[index - 1]!.length === start;
}

function clientArguments(tokens: readonly string[], start: number): string[] {
	const args: string[] = [];
	let k = start;
	while (k < tokens.length) {
		const token = tokens[k]!;
		if (token === "&" && !isEscapedOrQuotedOperator(tokens, k) && isRedirectOperator(tokens, k + 1)) {
			k++;
			continue;
		}
		if (isShellOperator(tokens, k) && !isRedirectOperator(tokens, k) && !isProcessSubstitutionHead(tokens, k)) break;
		if (previousArgumentIsOption(args) && isDescriptorBeforeRedirect(tokens, k)) {
			args.push(token, tokens[k + 1]!);
			k += 2;
			continue;
		}
		if (previousArgumentIsOption(args) && isInputRedirect(tokens, k) && !isProcessSubstitutionHead(tokens, k)) {
			args.push(token);
			k++;
			continue;
		}
		if (isDescriptorBeforeRedirect(tokens, k)) {
			k = skipRedirect(tokens, k + 1);
			continue;
		}
		if (isRedirectOperator(tokens, k) && !isProcessSubstitutionHead(tokens, k)) {
			k = skipRedirect(tokens, k);
			continue;
		}
		const end = joinedWordEnd(tokens, k);
		args.push(tokens.slice(k, end).join(""));
		k = end;
	}
	return args;
}

function isShellOperator(tokens: readonly string[], j: number): boolean {
	return SHELL_OPERATORS.has(tokens[j] ?? "");
}

export function networkClientName(word: string): string | null {
	if (TARGET_PARSERS.has(word)) return word;
	if (word.startsWith("~/") || word.startsWith("/") || word.startsWith("./") || word.startsWith("../") || /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(word)) {
		const base = word.slice(word.lastIndexOf("/") + 1);
		return TARGET_PARSERS.has(base) ? base : null;
	}
	return null;
}

/** Block reason suffix shared by every network guard result. */
const AUTHORIZE_HINT = "network access to external hosts is not authorized for this project — the user can allow it with /network-guard off";

/**
 * Checks a network guard client invocation (`curl`, `wget`, HTTPie/xh, `ssh`,
 * `scp`, `sftp`, `rsync`) for requests to non-loopback hosts.
 *
 * @param i Index of the client token in `tokens`.
 */
export function checkNetworkAccess(tokens: string[], i: number): CheckResult {
	if (!isCommandPosition(tokens, i)) return SAFE;
	const client = tokens[i]!;
	const name = networkClientName(client);
	if (name === null) return SAFE;
	const args = clientArguments(tokens, i + 1);
	const parser = TARGET_PARSERS.get(name)!;
	const { hosts, opaque } = parser(args);
	if (opaque !== null) return block(`${opaque}; ${AUTHORIZE_HINT}`);

	for (const value of hosts) {
		const result = classifyTarget(value);
		if (result.kind === "external") {
			const action = REMOTE_ACCESS_CLIENTS.has(name) ? "connection" : "request";
			return block(`${client} ${action} to external host ${JSON.stringify(result.host)}: ${AUTHORIZE_HINT}`);
		}
		if (result.kind === "unresolvable") {
			return block(`${client} target ${JSON.stringify(result.value)} cannot be resolved statically: ${AUTHORIZE_HINT}`);
		}
	}
	return SAFE;
}
