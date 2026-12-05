# ADR 0020: Network guard also gates HTTPie/xh, ssh, scp, sftp and rsync

- Status: accepted
- Date: 2026-12-05
- Author: Giuseppe Trisciuoglio
- Issue: [#77](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/77)

## Context

[ADR 0015](0015-network-guard.md) gated only `curl` and `wget`. HTTPie and xh
(`http`, `https`, `xh`, `xhs`) are HTTP clients too, and `ssh`, `scp`, `sftp`
and `rsync` execute commands on or move files to remote machines, so
`xh https://example.com` or `scp .env user@example.com:/tmp` bypassed the
guard completely (only destructive GitHub API requests were checked, see
[ADR 0008](0008-api-endpoint-arguments.md) and
[ADR 0009](0009-effect-based-remote-deletion.md)).

## Decision

1. **HTTPie/xh are network guard clients** exactly like curl/wget: any
   non-loopback target is blocked.
2. **`ssh`, `scp`, `sftp` and `rsync` are gated the same way**: a
   non-loopback or statically unresolvable remote destination is blocked (not
   merely warned) with the usual hint (`/network-guard off`). Loopback
   destinations and purely local invocations stay allowed.
3. **`git clone/fetch/pull` and package installers (`npm`, `pnpm`, `yarn`,
   `pip`, `cargo`, `gem`, ...) are deliberately not gated.** They talk to a
   destination configured in the project or user environment (a git remote,
   the package registry) rather than to a host the agent names ad hoc, and
   they are so central to agent workflows that gating them would push users to
   switch the whole guard off, which would also re-open curl/wget.
4. **Everything stays behind the existing per-project flag**
   (`disableNetworkGuard` / `/network-guard off`): with the guard disabled
   none of the new blocks fire. The GitHub API destructive-request check for
   HTTPie/xh is independent and keeps working in both states.

Every host is classified by the existing `classifyTarget` / `isLoopbackHost`,
so loopback, private-network, single-label, `*.local` and unresolvable rules
are identical to curl's. Only the client's own arguments count (up to the
first shell operator) and only in command position (`which ssh`, `man rsync`,
`brew install xh`, `echo http` are not requests). The parsers live in
`src/rules/network-remote-clients.ts`; `network-guard.ts` dispatches per client.

### How targets are extracted

- **HTTPie/xh** `[flags] [METHOD] URL [ITEM...]`: flags and their values are
  skipped using `HTTPIE_VALUE_FLAGS`, shared with the workdir guard. The first
  positional is the method when it is a known HTTP method; otherwise it is the
  URL and, because HTTPie reads any alphabetic first word as the method, an
  alphabetic first word also makes the second positional a target unless it
  looks like a request item (`name=x`, `Host:example.com`). `--proxy
  PROTOCOL:URL` names a host. `:3000/x` and `:/x` (localhost shorthand) are
  allowed. `--offline` builds the request without sending it, so it is allowed.
- **ssh** `[options] [user@]host [command...]`: value-taking options
  (`-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w`) are
  skipped; the first other word is the destination (`user@` stripped, bare IPv6
  such as `dev@::1` bracketed, `ssh://` URLs accepted); the next non-option
  word starts the remote command and is not a target. `-J` and
  `-o ProxyJump=` jump hosts and `-o HostName=` are targets too.
- **scp / rsync**: an operand is remote when a `:` occurs before any `/`
  (`user@host:path`, `host::module`, `[::1]:path`) or it is a `scp://` /
  `rsync://` URL, as the tools themselves decide; `./a:b` and `dir/a:b` are
  local. An operand with a variable or substitution before that decision point
  (`"$DEST"`, `user@$HOST:/x`) is unresolvable and blocked; `./out/$NAME` is
  local. scp also reads `-J` / `-o ProxyJump=`. Options that take a value are
  skipped (rsync long options listed in the module), so `-e "ssh -p 2222"` or
  `--exclude a:b` are not operands.
- **sftp**: the first operand is the destination (`host`, `host:path`,
  `sftp://`); `-J` / `-o` as for scp.

## Consequences

- **Behavior change**: projects that use HTTPie/xh/ssh/scp/sftp/rsync towards
  external hosts must run `/network-guard off` once. Local rsync/scp and
  loopback targets are unaffected.
- Unknown value-taking options are treated as boolean, so their value may be
  read as an operand. That can only add false blocks, never hide a host.
- Known limitations: hosts hidden behind `~/.ssh/config` aliases look like
  single-label names and are blocked; `ssh -o ProxyCommand=`, `-F` config
  files and ssh port forwards (`-L`, `-R`, `-D`, `-W`) are not inspected;
  `rsync -e/--rsh` commands are not parsed for jump hosts; `ssh-copy-id` and
  other helpers are not gated; variable-based operands (`rsync -a "$SRC/"
  "$DST/"`) are blocked even when local; inline interpreter code
  (`python -c "import requests; ..."`) stays out of scope.
- Possible follow-up: gating git/package-manager commands that name an
  explicit URL (`git clone https://...`, `pip install git+https://...`,
  `npm install https://...`).
