import {
	checkCommandWorkdir,
	checkPathInsideWorkdir,
	checkToolInputWorkdir,
} from "../src/rules/workdir-guard";
import { type CheckResult } from "../src/rules/types";
import { joinedProgramOutsideRoot } from "../src/rules/program-operands";
import { performance } from "node:perf_hooks";
import { hasLinearScaling } from "./helpers";
import { mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

const CWD = "/home/user/projects/demo";

function run(command: string): CheckResult {
	return checkCommandWorkdir(command, CWD);
}

let passed = 0;
let failed = 0;

function case_(command: string, expectBlocked: boolean, note?: string): void {
	const result = run(command);
	const blocked = result.dangerous;
	const ok = blocked === expectBlocked;
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} ${command} ${note ? `- ${note}` : ""}`);
	if (!ok) {
		console.error(`  expected blocked=${expectBlocked}, got blocked=${blocked} reason=${result.reason}`);
	}
}

function joinedRootCase(command: string, root: string): void {
	const result = run(command);
	const ok = result.dangerous && result.reason.includes(root);
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} ${command} - block reason names ${root}`);
	if (!ok) console.error(`  expected a block naming ${root}, got blocked=${result.dangerous} reason=${result.reason}`);
}

case_("cat ./README.md", false, "relative path inside cwd");
case_("cat src/index.ts", false, "relative path inside cwd");
case_("ls .", false, "dot is inside cwd");
case_("ls ./subdir", false, "subdir inside cwd");
case_("cd ./subdir && cat file.txt", false, "cd inside the boundary");

case_("cat /etc/passwd", true, "absolute path outside cwd");
case_("rm /tmp/../etc/passwd", true, "path traversal outside cwd");
case_("cat ../../secret.txt", true, "parent dir traversal outside cwd");
case_("cat ~/document.txt", true, "home dir outside cwd");
case_("echo \"~4px\"", false, "quoted leading tilde is a relative path");
case_("echo \"~4 px\"", false, "quoted leading tilde with a space is a relative path");
case_("echo '~/x'", false, "single-quoted leading tilde is a relative path");
case_("cat \"~/x\"", false, "double-quoted leading tilde is a relative path");
case_("echo a~4", false, "a tilde that is not leading is text");
case_("cat \"~/../../x\"", true, "quoted tilde folder traversal outside cwd is blocked");
case_("cat ~/x", true, "unquoted tilde keeps the home expansion");
case_("cat ~/.ssh/x", true, "unquoted tilde in a hidden directory keeps the home expansion");
case_("cat ~/\"x\"", true, "a tilde quoted after the slash does not change the verdict");
case_("bash -c \"cat ~/x\"", true, "a tilde in a shell string keeps the home expansion");
case_("eval \"cat ~/.ssh/x\"", true, "a tilde in an eval string keeps the home expansion");
case_("eval cat \"~/x\"", true, "a quoted tilde operand of an executor keeps the home expansion");
case_("ssh host \"cat ~/x\"", true, "a tilde in a remote command keeps the home expansion");
case_("rm -rf \"~/x\"", true, "a quoted tilde operand of rm keeps the home expansion");
case_("rmdir \"~/x\"", true, "a quoted tilde operand of rmdir keeps the home expansion");
case_("unlink \"~/x\"", true, "a quoted tilde operand of unlink keeps the home expansion");
case_("shred \"~/x\"", true, "a quoted tilde operand of shred keeps the home expansion");
case_("python3 -c 'open(os.path.expanduser(\"~/.ssh/x\"))'", true, "a tilde in an interpreter script keeps the home expansion");
case_("echo \"~\"", false, "a lone quoted tilde is a relative path");
case_("ls '~4 px'", false, "a quoted tilde word with a space is a relative path");
case_("xargs cat \"~/x\"", true, "a quoted tilde operand after xargs keeps the home expansion");
case_("cat \"~\"/x", true, "a quoted tilde glued to an unquoted slash keeps the home expansion");
case_("echo '~4'x", true, "a quoted tilde glued to unquoted text keeps the home expansion");
case_("for f in \"~/.bashrc\"; do bash -c \"cat $f\"; done", true, "a quoted tilde the line may expand keeps the home expansion");
case_("for f in \"~/x\"; do eval mv $f /tmp/old; done", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo \"~/x\" | while read -r f; do bash -c \"cat $f\"; done", true, "a quoted tilde the line may expand keeps the home expansion");
case_("dirs=(\"~/a\"); for d in \"${dirs[@]}\"; do eval ls $d; done", true, "a quoted tilde the line may expand keeps the home expansion");
case_("backup() { bash -c \"cp -r $1 backup/\"; }; backup \"~/project\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("target=$(printf '%s' \"~/x\"); eval \"chmod 755 $target\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("eval $(echo \"~/x\")", true, "a quoted tilde the line may expand keeps the home expansion");
case_("bash -c \"$(echo '~/x')\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("source <(echo \"~/x\")", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo \"~/x\" | sh", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo \"~/x\" | /bin/sh", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo \"~/x\" | sudo -s", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo \"~/x\" | tee a.sh | bash", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo \"~/x\" > run.sh; sh run.sh", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo \"~/x\" > run.sh; ./run.sh", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo \"~/x\" > run.sh; chmod +x run.sh && ./run.sh", true, "a quoted tilde the line may expand keeps the home expansion");
case_("flock /tmp/lock -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("flock -n /tmp/lock --command \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("$SHELL -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("sudo $SHELL -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("\"$BASH\" -c '~/x'", true, "a quoted tilde the line may expand keeps the home expansion");
case_("bash > log -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("eval > log cat \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("cat \"~/x\"; bash build.sh", true, "a quoted tilde the line may expand keeps the home expansion");
case_("cat \"~/x\"; . ./env.sh", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo $(cat \"~/x\")", true, "a quoted tilde the line may expand keeps the home expansion");
case_("git -c alias.z=\"!cat $f\" z \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("for f in \"~/x\"; do npm exec -c \"cat $f\"; done", true, "a quoted tilde the line may expand keeps the home expansion");
case_("ash -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("busybox ash -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("csh -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("tcsh -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("mksh -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("rbash -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("nix-shell --run \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("mosh host \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("autossh host \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("adb shell \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("sem \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("xterm -e \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("watchexec \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("at now \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("batch \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("echo \"~4px\" >> notes.txt", false, "a quoted tilde nothing on the line expands is a relative path");
case_("echo \"~/x\" | grep x", false, "a quoted tilde nothing on the line expands is a relative path");
case_("gh pr create --title \"~4px\"", false, "a quoted tilde nothing on the line expands is a relative path");
case_("cd src && echo \"~4px\"", false, "a quoted tilde nothing on the line expands is a relative path");
case_("echo \"~4px\" && npm test", false, "a quoted tilde nothing on the line expands is a relative path");
case_("for i in 1 2; do echo \"~4px\"; done", false, "a quoted tilde nothing on the line expands is a relative path");
case_("sort -t \"~\" f", false, "a quoted tilde nothing on the line expands is a relative path");
case_("cat \"~/x\" 2>&1 | head -5", false, "a quoted tilde nothing on the line expands is a relative path");
case_("ls .; cat \"~/x\"", false, "a quoted tilde nothing on the line expands is a relative path");
case_("trap \"~/x\" EXIT", true, "a quoted tilde the line may expand keeps the home expansion");
case_("alias c=\"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("compgen -C \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("powershell.exe -Command Remove-Item -Recurse -Force \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("PowerShell.EXE Get-Content \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("pwsh.exe -c Get-Content \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("bash.exe -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("wsl cat \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("wsl.exe cat \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("for f in \"~/x\"; do cat \"$HOME${f#\\\\~}\"; done", true, "a quoted tilde the line may expand keeps the home expansion");
case_("for f in \"~/x\"; do cat \"${HOME}${f:1}\"; done", true, "a quoted tilde the line may expand keeps the home expansion");
case_("printenv HOME; cat \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("MSG=\"hello test\" $SHELL -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("MSG=hello\\ test $SHELL -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("A=${B:-a test} $SHELL -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("nu -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("xonsh -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("yash -c \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("heroku run \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("pdsh \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("pssh \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("ansible all -a \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("pueue add \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("ts \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("limactl shell vm \"~/x\"", true, "a quoted tilde the line may expand keeps the home expansion");
case_("cat.exe \"~/x\"", false, "a quoted tilde nothing on the line expands is a relative path");
case_("echo \"~/wsl.txt\"", false, "a quoted tilde nothing on the line expands is a relative path");
case_("cat \"~/app.ts\"", false, "a quoted tilde nothing on the line expands is a relative path");
case_("echo \"~/nu/x\" | grep nu.txt", false, "a quoted tilde nothing on the line expands is a relative path");
case_("echo \"~4px home\"", false, "a quoted tilde nothing on the line expands is a relative path");
case_("MSG=hello echo \"~/x\" | grep x", false, "a quoted tilde nothing on the line expands is a relative path");
case_("echo \"a b\" \"~4px\" | grep x", false, "a quoted tilde nothing on the line expands is a relative path");
case_("cp /var/log/syslog ./", true, "absolute source outside cwd");
case_("cd /etc && cat passwd", true, "cd escapes the boundary");
case_("cat \"$HOME/secret\"", true, "variable path cannot be verified");

case_("cat /tmp/file.txt", false, "tmp path allowed");
case_("cp ./file.txt /tmp/", false, "tmp destination allowed");
case_("rm /tmp/temp.log", false, "tmp removal allowed");
case_("mkdir /tmp/newdir", false, "tmp mkdir allowed");
case_("rm -rf /tmp", true, "the temp root itself is not a temp file");
case_("cd /tmp", false, "cd into the temp root is allowed");
case_("cd /private/tmp && ls", false, "cd into the canonical temp root is allowed");
case_("pushd /tmp", false, "pushd into the temp root is allowed");
case_("ls /tmp", false, "listing the temp root is allowed");
case_("cd /tmp && cat a.txt", false, "relative path after cd /tmp stays in temp");
case_("cd /tmp && rm -rf foo", false, "temp file removal after cd /tmp");
case_("cd /tmp && cat ../etc/passwd", true, "leaving temp after cd /tmp is blocked");
case_("cd /tmp && cd .. && ls", true, "cd out of temp is blocked");

case_("echo cd a/b && cat ../../x/y", true, "cd as an argument does not shift the cwd");
case_("echo 'cd' a/b && rm -rf ../../x/y", true, "quoted cd argument does not shift the cwd");
case_(": # cd a/b\ncat ../../x/y", true, "cd inside a comment does not shift the cwd");
case_("echo cd a/b && cat x/y", false, "cd as an argument, paths inside");
case_("cd nope/a; rm -rf ../../x/y", true, "cd followed by ; may have failed");
case_("cd a/b || true; cat ../../x/y", true, "cd guarded by || true may have failed");
case_("cd a/b & cat ../../x/y", true, "background cd does not take effect");
case_("cd a/b | cat ../../x/y", true, "cd in a pipeline does not take effect");
case_("false && cd a/b; cat ../../x/y", true, "skipped cd");
case_("true || cd a && cat ../../x/y", true, "cd skipped by ||");
case_("cd a && false || cat ../../x/y", true, "|| branch runs when cd failed");
case_("cd a && true; cat ../../x/y", true, "certainty ends with the && chain");
case_("cd a && cd b; cat ../../../x/y", true, "every cd of the chain may have failed");
case_("cd a && (cd b && ls); cat ../../x/y", true, "subshell cd does not leak");
case_("cd src; cat ../x/y", true, "unchained cd: path checked from both directories");
case_("cd sub; ls", false, "unchained cd without escaping paths");
case_("cd a; cd b; ls", false, "two unchained cds without escaping paths");
case_("cd a || cd b; rm -rf ../../x", true, "cd through || then a delete outside");
case_("cd sub\nls a/b", false, "cd on its own line, paths inside");
case_("cd ./subdir && cat ../README.md", false, "chained cd shifts the cwd");
case_("cd a && cd b && cat ../../x/y", false, "chained cds");
case_("cd a &&\ncat ../x/y", false, "newline after && continues the chain");
case_("cd src && cat ../a/b | grep -f ../c/d", false, "pipeline inside the && chain");
case_("cd src && make 2>&1 | tail -5 && cat ../x/y", false, "2>&1 is not a background operator");
case_("cd src || exit 1; cat ../x/y", false, "cd || exit is certain");
case_("cd src || return; cat ../x/y", false, "cd || return is certain");
case_("cd src || exit 1; cat ../../x/y", true, "cd || exit still checks the boundary");
case_("(cd src && ls) && cat README.md", false, "subshell cd");
case_("FOO='a b' cd src && cat ../x/y", false, "cd after an assignment");
case_("if cd src; then ls; fi", false, "cd as a condition");
case_("cd .'.'", true, "quote-concatenated ..");
case_("cd '.'.", true, "quote-concatenated ..");
case_("cd .'.' && cat secrets/key.pem", true, "quote-concatenated cd target");
case_("ls .'.'", true, "quote-concatenated path");
case_("grep -r x .\".\"", true, "quote-concatenated path, double quotes");
case_("cat sr'c'/a.ts", false, "quote-concatenated path inside");
case_("echo 'a'\"b/c\"", false, "adjacent quoted segments inside");
case_("cd\ncat .ssh/id_rsa", true, "bare cd on its own line goes home");
case_("cd \\\n..", true, "line continuation");
case_("eval 'cd ..'", true, "eval string without a slash");
case_("eval 'cd ..; rm -rf x'", true, "eval string with cd");
case_("eval cd ..", true, "eval cd");
case_("builtin cd ..", true, "builtin cd");
case_("alias up='cd ..'", true, "alias running cd");
case_("trap 'cd ..' EXIT", true, "trap running cd");
case_("eval \"\\cd .. && rm -rf project\"", true, "eval string with an escaped cd stays blocked");
case_("bash -c \"eval \\\"\\cd .. && rm -rf project\\\"\"", true, "nested bash eval with an escaped cd stays blocked");
case_("su -c \"\\cd .. && rm -rf project\"", true, "su -c string with an escaped cd stays blocked");
case_("eval \"c\\d .. && rm x\"", true, "eval string with an escaped cd inside a word stays blocked");
case_("trap \"\\cd ..\" EXIT", true, "trap running an escaped cd stays blocked");
case_("eval \"..\\/..\\/..\\/x.sh\"", true, "eval relative path with escaped slashes stays blocked");
case_("eval \"\\/etc\\/x.sh\"", true, "eval absolute path with escaped slashes stays blocked");
case_("trap \"\\/etc\\/x.sh\" EXIT", true, "trap absolute path with escaped slashes stays blocked");
case_("su -c \"\\/etc\\/x.sh\"", true, "su -c absolute path with escaped slashes stays blocked");
case_("su --command \"\\/etc\\/x.sh\"", true, "su --command absolute path with escaped slashes stays blocked");
case_("su --command=\"\\/etc\\/x.sh\"", true, "su --command attached absolute path with escaped slashes stays blocked");
case_("su --command=\"\\cd .. && rm x\"", true, "su --command attached escaped cd stays blocked");
case_("su -c\"\\cd .. && rm x\"", true, "su -c attached escaped cd stays blocked");
case_("eval \"c\"\"d .. && rm x\"", true, "eval glued quoted segments form cd and stay blocked");
case_("parallel \"\\/etc\\/x.sh\"", true, "parallel absolute path with escaped slashes stays blocked");
case_("eval '\\cd .. && rm -rf project'", true, "single-quoted eval string with an escaped cd stays blocked");
case_("eval \"ls src\"", false, "eval with a simple inside command stays allowed");
case_("eval \"npm test\"", false, "eval with npm test stays allowed");
case_("trap \"echo done\" EXIT", false, "trap with a harmless command stays allowed");
case_("trap - EXIT", false, "trap reset stays allowed");
case_("bash -lc \"\\cd .. && rm -rf project\"", true, "bash short flag cluster with c stays blocked");
case_("bash -ic \"\\cd .. && rm -rf project\"", true, "bash -ic short flag cluster stays blocked");
case_("zsh -lc \"\\cd .. && rm -rf project\"", true, "zsh short flag cluster with c stays blocked");
case_("sh -ec \"\\cd .. && rm -rf project\"", true, "sh short flag cluster with c stays blocked");
case_("bash -lc \"..\\/..\\/..\\/x.sh\"", true, "bash -lc relative escaped path stays blocked");
case_("bash -lc \"\\/etc\\/x.sh\"", true, "bash -lc absolute escaped path stays blocked");
case_("su -lc \"\\cd .. && rm x\"", true, "su -lc escaped cd stays blocked");
case_("su -lc \"\\/etc\\/x.sh\"", true, "su -lc absolute escaped path stays blocked");
case_("su --session-command \"\\cd .. && rm x\"", true, "su --session-command escaped cd stays blocked");
case_("su --session-command=\"\\/etc\\/x.sh\"", true, "su --session-command attached escaped path stays blocked");
case_("sudo -u root su -c \"\\cd .. && rm x\"", true, "su behind sudo options stays blocked");
case_("timeout 5 su -c \"\\cd .. && rm x\"", true, "su behind timeout stays blocked");
case_("timeout 5 parallel \"\\cd .. && rm x\" ::: 1", true, "parallel escaped cd behind timeout stays blocked");
case_("find . -exec su -c \"\\cd .. && rm x\" \\;", true, "su in find -exec escaped cd stays blocked");
case_("CMD=\"\\cd .. && rm x\"; eval \"$CMD\"", true, "assignment with escaped cd then eval stays blocked");
case_("alias up=\"\\cd ..\"", true, "alias with escaped cd stays blocked");
case_("npx -c \"\\cd .. && rm x\"", true, "npx -c escaped cd stays blocked");
case_("parallel \"wc -l {}\" ::: src/a.ts src/b.ts", false, "parallel simple command stays allowed");
case_("ls src | parallel \"wc -l {}\"", false, "parallel simple command in a pipeline stays allowed");
case_("parallel -j 4 \"npm run {}\" ::: lint test", false, "parallel npm run command stays allowed");
case_("parallel 'echo {}' ::: a b", false, "parallel echo command stays allowed");
case_("bash -lc \"npm test\"", false, "bash -lc allowed command stays allowed");
case_("su - postgres -c \"psql\"", false, "su - postgres -c allowed command stays allowed");
case_("bash -euo pipefail -c \"\\/etc\\/x.sh\"", true, "bash -euo pipefail -c escaped path stays blocked");
case_("bash -c -- \"\\/etc\\/x.sh\"", true, "bash -c -- escaped path stays blocked");
case_("bash -lc -- \"\\/etc\\/x.sh\"", true, "bash -lc -- escaped path stays blocked");
case_("timeout 5 su -c \"\\/etc\\/x.sh\"", true, "su -c escaped path behind timeout stays blocked");
case_("find . -exec su -c \"\\/etc\\/x.sh\" \\;", true, "su -c escaped path in find -exec stays blocked");
case_("timeout 5 parallel \"\\/etc\\/x.sh\" ::: 1", true, "parallel escaped path behind timeout stays blocked");
case_("npx -c \"\\/etc\\/x.sh\"", true, "npx -c escaped path stays blocked");
case_("parallel \"printf '%s\\n' {}\" ::: a b", false, "parallel printf command stays allowed");
case_("parallel 'grep -c \"\\.ts\" {}' ::: a b", false, "parallel grep command stays allowed");
case_("parallel 'echo {} | tr a \"\\n\"' ::: a b", false, "parallel echo and tr command stays allowed");
case_("bash -euo pipefail -c 'npm test'", false, "bash -euo pipefail -c allowed command stays allowed");
case_("npx tsc -p tsconfig.json", false, "npx tsc stays allowed");
case_("CDPATH=/ cd etc && cat passwd", true, "CDPATH assignment");
case_("export CDPATH=..; cd other", true, "exported CDPATH");
case_("unset CDPATH", false, "unsetting CDPATH");
case_("rm -rf {..,}/x", true, "brace expansion to ..");
case_("cat {/etc/passwd,}", true, "brace expansion to an absolute path");
case_("ls {..,}", true, "brace expansion without a slash");
case_("cd src/{..,}/..", true, "brace expansion in cd");
case_("cat src/{a,b}.ts", false, "brace expansion inside");
case_("mkdir -p a/{b,c}/d", false, "brace expansion inside");
case_("cd `pwd`/..", true, "backtick in cd target");
case_("cat `pwd`/../x", true, "backtick in path");
case_("make -C.. all", true, "attached -C");
case_("tar -C/ -xf a.tar", true, "attached -C");
case_("git -C../x status", true, "attached -C");
case_("make -Csrc all", false, "attached -C inside");
case_("grep -C3 foo src/a.ts", false, "-C with a number is not a directory");

case_("dd if=/etc/passwd of=out", true, "dd absolute input");
case_("dd if=~/.ssh/id_rsa of=k", true, "dd home input");
case_("dd if=\"$HOME/x\" of=k", true, "dd quoted variable input");
case_("dd if=$HOME/x of=k", true, "dd unquoted variable input");
case_("dd if=$FILE of=out", false, "dd variable without a path suffix is not checked");
case_("sudo dd if=/etc/x", true, "dd input behind sudo");
case_("timeout 5 dd if=/etc/passwd of=out", true, "dd input behind timeout");
case_("ls | xargs -I{} dd if=/etc/x of={}", true, "dd input behind xargs");
case_("find src -exec dd if=/etc/passwd of=out \\;", true, "dd input behind find exec");
case_("dd if=/dev/disk0 of=out", true, "dd non-allowlisted input device");
case_("dd of=out if=/etc/passwd", true, "dd input after output");
case_("dd bs=1 if=\"/etc/passwd\"", true, "dd quoted input");
case_("D=/etc; dd if=$D/passwd of=out", true, "dd input through an outside literal assignment");
case_("dd if=/dev/zero of=out bs=1M count=1", false, "dd zero input");
case_("dd if=/dev/urandom of=out", false, "dd urandom input");
case_("dd if=/dev/random of=out", false, "dd random input");
case_("dd if=/dev/null of=out", false, "dd null input");
case_("dd if=/dev/stdin of=out", false, "dd stdin input");
case_("sudo dd if=\"/dev/zero\" of=out", false, "quoted allowlisted input behind sudo");
case_("find src -exec dd if=/dev/zero of=out \\;", false, "allowlisted input behind find exec");
case_("dd if=src/a of=out", false, "dd relative input with a slash");
case_("dd if=a of=b", false, "dd relative input");
case_("dd if=/tmp/a of=out", false, "dd temp input");
case_("D=src; dd if=$D/a of=out", false, "dd input through an inside literal assignment");
case_("echo if=/etc/x", false, "if operand of another command");
case_("printf if=/etc/x", false, "if operand of printf");
case_("dd if=a of=/etc/x", true, "dd output check is unchanged");
case_("dd if=/dev/zero of=/dev/zero", true, "input device allowance does not apply to output");
case_("D=/etc\ntimeout 5 dd of=out if=\"$D/passwd\"", true, "multi-line dd input through an assignment and wrapper");
case_("D=src\ndd if=\"$D/a\" of=out", false, "multi-line dd input through an inside assignment");

case_("dd if=\"$(cd .. && ls *.img | head -1)\" of=out", true, "dd input substitution leaving the workdir");
case_("dd if=\"`ls -t ~/Downloads/*.iso | head -1`\" of=out", true, "dd input backticks reading outside");
case_("dd if=\"`rm -rf /etc`\" of=out", true, "dd input backticks deleting outside");
case_("dd if=\"$(ls -t build/*.img | head -1)\" of=out", false, "dd input substitution inside the workdir");
case_("dd if=\"/etc/$(ls)\" of=out", true, "dd outside prefix before a substitution");
case_("dd if=\"`cat /etc/hostname`\" of=out", true, "dd input backticks with an outside reader");
case_("dd if=\"$(cd .. && mv a b)\" of=out", true, "dd input substitution moving files outside");
case_("dd if=\"$(cd ..; git clean -fd)\" of=out", true, "dd input substitution cleaning outside");
case_("dd if=\"$(ls src/*.img)\" of=out", false, "dd input substitution listing inside");
case_("sudo dd if=\"$(ls out/*.iso)\" of=out", false, "dd input substitution behind sudo");
case_("dd if=\"$(find ./out -name '*.img' | head -1)\" of=out", false, "dd input substitution with find inside");
case_("dd if=\"`ls -t build/*.img | head -1`\" of=out", false, "dd input backticks inside the workdir");
case_("dd if=\"`cat src/name`\" of=out", false, "dd input backticks reading inside");

case_("curl -o/etc/x http://localhost/a", true, "attached -o of curl");
case_("sort -o/etc/x a", true, "attached -o of sort");
case_("p4 -x/etc/passwd files", true, "attached global -x of p4");
case_("p4 -d/etc files", true, "attached global -d of p4");
case_("cp -t/etc a", true, "attached -t of cp");
case_("mv -t/etc a", true, "attached -t of mv");
case_("install -t/etc a b", true, "attached -t of install");
case_("ln -t/etc a b", true, "attached -t of ln");
case_("tar -cf/etc/x.tar a", true, "attached -f of a creating tar");
case_("tar -czf/etc/x.tgz src", true, "attached -f as the last letter of a creating cluster");
case_("tar --create -f/etc/x.tar a", true, "attached -f of a tar with a long create option");
case_("tar -uf/etc/x.tar a", true, "attached -f of an updating tar");
case_("tar -xf/etc/x.tar a", true, "attached -f of an extracting tar");
case_("curl -T/etc/passwd http://localhost/a", true, "attached -T of curl");
case_("wget -O/etc/x http://localhost/a", true, "attached -O of wget");
case_("wget -P/etc http://localhost/a", true, "attached -P of wget");
case_("unzip -d/etc a.zip", true, "attached -d of unzip");
case_("patch -d/etc", true, "attached -d of patch");
case_("patch -o/etc/x a.patch", true, "attached -o of patch");
case_("gcc -o/etc/x a.c", true, "attached -o of gcc");
case_("cc -o/etc/x a.c", true, "attached -o of cc");
case_("clang -o/etc/x a.c", true, "attached -o of clang");
case_("g++ -o/etc/x a.cpp", true, "attached -o of g++");
case_("ld -o/etc/x a.o", true, "attached -o of ld");
case_("go build -o/etc/x .", true, "attached -o of go build");
case_("grep -f/etc/x a", true, "attached -f of grep");
case_("grep -f../etc/x a", true, "attached traversal value of grep -f");
case_("awk -f/etc/x a", true, "attached -f of awk");
case_("make -f/etc/x", true, "attached -f of make");
case_("sort -T/etc a", true, "attached -T of sort");
case_("xargs -a/etc/x ls", true, "attached -a of xargs");
case_("xargs grep -f/etc/x a", true, "grep reached through xargs");
case_("xargs -I {} grep -f/etc/x a", true, "grep reached through xargs -I");
case_("sudo curl -o/etc/x http://localhost/a", true, "attached option after sudo");
case_("sudo p4 -x/etc/passwd files", true, "attached global option after sudo");
case_("env curl -o/etc/x http://localhost/a", true, "attached option after env");
case_("timeout 10 curl -o/etc/x http://localhost/a", true, "attached option after timeout with a duration");
case_("nice -n 5 curl -o/etc/x http://localhost/a", true, "attached option after nice -n");
case_("find . -exec curl -o/etc/x {} \\;", true, "attached option after find -exec");
case_("curl -sSo/etc/x http://localhost/a", true, "table option as the last letter of a cluster");
case_("curl -sS -o/etc/x http://localhost/a", true, "table option on its own token with a cluster");
case_("FOO=1 curl -o/etc/x http://localhost/a", true, "attached option after an assignment");
case_("curl -o/etc/../../etc/x http://localhost/a", true, "attached value with an inner .. segment");
case_("gcc -I/usr/include a.c", false, "attached -I of gcc is not in the table");
case_("gcc -L/usr/lib a.c", false, "attached -L of gcc is not in the table");
case_("awk -F/ '{print $1}' a", false, "attached -F of awk is a pattern");
case_("cut -d/ -f1 a", false, "attached -d of cut is not in the table");
case_("grep -e/api/ a", false, "attached -e of grep is a pattern");
case_("grep -o/x/ a", false, "attached -o of grep is a pattern");
case_("docker run -v/etc:/x img", false, "attached -v of docker is not in the table");
case_("ssh -i/x host", false, "attached -i of ssh is not in the table");
case_("sort -t/etc a", false, "attached -t of sort is a separator, not in the table");
case_("p4 sync -x/etc/passwd", false, "attached -x of p4 is not read after the subcommand");
case_("cc -o/tmp/a a.c", false, "attached -o into a temp directory");
case_("curl -o/dev/null http://localhost", false, "attached -o to the null device");
case_("curl -so /dev/null http://localhost/a", false, "output option at the end of a cluster with a separate null device");
case_("curl -sSfo /dev/null http://localhost/a", false, "output option at the end of a longer cluster with a separate null device");
case_("wget -qO /dev/null http://localhost/a", false, "cluster output option of wget with a separate null device");
case_("tar -cf /dev/null src", false, "cluster -f of a creating tar with a separate null device");
case_("curl -sSLo /dev/null -w '%{http_code}' http://localhost/a", false, "cluster output option before further options");
case_("sudo curl -so /dev/null http://localhost/a", false, "cluster output option after sudo");
case_("timeout 5 curl -so /dev/null http://localhost/a", false, "cluster output option after timeout with a duration");
case_("sort -uo /dev/null a", false, "cluster output option of sort with a separate null device");
case_("echo http://localhost/a | xargs -n1 curl -so /dev/null", false, "cluster output option behind xargs with an option");
case_("echo http://localhost/a | xargs -P 4 -n 1 curl -so /dev/null", false, "cluster output option behind xargs options with values");
case_("ls | xargs -n1 echo; curl -so /dev/null http://localhost/a", false, "cluster output option in the command after xargs");
case_("echo http://localhost/a | xargs -n1 curl -so /etc/x", true, "cluster output option behind xargs with a path outside");
case_("ls | xargs -n1 grep x; rm -f /tmp", true, "command after xargs keeps its verdict");
case_("curl -so /etc/x http://localhost/a", true, "cluster output option with a separate path outside");
case_("curl -so ../../../x http://localhost/a", true, "cluster output option with a separate traversal value");
case_("tar -cf /etc/x.tar src", true, "cluster -f of a creating tar with a separate path outside");
case_("tar -xf /etc/x.tar", true, "cluster -f of an extracting tar with a separate path outside");
case_("cat /etc/x -so /dev/null", true, "cluster of a command outside the table keeps its verdict");
case_("cp a /dev/null", true, "last operand of cp with the null device keeps its verdict");
case_("curl -sT /etc/passwd http://localhost/a", true, "cluster read option with a separate path outside");
case_("wget -O - http://localhost/a", false, "stdout as the attached-looking option has no value");
case_("tar -czfout.tgz src", false, "attached -f with a relative value");
case_("cp -tsrc a", false, "attached -t with a relative value");
case_("make -fMakefile.dev", false, "attached -f with a relative value");
case_("make -j4 all", false, "attached -j with a numeric value");
case_("curl -b/etc/x http://localhost/a", false, "attached -b of curl is not in the table");
case_("echo curl -o/etc/x", false, "the command word of the string is not the command run");
case_("sed -es/a/b/ a", false, "attached -e of sed is a script");

case_("curl -osrc/../../../x http://localhost", true, "letter-leading value leaving the workdir");
case_("cp -tsrc/../../x a", true, "letter-leading value of cp -t leaving the workdir");
case_("go build -oout/../../x .", true, "letter-leading value of go build leaving the workdir");
case_("curl -o$HOME/x http://localhost", true, "attached value holding an unresolvable variable");
case_("cp -t$HOME a", true, "attached -t value holding an unresolvable variable");
case_("tar -czf$HOME/x.tgz a", true, "cluster with a variable value of tar -f");
case_("wget -Oa/../../x http://localhost/a", true, "letter-leading value of wget -O leaving the workdir");
case_("curl -osrc/../x http://localhost", false, "letter-leading value staying inside");
case_("cp -tsrc/lib a", false, "letter-leading relative value without traversal");
case_("D=out; curl -o$D/x http://localhost", false, "attached value holding a literal assignment");
case_("gcc -Lfoo/../../lib a.o", false, "first letter outside the table keeps its verdict");
case_("gcc -Iinclude/../../x a.c", false, "first letter outside the table keeps its verdict");
case_("gcc -fno-common a.c", false, "an option cluster with a dash is not a path");

case_("gcc -Idemo/include a.c", false, "a directory ending in the option letter");
case_("g++ -Ivideo/include -Lgo/lib a.cc", false, "a directory ending in the option letter");
case_("cc -Lrepo/lib -lx a.c", false, "a directory ending in the option letter");
case_("patch -p1 -ibuild/x.patch", false, "a directory ending in the option letter");
case_("make -Iconf/mk all", false, "a directory ending in the option letter");
case_("tar -Xconf/exclude -xfa.tar", false, "a directory ending in the option letter");
case_("tar -Tconf/files -cfa.tar", false, "a directory ending in the option letter");
case_("curl -Ademo/1.0 http://localhost", false, "a user agent ending in the option letter");
case_("p4 -cprod/x files", false, "a client name ending in the option letter");
case_("curl -sSo/etc/x http://localhost/a", true, "valueless letters before the option");
case_("unzip -od/etc a.zip", true, "valueless letters before the option");
case_("cp -rt/etc a", true, "valueless letters before the option");

case_("sort -T/tmp a", false, "temp root as a directory");
case_("wget -P/tmp http://localhost/a", false, "temp root as a directory");
case_("unzip -d/tmp a.zip", false, "temp root as a directory");
case_("cp -t/tmp a", false, "temp root as a directory");
case_("patch -d/tmp", false, "temp root as a directory");
case_("curl -o/tmp http://localhost/a", true, "temp root as an output file");
case_("tar -cf/tmp a", true, "temp root as an archive");

case_("tar -czf$OUT src", false, "plain variable, as with a space");
case_("tar -czf$NAME.tgz src", false, "plain variable, as with a space");
case_("make -f$MK all", false, "plain variable, as with a space");
case_("unzip -d$DIR a.zip", false, "plain variable, as with a space");
case_("for f in a b; do gcc -c $f.c -o$f.o; done", false, "plain variable, as with a space");
case_("gcc a.c -o$(basename a.c .c)", false, "substitution without a slash");
case_("curl -o$DIR/x http://localhost/a", true, "variable followed by a slash");
case_("unzip -d${HOME} a.zip", true, "home directory reference");

case_("gcc -c -o/dev/null a.c", false, "null device as compiler output");
case_("clang -o/dev/null a.c", false, "null device as compiler output");
case_("ld -o/dev/null a.o", false, "null device as linker output");
case_("go build -o/dev/null ./...", false, "null device as go output");
case_("tar -cf/dev/null src", false, "null device as tar output");
case_("gcc -o/dev/sda a.c", true, "another device as compiler output");
case_("tar -cf/dev/sda src", true, "another device as tar output");

case_("sudo -n cp -t/etc a", true, "sudo -n takes no value");
case_("sudo -n tar -czf/etc/x.tgz a", true, "sudo -n takes no value");
case_("sudo -S cp -t/etc a", true, "sudo -S takes no value");
case_("sudo -u bob cp -t/etc a", true, "sudo -u takes a value");
case_("timeout 5s curl -o/etc/x http://localhost/a", true, "duration with a unit");
case_("timeout 0.5 cp -t/etc a", true, "fractional duration");
case_("timeout -s KILL 5 cp -t/etc a", true, "timeout signal");
case_("time -p cp -t/etc a", true, "time -p takes no value");
case_("sudo -n cp -tsrc a", false, "relative target after sudo -n");
case_("timeout 5s curl -oout/a http://localhost/a", false, "relative output after a duration");

case_("stdbuf -oL cp -t/etc a", true, "stdbuf options are followed to the command");
case_("stdbuf --output=L cp -t/etc a", true, "stdbuf long option takes a value");
case_("stdbuf -o0 -e1L cp -t/etc a", true, "stdbuf option cluster");
case_("stdbuf cp -t/etc a", true, "stdbuf without options");
case_("stdbuf -oL sudo cp -t/etc a", true, "stdbuf followed by another wrapper");
case_("stdbuf -oL sed 's|../../../../x|y|' f", false, "sed script behind stdbuf is classified");
case_("stdbuf -oL tar czf /dev/null src", false, "null device as old-style tar output behind stdbuf");
case_("setsid curl -so/etc/x http://localhost/a", true, "setsid options are followed to the command");
case_("setsid -f curl -so/etc/x http://localhost/a", true, "setsid -f takes no value");
case_("setsid -w curl -o/etc/x http://localhost/a", true, "setsid -w takes no value");
case_("setsid curl -so /dev/null http://localhost/a", false, "null device as output behind setsid");
case_("setsid sort -uo /dev/null a", false, "null device as sort output behind setsid");
case_("doas -u bob tar -czf/etc/x.tgz a", true, "doas -u takes a value");
case_("doas -u bob env curl -o/etc/x http://localhost/a", true, "doas value followed by another wrapper");
case_("doas rm -rf /etc", true, "path-sensitive command behind doas");
case_("doas -C doas.conf rm x", false, "doas -C takes a config path");
case_("flock l cp -t/etc a", true, "flock lock file is skipped");
case_("flock -n l cp -t/etc a", true, "flock flag before the lock file");
case_("flock -w 5 l cp -t/etc a", true, "flock -w takes a value before the lock file");
case_("flock l sed 's|../../../../x|y|' f", false, "sed classified behind flock");
case_("flock l npm test", false, "flock keeps the command verdict");
case_("flock -n l -c 'npm test'", false, "flock -c is not consumed");
case_("doas -C /etc/doas.conf curl -so /dev/null http://localhost/a", true, "an outside doas config path stays blocked");
case_("watch -n 5 curl -so/etc/x http://localhost/a", true, "watch -n takes a value");
case_("watch -n5 curl -o/etc/x http://localhost/a", true, "watch attached interval value");
case_("caffeinate -w 42 curl -so/etc/x http://localhost/a", true, "caffeinate -w takes a value");
case_("caffeinate rm -rf /etc", true, "path-sensitive command behind caffeinate");
case_("command -p curl -so/etc/x http://localhost/a", true, "command -p takes no value");
case_("command curl -so/etc/x http://localhost/a", true, "command without -p");

case_("tar czf /dev/null src", false, "null device as old-style tar output");
case_("tar czf /etc/x.tgz src", true, "old-style tar options write outside");
case_("tar cf /etc/x.tar src", true, "old-style two-letter cluster with f");
case_("tar xf /etc/x.tar", true, "old-style extraction from outside");
case_("tar czf $DIR/x.tgz src", true, "old-style tar output through a variable");
case_("/Users/other/evil/ls", true, "non-system path command word");
case_("/Users/other/evil/bash a.sh", true, "non-system path shell");
case_("/Volumes/usb/git status", true, "non-system path git");
case_("/etc/x/python3 a.py", true, "non-system path interpreter");
case_("/usr/bin/../../Users/other/node a.js", true, "path with parent traversal is never a system path");
case_("/usr/bin/grep foo a.ts /dev/null", false, "system-path grep keeps the null device read allowance");
case_("ls | xargs -l tar czf /etc/x.tgz src", true, "xargs does not hide old-style tar options");
case_("find src -exec tar czf /etc/x.tgz {} \\;", true, "find -exec does not hide old-style tar options");

case_("/usr/bin/curl -so /dev/null http://localhost/a", false, "system-path command with a null output");
case_("/usr/bin/curl -so/etc/x http://localhost/a", true, "attached option of a system-path command");
case_("/usr/bin/curl -sSo /dev/null http://localhost/a", false, "system-path command with an option cluster");
case_("/usr/bin/tar czf /dev/null src", false, "system-path tar with a null output");
case_("/usr/bin/tar czf /etc/x.tgz src", true, "system-path tar writing outside");
case_("/usr/bin/sort -o /dev/null a", false, "system-path sort with a null output");
case_("/bin/echo hi", false, "system-path echo");
case_("sudo /usr/bin/curl -so/etc/x http://localhost/a", true, "system-path command behind sudo");

case_("p4 -u bob -x/etc/passwd files", true, "global option after another one with a value");
case_("p4 -p srv:1666 -u bob -d/etc sync", true, "global option after two others with values");
case_("p4 -c cl -d/etc sync", true, "global option after -c");
case_("p4 -u bob sync -x/etc/passwd", false, "not global after the subcommand");
case_("p4 -u bob -xfiles.txt files", false, "relative global option value");

case_("go build -o=/etc/x .", true, "Go attached form");
case_("go build -o=bin/x .", false, "Go attached form inside");
case_("go build -o=/dev/null .", false, "Go attached form to the null device");

case_("curl -o/etc/a=b http://localhost/a", true, "value holding an equals sign");
case_("curl -oout/a=b http://localhost/a", false, "relative value holding an equals sign");
case_("curl -4o/etc/x http://localhost/a", true, "digit in a cluster");
case_("xargs -0a/etc/x ls", true, "digit in a cluster");
case_("curl -4oout/a http://localhost/a", false, "digit in a cluster with a relative value");
case_("cd +1", true, "directory stack entry");
case_("cd src ..", true, "cd with two operands");
case_("pushd", true, "pushd without a directory");
case_("pushd ..", true, "pushd outside");
case_("pushd src && cat ../x/y && popd", false, "pushd tracks like cd");
case_("pushd a; popd; cat ../x/y", true, "after popd every visited directory is a candidate");
case_("cd src && popd && cat ../x/y", true, "popd returns to an earlier directory");
case_("chmod 777 /tmp", true, "changing the temp root itself is blocked");
case_("mv /tmp ./x", true, "moving the temp root away is blocked");
case_("mv /tmp/a.txt ./a.txt", false, "moving a temp file into the workdir is allowed");
case_("mv ~/.agents/skills/x.md ./", true, "moving a skill out removes it and is blocked");

case_(
	"grep -rn \"pattern\" docs/ .pi/ 2>/dev/null | head -30",
	false,
	"stderr redirected to the null device",
);
case_("echo output > /dev/null", false, "stdout redirected to the null device");
case_("curl -s http://localhost:8139/x 2>/dev/null", false, "curl stderr discarded to the null device");
case_("curl -s http://localhost:8139/x > out.txt", false, "curl stdout redirected inside the workdir");
case_("curl -s http://localhost:8139/x > /etc/curl.out", true, "curl stdout redirected outside the workdir");
case_("echo x >| .git/config", true, "clobber redirect into VCS metadata is blocked");
case_("echo x >| .git/hooks/pre-commit", true, "clobber redirect into VCS metadata is blocked");
case_("echo x >& .git/hooks/pre-commit", true, "combined redirect into VCS metadata is blocked");
case_("echo x >& .git/config", true, "combined redirect into VCS metadata is blocked");
case_("echo x >| ~/.agents/skills/a/SKILL.md", true, "clobber redirect into an installed skill is blocked");
case_("echo x >& ~/.agents/skills/a/SKILL.md", true, "combined redirect into an installed skill is blocked");
case_("echo x >| /etc/x", true, "clobber redirect outside the workdir is blocked");
case_("echo x >& /etc/x", true, "combined redirect outside the workdir is blocked");
case_("echo x >.git/config", true, "plain redirect into VCS metadata is blocked");
case_("echo x >>.git/config", true, "append redirect into VCS metadata is blocked");
case_("echo x 1>.git/config", true, "numbered redirect into VCS metadata is blocked");
case_("echo x 2>.git/config", true, "numbered redirect into VCS metadata is blocked");
case_("echo x &>.git/config", true, "combined redirect into VCS metadata is blocked");
case_("echo x &>>.git/config", true, "combined append redirect into VCS metadata is blocked");
case_("echo x <>.git/config", true, "read-write redirect into VCS metadata is blocked");
case_("echo x >|.git/config", true, "attached clobber redirect into VCS metadata is blocked");
case_("echo x >&.git/config", true, "attached combined redirect into VCS metadata is blocked");
case_("echo x > | .git/config", true, "spaced clobber redirect into VCS metadata is blocked");
case_("echo x > & .git/config", true, "spaced combined redirect into VCS metadata is blocked");
case_("echo x >| '.git/config'", true, "quoted clobber redirect target into VCS metadata is blocked");
case_('echo x >| ".git/config"', true, "double-quoted clobber redirect target into VCS metadata is blocked");
case_("echo x >& '.git/config'", true, "quoted combined redirect target into VCS metadata is blocked");
case_("echo x >| .git/con''fig", true, "quote-joined clobber redirect target into VCS metadata is blocked");
case_("echo x >| '.git/con'\"fig\"", true, "partly quoted clobber redirect target into VCS metadata is blocked");
case_("echo x >| $HOME/.git/config", true, "variable clobber redirect target keeps the block");
case_("echo x 2>| .git/config", true, "numbered clobber redirect into VCS metadata is blocked");
case_("echo x 2>& .git/config", true, "numbered combined redirect into VCS metadata is blocked");
case_("echo x >| sub/.git/config", true, "clobber redirect into nested VCS metadata is blocked");
case_("echo x >| .GIT/config", true, "clobber redirect into VCS metadata is case-insensitive");
case_("echo x >| .gitignore", false, "clobber redirect to a lookalike file stays allowed");
case_("bash -c 'echo x >| .git/config'", true, "clobber redirect inside a nested shell is blocked");
case_("sudo echo x >| .git/config", true, "clobber redirect behind a wrapper is blocked");
case_("echo x >| .git/config; echo y", true, "clobber redirect before a later command is blocked");
case_("echo x >| out.txt", false, "clobber redirect inside the workdir stays allowed");
case_("echo x >& out.txt", false, "combined redirect inside the workdir stays allowed");
case_("echo x >| /dev/null", false, "clobber redirect to the null device stays allowed");
case_("echo x >& /dev/null", false, "combined redirect to the null device stays allowed");
case_("echo x >| /tmp/out.txt", false, "clobber redirect in a temp file stays allowed");
case_("echo x >&1", false, "descriptor duplication to stdout stays allowed");
case_("echo x >&2", false, "descriptor duplication to stderr stays allowed");
case_("echo x 2>&1", false, "stderr duplication to stdout stays allowed");
case_("echo x >&-", false, "closing a descriptor stays allowed");
case_("echo x 1>&3", false, "descriptor duplication to another descriptor stays allowed");
case_("echo x 2>&-", false, "closing the stderr descriptor stays allowed");
case_("echo x '>|' .git/config", false, "a quoted clobber operator is text, so the target keeps its read verdict");
case_("echo output >> /dev/null", false, "appended stdout redirected to the null device");
case_("grep -n \"^A\" /dev/null", false, "grep reads the null device");
case_("grep x src/a.ts /dev/null", false, "grep reads the null device after another input");
case_("egrep x /dev/null", false, "egrep reads the null device");
case_("fgrep x /dev/null", false, "fgrep reads the null device");
case_("cat /dev/null", false, "cat reads the null device");
case_("diff /dev/null src/a.ts", false, "diff reads the null device");
case_("cmp /dev/null src/a.ts", false, "cmp reads the null device");
case_("wc -l /dev/null", false, "wc reads the null device");
case_("head -n 5 /dev/null", false, "head reads the null device");
case_("tail -n 5 /dev/null", false, "tail reads the null device");
case_("sudo cat /dev/null", false, "cat reads the null device behind sudo");
case_("env cat /dev/null", false, "cat reads the null device behind env");
case_("timeout 5 cat /dev/null", false, "cat reads the null device behind timeout");
case_("bash -c 'cat /dev/null'", false, "cat reads the null device in a nested shell");
case_("printf x | xargs cat /dev/null", false, "cat reads the null device behind xargs");
case_("find src -exec cat /dev/null \\;", false, "cat reads the null device behind find exec");
case_("for f in a; do cat /dev/null; done", false, "cat reads the null device in a loop");
case_("cd src && cat ../src/a.ts /dev/null", false, "cat reads the null device after cd");
case_("echo ok\ncat /dev/null", false, "cat reads the null device on a later line");
case_("cat \"/dev/null\"", false, "double-quoted null device operand");
case_("cat '/dev/null'", false, "single-quoted null device operand");
case_("cat /de'v'/null", false, "partly single-quoted null device operand");
case_("cat /dev/nul\"l\"", false, "joined quoted null device operand");
case_("cat -n /dev/null", false, "null device operand after an option");
case_("grep -nH x /dev/null", false, "null device operand after combined options");
case_("grep x /dev/null -n", false, "option after the null device operand");
case_("cat /dev/null -n", false, "cat option after the null device operand");
case_("diff --brief /dev/null src/a.ts", false, "diff option before the null device operand");
case_("diff -U3 /dev/null src/a.ts", false, "attached diff option value before the null device operand");
case_("head -n1 /dev/null", false, "attached head option value before the null device operand");
case_("grep -f /dev/null x", false, "a separate grep read-option value is allowed");
case_("grep -f/dev/null x", true, "the attached read-option check is unchanged");
case_("cat --unknown /dev/null", false, "read access after an unknown option is allowed for cat");
case_("diff --label /dev/null src/a.ts", false, "a separate diff option value is allowed");
case_("diff --label=/dev/null src/a.ts", false, "an attached diff label keeps its verdict");
case_("diff -U /dev/null src/a.ts", false, "a separate diff option value is allowed");
case_("head -n /dev/null", false, "a separate head option value is allowed");
case_("tail --pid /dev/null", false, "a separate tail option value is allowed");
case_("wc --files0-from /dev/null", false, "a separate wc read-option value is allowed");
case_("cat 2>/dev/null /dev/null", false, "redirect before the null device operand");
case_("cat /dev/null 2>&1", false, "redirect after the null device operand");
case_("cat < /dev/null", false, "null device as an input redirect");
case_("cat /dev/null > /dev/null", false, "null device read with output discarded");
case_("cat /dev/null /etc/passwd", true, "another outside operand remains blocked");
case_("cat /dev/disk0", true, "another device remains blocked");
case_("cat /dev/null/../disk0", true, "traversal away from the null device remains blocked");
case_("cat /dev/zero", true, "the zero device remains blocked for cat");
case_("less /dev/null", true, "an unlisted reader remains blocked");
case_("sort /dev/null", true, "an unlisted sorting command remains blocked");
case_("git diff --no-index /dev/null src/a.ts", true, "git diff remains outside the exception");
case_("rm /dev/null", true, "destructive null device access remains blocked");
case_("mv x /dev/null", true, "moving onto the null device remains blocked");
case_("ln -sf x /dev/null", true, "linking onto the null device remains blocked");
case_("chmod 777 /dev/null", true, "changing null device permissions remains blocked");
case_("cp ./file.txt /dev/null", true, "ordinary writes to the null device remain blocked");
case_("echo output > /dev/stdout", true, "other device paths remain blocked");
case_("echo output > /etc/passwd", true, "redirects to other outside paths remain blocked");
case_(
	"(npx vite --port 5199 >/tmp/vite-smoke.log 2>&1 &) && sleep 2 && curl -s http://localhost:5199/ | grep -o '<title>[^<]*</title>' && curl -s -o /dev/null -w '%{http_code}\\n' http://localhost:5199/src/main.js && pkill -f \"vite --port 5199\"",
	false,
	"curl output option discarded to the null device (issue #37)",
);
case_("curl -s -o /dev/null http://localhost:5199/", false, "curl -o /dev/null allowed");
case_("curl --output /dev/null http://localhost:5199/", false, "curl --output /dev/null allowed");
case_("wget -q -O /dev/null http://localhost:5199/", false, "wget -O /dev/null allowed");
case_("curl -o /etc/passwd http://localhost:5199/", true, "output option to other outside paths remains blocked");
case_("curl -o /dev/stdout http://localhost:5199/", true, "output option to other devices remains blocked");
case_("rm -o /dev/null", true, "destructive command operand stays blocked even after -o");
case_("cp -o ./file.txt /dev/null", true, "copy destination stays blocked even after -o");
case_("curl --output=/etc/passwd https://example.com", true, "attached output option value outside cwd (issue #39)");
case_("wget --output-document=~/.bashrc https://example.com", true, "attached output-document value in home dir");
case_("tar --file=/etc/shadow -t", true, "attached option value outside cwd");
case_("node build.js --config=../../secret.json", true, "attached relative option value escaping cwd");
case_("curl --output=/dev/null https://example.com", false, "attached output value to the null device");
case_("curl --output=./out.html https://example.com", false, "attached output value inside cwd");
case_("tar --file=/tmp/a.tar -t", false, "attached option value in temp dir");
case_("node build.js --base-url=https://example.com/a/b", false, "URL option values are not paths");
case_("git log --format=%h/%s", false, "format strings are free text");
case_("gh pr create --title=fix/api --body=/etc/notes", false, "title and body are free text");
case_("tar --exclude=/etc/x --file=./a.tar -t", true, "other attached absolute values outside cwd stay blocked");

case_(
	"sed -n '/ThreadsLista\\|ThreadRiga\\|threads /p' \"Hotello - Conversazioni.dc.html\" | head -5",
	false,
	"a slash-delimited sed address is a script, not a path",
);
case_(
	"cd .claude-design && sed -n '/pattern/p' \"Hotello - Conversazioni.dc.html\" | head -5",
	false,
	"a sed address script is allowed after changing to a subdirectory",
);
case_("sed -n '/pattern/p' src/file.txt", false, "a sed address script is allowed");
case_("sed -n -e '/pattern/p' src/file.txt", false, "a sed expression script is allowed");
case_("sed -n '/pattern/p' /etc/passwd", true, "a sed input outside the workdir remains blocked");
case_("sed -f /etc/script.sed src/file.txt", true, "a sed script file outside the workdir remains blocked");
case_("sed --file=/etc/script.sed src/file.txt", true, "an attached sed script file path remains blocked");
case_("sed -n '/pattern/w /etc/passwd' src/file.txt", true, "a sed script that writes outside remains blocked");
case_("sed --expression='/pattern/w /etc/passwd' src/file.txt", true, "an attached unsafe sed expression remains blocked");
case_("grep sed '/pattern/p'", true, "sed is only classified as a command at command start");
case_("sed 's|../../../../x|y|g' file.txt", false, "a substitution with the pipe delimiter is a script, not a path");
case_("sed 's#../../../../x#y#g' file.txt", false, "a substitution with the hash delimiter is a script, not a path");
case_("sed 's,../../../../x,y,g' file.txt", false, "a substitution with the comma delimiter is a script, not a path");
case_("sed 's:../../../../x:y:g' file.txt", false, "a substitution with the colon delimiter is a script, not a path");
case_("sed -i '' 's|../../../../x|y|g' file.txt", false, "an in-place substitution with an empty backup suffix is allowed");
case_("sed -i \"s/launch({ a })/x/\" notes.txt", false, "the reported issue 110 substitution is allowed");
case_("sed -e 's|../../../../x|y|g' file.txt", false, "a substitution expression with -e is allowed");
case_("sed -e's|../../../../x|y|g' file.txt", false, "an attached substitution expression is allowed");
case_("sed --expression='s|../../../../x|y|g' file.txt", false, "an attached long substitution expression is allowed");
case_("sed -ne 's|../../../../x|y|gp' file.txt", false, "a substitution after a short-option cluster is allowed");
case_("sed 'y|../../../../x|xyz|' file.txt", false, "a transliteration with the pipe delimiter is a script, not a path");
case_("sed '2s|../../../../x|y|g' file.txt", false, "an addressed substitution is a script, not a path");
case_("sed '/re/ s|../../../../x|y|g' file.txt", false, "a substitution after a regex address is a script, not a path");
case_("sed 's/a/b/gw inside.txt' file.txt", false, "a substitution writing inside the workdir is allowed");
case_("sed 's/a/[b]/g' file.txt", false, "a bracket expression in the regex is not a delimiter");
case_("sed 's/[a/b]/x/' file.txt", false, "the delimiter inside a bracket expression does not end the regex");
case_("sed -n '/[[:digit:]]/p' file.txt", false, "a character class in an address is parsed");
case_("sed -n '/^## /,$p' README.md", false, "an end-of-file address is parsed");
case_("sed 's/`cmd`/x/' file.txt", false, "a single-quoted backtick is literal text");
case_("sed \"s/$X/a/\" file.txt", true, "a double-quoted variable in a substitution keeps the conservative analysis");
case_("sed \"s/`cmd`/x/\" file.txt", true, "a double-quoted backtick keeps the conservative analysis");
case_("sed \"s/$(cmd)/x/\" file.txt", true, "a double-quoted substitution keeps the conservative analysis");
case_("sed -n '1p' ../../../../../../etc/hosts", true, "a read-only script with an outside input file is blocked");
case_("sed 's|a|b|w /etc/x' file.txt", true, "a substitution write flag naming an outside file is blocked");
case_("sed 's|a|b|W /etc/x' file.txt", true, "a write command naming an outside file is blocked");
case_("sed 'r /etc/passwd' file.txt", true, "a read command naming an outside file is blocked");
case_("sed 'R /etc/passwd' file.txt", true, "an extension read command naming an outside file is blocked");
case_("sed 's|a|b|w ../../outside/x' file.txt", true, "a relative write target escaping the workdir is blocked");
case_("sed 's|a|b|w /tmp/x' file.txt", false, "a substitution writing into temp is allowed");
case_("sed -e 's|a|b|' -e 'w /etc/x' file.txt", true, "a later expression writing outside is blocked");
case_("sed 's|a|cat /etc/passwd|e' file.txt", true, "an e-flag expression holding a command line is blocked");
case_("sed --file='/etc/x.sed' js/a.js", true, "an attached quoted script file path is blocked");

case_("sed 's/[^^]/b/w /etc/x\n#]/y/' f", true, "a ] after [^^ closes the bracket, so a write flag is not hidden");
case_("sed 's#[^^]#b#w /etc/x]#y#' f", true, "a one-line write flag after [^^] is not hidden");
case_("sed -n '/[^^]/r /etc/passwd\n#]/p' f", true, "a read command after [^^] is not hidden");
case_("sed '/[^^]/e rm -rf /etc/x\n#]/p' f", true, "an e command after [^^] is not hidden");
case_("sed 's/[^^]/cat \\/etc\\/passwd/e\n#]/y/' f", true, "an e flag after [^^] is not hidden");
case_("sed 's/[[:]/b/w /etc/x\n#:]]/y/' f", true, "an unterminated character class does not span lines");
case_("sed 's/[[.].]/b/w /etc/x]/y/' f", true, "a collating element is not parsed");
case_("sed 's[a[b[w /etc/x][][' f", true, "[ is not parsed as a delimiter");
case_("sed 's/\\c[/b/w /etc/x]/y/' f", true, "a control-character escape is not parsed");
case_("sed -e 's/a/\\' -e 's/w /etc/g' f", true, "-e chunks that sed joins are not exempted one by one");
case_("sed \"s/a/$1/\" f", true, "a positional parameter is an expansion");
case_("sed \"s/a/$*/\" f", true, "$* is an expansion");
case_("sed \"s/a/$@/\" f", true, "$@ is an expansion");
case_("sed \"s/a/$B/\" f", true, "a double-quoted variable in a substitution keeps the conservative analysis");
case_("sed \"s|a|b|w $X\" f", true, "a substitution write flag naming a variable target is blocked");
case_("sed \"w $1\" f", true, "a write command naming a positional parameter target is blocked");
case_("sed \"w $X\" f", true, "a write command naming a variable target is blocked");
case_("sed \"w \"$X f", true, "a partly quoted write target variable is blocked");
case_("sed \"W $X\" f", true, "a write command naming a variable target is blocked for W");
case_("sed \"r $X\" f", true, "a read command naming a variable target is blocked");
case_("sed \"R $X\" f", true, "an extension read command naming a variable target is blocked");
case_("sed \"w ${X}\" f", true, "a braced variable target is blocked");
case_("sed \"s/a/b/w $X\" f", true, "a substitution write flag naming a variable target is blocked");
case_("sed -e \"w $X\" f", true, "a sed expression write command naming a variable target is blocked");
case_("sed -e\"w $X\" f", true, "an attached sed expression naming a variable target is blocked");
case_("sed --expression=\"w $X\" f", true, "an attached long sed expression naming a variable target is blocked");
case_("sed -ne \"w $X\" f", true, "a sed short-option cluster expression naming a variable target is blocked");
case_("sed -i '' \"w $X\" f", true, "a variable target after an empty backup suffix is blocked");
case_("sed 2>/dev/null \"w $X\" f", true, "a redirect before the sed script does not hide a variable target");
case_("sed \"w $X\" f > /dev/null", true, "a redirect after the sed operands does not hide a variable target");
case_("sudo sed \"w $X\" f", true, "a variable sed target behind sudo is blocked");
case_("bash -c 'sed \"w $X\" f'", true, "a variable sed target in bash -c is blocked");
case_("sed \"w $X\" \"$(echo f)\"", true, "a variable sed target with a substitution operand is blocked");
case_("sed \"w \\$X\" f", false, "an escaped literal dollar in a write target stays allowed");
case_("sed 'w $X' f", false, "a single-quoted literal dollar write target stays allowed");
case_("sed \"s|$X|y|;w out\" f", false, "a variable elsewhere in a script keeps the present verdict");
for (const name of ["row", "r1", "w", "W", "READ_FROM", "A", "line", "n"]) {
	case_(`sed -n "\${${name}},\${end}p" f`, false, "a variable line range stays allowed");
	case_(`sed -n "$${name},\${end}p" f`, false, "an unbraced variable line range stays allowed");
	case_(`sed -n "\${${name}_start},\${${name}_end}p" src/a.ts`, false, "a variable line range on a source file stays allowed");
	case_(`git show HEAD:f | sed -n "\${${name}},\${end}p"`, false, "a variable line range after a pipe stays allowed");
	case_(`sed -i "\${${name}},\${last}d" f`, false, "deleting a variable line range stays allowed");
	case_(`sed "\${${name}}s|a|$B|" f`, false, "a substitution at a variable line keeps the present verdict");
	case_(`sed "$${name}_A;$${name}_B" f`, false, "whole-command variables keep the present verdict");
	case_(`sed "$${name}" f`, false, "a whole-script variable keeps the present verdict");
	case_(`sed -i "\${${name}}r $FILE" f`, true, "a read at a variable line with a variable target is blocked");
	case_(`sed "$${name} r $FILE" f`, true, "a spaced read at a variable line is blocked");
	case_(`sed "\${${name}}R $FILE" f`, true, "an extension read at a variable line is blocked");
	case_(`sed "\${${name}}w $X" f`, true, "a write at a variable line is blocked");
	case_(`sed "\${${name}}W $X" f`, true, "a W write at a variable line is blocked");
	case_(`sed "1,\${${name}}w $X" f`, true, "a write after a variable second address is blocked");
	case_(`sed "\${${name}},\${B}w $X" f`, true, "a write after a variable range is blocked");
	case_(`sed "$${name},\\$w $X" f`, true, "a write after a variable to last-line range is blocked");
	case_(`sed -e "\${${name}}w $X" f`, true, "an expression with a variable address is blocked");
}
for (const command of [
	`sed -i '1r header.txt'$'\\n'"s|@V@|$V|" f`,
	`sed '1w out'$'\\n'"s|a|$X|" f`,
	`sed "1r in.txt"$'\\n'"s|a|$X|" f`,
	`sed 'r in.txt'$'\\n'"\${N}d" f`,
	`sed 's|a|b|w out'$'\\n'"s|a|$X|" f`,
]) case_(command, false, "a literal target before an ANSI-C newline and a variable stays allowed");
case_(`sed '1r in.txt'$'\\n'"w $X" f`, true, "a variable target after an ANSI-C newline is blocked");
case_(`sed '1r in.txt'$'\\n'"s|a|$X|;w $Y" f`, true, "a later variable target after an ANSI-C newline is blocked");
case_("sed \"$1r $2\" f", true, "positional parameters as line and target are blocked");
case_("sed \"$(wc -l < f)r $X\" f", true, "a substitution line address does not hide a variable target");
case_("sed \"s/a/b/${g}w $X\" f", true, "a variable substitution flag does not hide a variable target");
case_("sed \"r $(cat name)\" f", false, "a command substitution target keeps the present verdict");
case_("sed -n \"1,\\$p\" f", false, "an escaped last-line address stays allowed");
case_("sed \"$!d\" f", false, "a double-quoted $!d keeps the present verdict");
case_("sed \"$X w out\" f", false, "a variable address with a literal target keeps the present verdict");
case_("sed \"$X w \\$out\" f", false, "a variable address with a literal dollar target keeps the present verdict");
case_("sed \"s|$X|y|;w \\$out\" f", false, "a literal dollar target beside a variable keeps the present verdict");
case_("sed '' /etc/p", true, "an empty script is the script, so the next operand is a file");
case_("sed -e '' /etc/p", true, "an empty -e script leaves the next operand a file");
case_("sed '' -e /etc/p", true, "an -e written after an operand is not exempted");
case_("sed -i '' /etc/p", true, "an ambiguous operand after -i '' stays checked");
case_("sed -f s.sed -e 's|../../../../x|y|' f", true, "an -f script keeps other chunks unexempted");
case_("grep \"/api/$NAME\" f", false, "allowed as on main or as a fully parsed script: grep \"/api/$NAME\" f");
case_("grep -r \"/users/$ID\" src", false, "allowed as on main or as a fully parsed script: grep -r \"/users/$ID\" src");
case_("grep -rn \"import .*$NAME/\" src", false, "allowed as on main or as a fully parsed script: grep -rn \"import .*$NAME/\" src");
case_("grep -v \"^$DIR/\" src/a", false, "allowed as on main or as a fully parsed script: grep -v \"^$DIR/\" src/a");
case_("grep \\$HOME/x src/a", false, "allowed as on main or as a fully parsed script: grep \\$HOME/x src/a");
case_("rg \"$NAME/x\" src", false, "allowed as on main or as a fully parsed script: rg \"$NAME/x\" src");
case_("rg -g \"*.ts\" \"/api/$NAME\" src", false, "allowed as on main or as a fully parsed script: rg -g \"*.ts\" \"/api/$NAME\" src");
case_("ag \"/$NAME\" src", false, "allowed as on main or as a fully parsed script: ag \"/$NAME\" src");
case_("awk \"/$NAME/ {print}\" f", false, "allowed as on main or as a fully parsed script: awk \"/$NAME/ {print}\" f");
case_("perl -pe \"s/$NAME/x/\" f", false, "allowed as on main or as a fully parsed script: perl -pe \"s/$NAME/x/\" f");
case_("perl -ne \"print if /$NAME/\" f", false, "allowed as on main or as a fully parsed script: perl -ne \"print if /$NAME/\" f");
case_("X=foo; grep \"/api/$X\" f", false, "allowed as on main or as a fully parsed script: X=foo; grep \"/api/$X\" f");
case_("sed -n \"/$X/p\" f", false, "allowed as on main or as a fully parsed script: sed -n \"/$X/p\" f");
case_("sed \"/$X/d\" f", false, "allowed as on main or as a fully parsed script: sed \"/$X/d\" f");
case_("sed \"/${X}/d\" f", false, "allowed as on main or as a fully parsed script: sed \"/${X}/d\" f");
case_("sed -n \"/$START/,/$END/p\" f", false, "allowed as on main or as a fully parsed script: sed -n \"/$START/,/$END/p\" f");
case_("sed \"/$X/,/^}/d\" f", false, "allowed as on main or as a fully parsed script: sed \"/$X/,/^}/d\" f");
case_("X=foo; sed -n \"/$X/p\" f", false, "allowed as on main or as a fully parsed script: X=foo; sed -n \"/$X/p\" f");
case_("sed -i '' -e '/a/d' f", false, "allowed as on main or as a fully parsed script: sed -i '' -e '/a/d' f");
case_("sed -e 'p' -e 's|../../../../x|y|' f", false, "allowed as on main or as a fully parsed script: sed -e 'p' -e 's|../../../../x|y|' f");
case_("sed 's|[^]/]|x|' f", false, "allowed as on main or as a fully parsed script: sed 's|[^]/]|x|' f");
case_("sed \"s/a..\\/..\\/..\\/..\\/..\\/..\\/..\\/x/y/\" file.txt", false, "double-quoted sed program keeps escaped delimiters");
case_("sed 's/a..\\/..\\/..\\/..\\/..\\/..\\/..\\/x/y/' file.txt", false, "single-quoted sed program keeps escaped delimiters");
case_("echo \"a..\\/..\\/..\\/..\\/..\\/..\\/..\\/x\"", false, "double-quoted echo text keeps escaped slashes");
case_("echo 'a..\\/..\\/..\\/..\\/..\\/..\\/..\\/x'", false, "single-quoted echo text keeps escaped slashes");
case_("echo \"a..\\/..\\/..\\/..\\/x\"", false, "double-quoted echo text with four parent segments keeps escaped slashes (#115)");
case_("echo 'a..\\/..\\/..\\/..\\/x'", false, "single-quoted echo text with four parent segments keeps escaped slashes (#115)");
case_("echo \"\\/etc\\/hosts\" | xargs cat", true, "double-quoted text piped to xargs is checked unescaped");
case_("echo '\\/etc\\/hosts' | xargs cat", true, "single-quoted text piped to xargs is checked unescaped");
case_("echo \"\\/etc\\/hosts\" | read x", true, "double-quoted text piped to read is checked unescaped");
case_("echo '\\/etc\\/hosts' | read x", true, "single-quoted text piped to read is checked unescaped");
case_("sh <<< \"\\/etc\\/x.sh\"", true, "double-quoted here-string of a shell is checked unescaped");
case_("sh <<< '\\/etc\\/x.sh'", true, "single-quoted here-string of a shell is checked unescaped");
case_("CMD=\"\\/etc\\/x.sh\"; bash -c \"$CMD\"", true, "double-quoted variable run by a shell is checked unescaped");
case_("CMD='\\/etc\\/x.sh'; bash -c \"$CMD\"", true, "single-quoted variable run by a shell is checked unescaped");
case_("row=\"\\/etc\\/hosts\"; echo \"$row\" | xargs cat", true, "a variable with another name piped to xargs is checked unescaped");
case_("row='\\/etc\\/x.sh'; bash -c \"$row\"", true, "a variable with another name run by a shell is checked unescaped");
case_("echo \"\\/etc\\/hosts\" | xargs -n 1 cat", true, "xargs options keep the unescaped check");
case_("echo \"\\/etc\\/hosts\" | xargs -I '{}' cat", true, "attached and separately quoted xargs option value keeps the unescaped check");
case_("echo \"\\/etc\\/hosts\" | sudo -u root xargs cat", true, "wrapped xargs keeps the unescaped check");
case_("for f in a; do read x; done <<< \"\\/etc\\/x.sh\"", true, "a consumer in a loop body is found");
case_("f() { echo \"\\/etc\\/hosts\" | xargs cat; }", true, "a consumer in a function body is found");
case_("find . -name '*.ts' -exec sh -c 'sed \"s/\\/a/\\/b/\" \"$1\"' _ {} \\;", false, "a sed pattern in find -exec shell keeps its verdict");
case_("find . -exec sh -c 'echo \"\\/etc\\/x.sh\" | xargs cat' \\;", true, "a shell consumer after find -exec analyses its text");
case_("echo \"\\/etc\\/hosts\" # don't use xargs\ncat", false, "a comment does not count as a consumer");
case_("grep xargs file; echo \"\\/etc\\/hosts\"", false, "a consumer name as an argument does not count");
case_("echo \"\\/etc\\/hosts\" | grep bash", false, "a consumer name after a pipe as an argument does not count");
case_("find src -name '*.ts' | xargs grep -l \"\\/api\\/v1\"", false, "a grep pattern with escaped slashes keeps its verdict with xargs");
case_("git diff --name-only | xargs grep -n \"from '\\.\\.\\/\"", false, "a grep pattern with an escaped parent path keeps its verdict with xargs");
case_("cat list.txt | while read -r l; do echo \"$l\" | sed 's/\\/$//'; done", false, "a sed pattern with escaped slashes keeps its verdict in a read loop");
case_("jq -r '.a | gsub(\"\\/\"; \"-\")' a.json | xargs echo", false, "a jq expression with escaped slashes keeps its verdict with xargs");
case_("X=\"cat \\/etc\\/hosts\"; eval \"$X\"", true, "a variable run through eval stays blocked");
case_("F=\"\\/etc\\/hosts\"; sh -c \"cat $F\"", true, "a variable used in a shell command string is checked unescaped");
case_("X=\"\\/etc\\/hosts\"; read x <<< \"$X\"", true, "a variable used in a here-string is checked unescaped");
case_("X=\"\\/etc\\/hosts\"; printf '%s' \"$X\" | xargs cat", true, "a variable used in a printf argument is checked unescaped");
case_("PATTERN=\"\\/users\\/\"; rg -l \"$PATTERN\" src | xargs head -3", false, "a pattern variable used by rg keeps its backslashes");
case_("sep='\\/'; while read -r l; do echo \"$l\" | cut -d/ -f1; done < a.txt", false, "a variable holding a separator used by cut keeps its backslashes");
case_("re='\\/api'; bash scripts/run.sh \"$re\"", false, "a pattern variable passed to a script keeps its backslashes");
case_("RE='\\/v1\\/'; bash build.sh; grep \"$RE\" a.txt", false, "a pattern variable used by grep keeps its backslashes");
case_("export RE='\\/v1'; sh a.sh", false, "an exported pattern variable keeps its backslashes");
case_("x=\"\\/etc\\/hosts\"; y=\"$x\"; sh -c \"$y\"", true, "a copy of a variable into another one keeps the value");
case_("LINK=\"\\/api\\/v2\"; echo \"looking for $LINK\"; rg -l \"$LINK\" src | xargs head -3", false, "escaped text that no consumer unescapes keeps its verdict");
case_("ROUTE='\\/api\\/v2'; echo \"$ROUTE\"; grep -rl \"$ROUTE\" src | xargs wc -l", false, "escaped text that no consumer unescapes keeps its verdict");
case_("echo \"done \\\"x / y\\\"\"; ls lib | xargs wc -l", false, "escaped text that no consumer unescapes keeps its verdict");
case_("echo \"the \\\"/v2\\\" route\"; ls lib | xargs wc -l", false, "escaped text that no consumer unescapes keeps its verdict");
case_("echo \"$(ls lib | sed 's/\\/$//')\" | xargs wc -l", false, "escaped text that no consumer unescapes keeps its verdict");
case_("while read -r dir; do echo \"${dir}: $(ls \"$dir\" | sed 's/\\/$//')\"; done < dirs.txt", false, "escaped text that no consumer unescapes keeps its verdict");
case_("NEEDLE='\\/api\\/v2'; bash -c \"rg -l '$NEEDLE' lib\"", false, "escaped text that no consumer unescapes keeps its verdict");
case_("NEEDLE='\\/api\\/v2'; bash -c \"grep -rn \\\"$NEEDLE\\\" lib | head\"", false, "escaped text that no consumer unescapes keeps its verdict");
case_("printf '%s\\n' '\\/v2' '\\/items' | while read -r item; do grep -rn \"$item\" lib; done", false, "escaped text that no consumer unescapes keeps its verdict");
case_("while read -r item; do rg \"$item\" lib; done <<< '\\/v2'", false, "escaped text that no consumer unescapes keeps its verdict");
case_("echo \"\\/etc\\/hosts\" | while IFS= read -r x; do echo \"$x\"; done", false, "escaped text that no consumer unescapes keeps its verdict");
case_("echo \"\\/etc\\/hosts\" | xargs -0 cat", false, "escaped text that no consumer unescapes keeps its verdict");
case_("echo \"\\/etc\\/hosts\" | bash scripts/run.sh", false, "escaped text that no consumer unescapes keeps its verdict");
case_("echo \"\\/dist\\/\" >> .gitignore; bash run.sh", false, "escaped text that no consumer unescapes keeps its verdict");
case_("W=\"cat \\/etc\\/hosts\"; bash -lc \"$W\"", true, "an escaped outside path that reaches a consumer is blocked");
case_("X=\"cat \\/etc\\/hosts\"; eval \"$X\"", true, "an escaped outside path that reaches a consumer is blocked");
case_("echo \"cat \\/etc\\/hosts\" | sh", true, "an escaped outside path that reaches a consumer is blocked");
case_("echo \"\\/etc\\/hosts\" | while read f; do cat \"$f\"; done", true, "an escaped outside path that reaches a consumer is blocked");
case_("read f <<< \"\\/etc\\/hosts\"; cat \"$f\"", true, "an escaped outside path that reaches a consumer is blocked");
case_("xargs cat <<< \"\\/etc\\/hosts\"", true, "an escaped outside path that reaches a consumer is blocked");
case_("printf '%s\\n' \"\\/etc\\/hosts\" | sort | xargs cat", true, "an escaped outside path that reaches a consumer is blocked");
case_("(echo \"\\/etc\\/hosts\") | xargs cat", true, "an escaped outside path that reaches a consumer is blocked");
case_("{ echo a; echo \"\\/etc\\/hosts\"; } | xargs cat", true, "an escaped outside path that reaches a consumer is blocked");
case_("for f in a b; do echo \"\\/etc\\/hosts\"; done | xargs cat", true, "an escaped outside path that reaches a consumer is blocked");
case_("echo \"\\.\\.\\/\\.\\.\\/x\" | xargs cat", true, "an escaped outside path that reaches a consumer is blocked");
case_("echo \\\\/etc\\\\/hosts | xargs cat", true, "an escaped outside path that reaches a consumer is blocked");
case_("cd src && echo \"\\/etc\\/hosts\" | xargs cat", true, "an escaped outside path that reaches a consumer is blocked");
case_("printf '%s\\n' '\\/v2' '\\/items' | while read -r item; do rg -l \"$item\" lib | xargs wc -l; done", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("while read -r item; do rg -l \"$item\" lib | xargs wc -l; done <<< '\\/v2'", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("ROUTE='\\/v2'; while read -r dir; do rg -l \"$ROUTE\" \"$dir\" | xargs head -1; done <<< \"$ROUTE\"", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("printf '%s\\n' '\\/v2' | while read -r item; do n=$(rg -l \"$item\" lib | xargs wc -l); done", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("printf '%s\\n' '\\/v2' | { read -r item; rg -l \"$item\" lib | xargs wc -l; }", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("printf '%s\\n' '\\/v2' | ( read -r item; rg -l \"$item\" lib | xargs wc -l )", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("printf '%s\\n' '\\/v2' | while read -r item; do read ans < answers.txt; done", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("printf '%s\\n' '\\/v2' | while read -r item; do read x <<< \"a b\"; done", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("printf '%s\\n' '\\/v2' | while read -r item; do echo \"rg x lib\" | bash; done", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("NEEDLE='\\/v2'; rg \"$NEEDLE\" lib; read -r NEEDLE < a.txt; echo \"$NEEDLE\" | xargs wc -l", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("NEEDLE='\\/v2'; rg \"$NEEDLE\" lib; unset NEEDLE; echo \"$NEEDLE\" | xargs wc -l", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("NEEDLE='\\/v2' rg x lib; echo \"$NEEDLE\" | xargs wc -l", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("NEEDLE='\\/v2'; rg \"$NEEDLE\" lib; for NEEDLE in a b; do echo \"$NEEDLE\" | xargs wc -l; done", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("(NEEDLE='\\/v2'; rg \"$NEEDLE\" lib); echo \"$NEEDLE\" | xargs wc -l", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("NEEDLE='\\/v2'; rg \"$NEEDLE\" lib; ls lib | while read -r item; do echo \"$item\" | xargs wc -l; done; read NEEDLE <<< a", false, "escaped text that no consumer of it unescapes keeps its verdict");
case_("echo \"\\/etc\\/hosts\" | while read f; do ls | xargs echo; cat \"$f\"; done", true, "a consumer that reads the escaped outside path is blocked");
case_("echo \"\\/etc\\/hosts\" | { cat | xargs cat; }", true, "a consumer that reads the escaped outside path is blocked");
case_("echo \"\\/etc\\/hosts\" | ( sort | xargs cat )", true, "a consumer that reads the escaped outside path is blocked");
case_("echo \"\\/etc\\/hosts\" | { head -n 1 | xargs cat; }", true, "a consumer that reads the escaped outside path is blocked");
case_("{ xargs cat; } <<< \"\\/etc\\/hosts\"", true, "a consumer that reads the escaped outside path is blocked");
case_("echo \"\\/etc\\/hosts\" |& xargs cat", true, "a consumer that reads the escaped outside path is blocked");
case_("xargs cat > out.txt <<< \"\\/etc\\/hosts\"", true, "a consumer that reads the escaped outside path is blocked");
case_("sh > out.txt <<< \"\\/etc\\/x.sh\"", true, "a consumer that reads the escaped outside path is blocked");
case_("while read item; do cat \"$item\"; done > out.txt <<< \"\\/etc\\/hosts\"", true, "a consumer that reads the escaped outside path is blocked");
case_("echo \"\\/etc\\/hosts\" | xargs -P0 cat", true, "a consumer that reads the escaped outside path is blocked");
case_("echo \"\\/etc\\/hosts\" | xargs -Id cat d", true, "a consumer that reads the escaped outside path is blocked");
case_("TARGET=\"\\/etc\\/hosts\"; [ -f a ] && TARGET=src/a; echo \"$TARGET\" | xargs cat", true, "a consumer that reads the escaped outside path is blocked");
case_("TARGET=\"\\/etc\\/hosts\"; [ -f a ] || TARGET=src/a; xargs cat <<< \"$TARGET\"", true, "a consumer that reads the escaped outside path is blocked");
case_('a="x\\/y "; ' + 'a="$a$a"; '.repeat(40) + 'echo "$a" | xargs echo', false, "a value beyond the length limit is not read");
case_("sed \"s/x/y/\" ../../../../../../etc/hosts", true, "double-quoted sed input outside stays blocked");
case_("cat \"../../../../../../etc/hosts\"", true, "double-quoted path outside stays blocked");
case_("sed \"s/x/y/w ../../../../../../etc/x\" file.txt", true, "double-quoted sed write file outside stays blocked");
case_("bash -c \"cat ..\\/..\\/..\\/..\\/etc\\/hosts\"", true, "nested shell removes the backslashes again");
case_("sed \"s/x\\/y/z/\" file.txt", false, "double-quoted escaped slash inside");
case_("sed \"s/a..\\/src/z/\" file.txt", false, "double-quoted parent followed by escaped slash inside");
case_("sed \"s/a\\/b/g;s/w /etc/g\" f", true, "a double-quoted escaped slash does not hide a w flag");
case_("sed \"s/a\\/b/g;s/e /etc/g\" f", true, "a double-quoted escaped slash does not hide an e flag");
case_("sed \"s/a\\/b/g;s/w ../../outside/g\" f", true, "a double-quoted escaped slash does not hide a relative w target");
case_("sed \"s/a/$\\\nX/\" f", true, "a variable split by a line continuation is still an expansion");

case_("sed -e 's/a/b/' --in-place src/../../lib/parser", true, "an option that contains e does not make the next operand a script");
case_("sed -e 's/a/b/' --in-place=.bak src/../../lib/parser", true, "an option that contains e does not make the next operand a script");
case_("sed -e 's/a/b/' -i.save src/../../lib/parser", true, "an option that contains e does not make the next operand a script");
case_("sed -e 's/a/b/' --quiet src/../../lib/parser", true, "an option that contains e does not make the next operand a script");
case_("sed -nes/a/b/p src/../../lib/parser", true, "an option that contains e does not make the next operand a script");
case_("sed --expr=p src/../../lib/parser", true, "an option that contains e does not make the next operand a script");
case_("sed --in-place=.bak src/../../lib/parser --expr=p", true, "an option that contains e does not make the next operand a script");
case_("sed -i '' src/../../lib/parser", true, "an option that contains e does not make the next operand a script");
case_("sed --in-place -e 's|../../../../x|y|' f", false, "allowed sed option or stream form");
case_("sed --regexp-extended -e 's|../../../../x|y|' f", false, "allowed sed option or stream form");
case_("sed -e 's|../../../../x|y|' --in-place f", false, "allowed sed option or stream form");
case_("sed -n 's/a/b/w/dev/stdout' f", false, "allowed sed option or stream form");
case_("sed 'r/dev/stdin' f", false, "allowed sed option or stream form");
case_("sed 's|a|b|w /dev/sda' f", true, "an option that contains e does not make the next operand a script");
case_("find src \\( -name a -o -name b \\) -exec sed -i 's|a|b|' {} +", false, "an escaped find group does not end the exec command");
case_("find src '(' -name a -o -name b ')' -exec sed -i 's|a|b|' {} +", false, "quoted find group parentheses are expression words");
case_("find src \\( -name a -o -name b \\) -exec sed -i 's|../../../../x|y|' {} +", false, "sed classification crosses an escaped find group");
case_("find src \\( -name a -o -name b \\) -exec grep -n x {} +", false, "grep placeholder behind an escaped find group");
case_("find src \\( -name a -o -name b \\) -exec cat {} +", false, "cat placeholder behind an escaped find group");
case_("find src \\( -name a -o -name b \\) -exec cat {} \\;", false, "an escaped semicolon still terminates find exec");
case_("find src '(' -name a -o -name b ')' -exec cat {} +", false, "cat placeholder behind a quoted find group");
case_("find src \"(\" -name a -o -name b \")\" -exec cat {} +", false, "double-quoted find group parentheses");
case_("find . \\( -name a \\) -print", false, "escaped find group without an action");
case_("find . \\( -path ./node_modules -prune \\) -o -name '*.ts' -print", false, "escaped find group with a following expression");
case_("find src \\( -name a \\) \\( -name b \\) -print", false, "two escaped find groups");
case_("find src \\( \\( -name a -o -name b \\) -a -type f \\) -print", false, "nested escaped find groups");
case_("find src \\( -name a \\) -print0 | xargs -0 grep x", false, "escaped find group before an xargs pipeline");
case_("find /etc \\( -name a -o -name b \\) -exec sed -i 's|a|b|' {} +", true, "an escaped group does not hide an outside root");
case_("find /etc \\( -name a \\) -print", true, "outside root with an escaped group");
case_("find src \\( -name a \\) -exec cat /etc/passwd \\;", true, "outside read behind an escaped group");
case_("find src \\( -name a \\) -exec rm -rf /etc {} +", true, "outside deletion behind an escaped group");
case_("find .. \\( -name a \\) -delete", true, "outside delete root with an escaped group");
case_("cd /etc && find . \\( -name a \\) -print", true, "outside cd before a grouped find");
case_("(cd /etc; find . -name a -delete)", true, "unescaped subshell keeps its meaning");
case_("find src \\( -name a \\) ; rm -rf /etc", true, "a real shell separator still starts another command");
case_("echo '('\ncd \"$HOME\"\nrm -rf build", true, "a newline after a quoted parenthesis ends the command");
case_("echo '('\ncd\nrm -rf build", true, "a cd without a target on the line after a quoted parenthesis");
case_("echo \\(\n'rm -rf /etc'", true, "a newline after an escaped parenthesis ends the command");
case_("echo '('\nawk '/foo/ {print}' a.ts", false, "a command after a quoted parenthesis line is classified on its own");
case_("echo '('\ngrep '/etc/x' a.ts", false, "a pattern after a quoted parenthesis line");
case_("$(printf '%.0s%s' ')' 'rm -rf /etc')", true, "a quoted parenthesis does not close a substitution");
case_("find src -name '*.ts' -exec sed -i 's|../../../../x|y|' {} +", false, "sed behind find -exec with a plus terminator");
case_("find src -name '*.ts' -exec sed -i 's|../../../../x|y|' {} \\;", false, "sed behind find -exec with a semicolon terminator");
case_("find src -name '*.ts' -execdir sed -i 's|../../../../x|y|' {} +", false, "sed behind find -execdir");
case_("find src -name '*.ts' -ok sed -i 's|../../../../x|y|' {} +", false, "sed behind find -ok");
case_("ls | xargs sed -i 's|../../../../x|y|g'", false, "sed behind xargs");
case_("ls | xargs -0 sed -i 's|../../../../x|y|g'", false, "sed behind xargs options");
case_("ls | xargs -n 1 sed -i 's|../../../../x|y|g'", false, "sed behind separated xargs options");
case_("for f in a b; do sed -i 's|../../../../x|y|' a.ts; done", false, "sed after do in a loop");
case_("if true; then sed 's|../../../../x|y|' f; fi", false, "sed after then");
case_("if false; then true; else sed 's|../../../../x|y|' f; fi", false, "sed after else");
case_("{ sed 's|../../../../x|y|' f; }", false, "sed after a group brace");
case_("(sed 's|../../../../x|y|' f)", false, "sed after a subshell parenthesis");
case_("sudo sed 's|../../../../x|y|' f", false, "sed behind sudo");
case_("sudo -u bob sed 's|../../../../x|y|' f", false, "sed behind sudo options and value");
case_("env X=1 sed 's|../../../../x|y|' f", false, "sed behind env assignment");
case_("timeout 5 sed 's|../../../../x|y|' f", false, "sed behind timeout duration");
case_("gsed 's|../../../../x|y|' f", false, "gsed is recognised as sed");
case_("sed -i .bak 's|../../../../x|y|' f", false, "a dot backup suffix is accepted with a script and a file");
case_("sed ':a;s|../../../../x|y|;ta' f", false, "labels and branch targets are parsed");
case_("sed -i '' '/^import/d' f", false, "a slash-leading script follows an empty backup suffix");
case_("sed 's|a|b| # w' f", false, "a trailing comment does not change the verdict");
case_("sed ':a w /etc/x' f", true, "a blank after a label makes the script unparseable");
case_("sed 'b a w /etc/x' f", true, "a blank after a branch label makes the script unparseable");
case_("sed 't a w /etc/x' f", true, "a blank after a t label makes the script unparseable");
case_("sed 'T a w /etc/x' f", true, "a blank after a T label makes the script unparseable");
case_("sed 'b a;w /etc/x' f", true, "a branch label followed by a write stays blocked");
case_("sed 't a;r /etc/passwd' f", true, "a t label followed by an outside read stays blocked");
case_("grep -rl x src | xargs sed -i '' 's#../../../../lib#@/lib#g'", false, "xargs supplies the input file for an empty backup suffix");
case_("grep -rl x src | xargs sed -i .bak 's#../../../../lib#@/lib#g'", false, "xargs supplies the input file for a dot backup suffix");
case_("grep -rl x src | xargs sed -i '' 's#../../../../lib#@/lib#w /etc/x'", true, "xargs does not hide an outside write after an empty backup suffix");
case_("grep -rl x src | xargs sed -i .bak 's#../../../../lib#@/lib#w /etc/x'", true, "xargs does not hide an outside write after a dot backup suffix");
case_("grep -rl x src | xargs sed -i '' 's#../../../../lib#@/lib#g' /etc/passwd", true, "xargs with an explicit outside input file stays blocked");
case_("grep -rl x src | xargs sed -i .bak 's#../../../../lib#@/lib#g' /etc/passwd", true, "xargs dot suffix with an explicit outside input file stays blocked");
case_("find src -name '*.ts' -exec sed -i '' 's#../../../../lib#@/lib#g' {} +", false, "find -exec placeholder supplies the input file for an empty backup suffix");
case_("find src -name '*.ts' -exec sed -i .bak 's#../../../../lib#@/lib#g' {} +", false, "find -exec placeholder supplies the input file for a dot backup suffix");
case_("ls | xargs -l cp -t/etc", true, "xargs -l does not hide the attached option of the delegate");
case_("ls | xargs -l tar -xf../../../../x.tgz", true, "xargs -l does not hide the attached tar option");
case_("ls | xargs --replace curl -o/etc/x", true, "xargs --replace does not hide the attached option");
case_("ls | xargs --max-lines curl -o/etc/x", true, "xargs --max-lines does not hide the attached option");
case_("env - curl -o/etc/x u", true, "env - does not hide the attached option");
case_("env -S curl -o/etc/x u", true, "env -S does not hide the attached option");
case_("ls | xargs -l cp sed /etc/p", true, "xargs -l does not hide a sed path argument");
case_("find src -exec grep -q x {} \\; -exec sed -i 'w /etc/x' {} +", true, "sed in a later find -exec writing outside stays blocked");
case_("sed -i '' /home/bob/x f", true, "a path that also reads as a script after an empty suffix stays blocked");
case_("ls | xargs -l sed -i 's|../../../../x|y|'", false, "sed behind xargs -l is classified");
case_("find src -exec grep -q x {} \\; -exec sed -i 's|../../../../x|y|' {} +", false, "sed in a later find -exec is classified");
case_("sed '/x/{s|../../../../x|y|;b} ; s|c|d|' f", false, "a branch label ends at a closing brace");
case_("find src -name '*.ts' -exec sed -i 's|../../../../x|y|w /etc/x' {} +", true, "find -exec sed script writing outside stays blocked");
case_("find src -name '*.ts' -exec sed 'r /etc/passwd' {} +", true, "find -exec sed script reading outside stays blocked");
case_("find src -name '*.ts' -exec sed -i 's|../../../../x|y|e' {} +", true, "find -exec sed script with the e flag stays blocked");
case_("find src -name '*.ts' -exec sed 's|a|b|' /etc/passwd {} +", true, "find -exec sed with an outside input file stays blocked");
case_("ls | xargs sed -i 's|../../../../x|y|w /etc/x'", true, "xargs sed script writing outside stays blocked");
case_("ls | xargs sed 'r /etc/passwd'", true, "xargs sed script reading outside stays blocked");
case_("ls | xargs sed -i 's|../../../../x|y|e'", true, "xargs sed script with the e flag stays blocked");
case_("ls | xargs sed 's|a|b|' /etc/passwd", true, "xargs sed with an outside input file stays blocked");
case_("ls | xargs -0 sed -i 's|../../../../x|y|w /etc/x'", true, "xargs options do not hide an outside write");
case_("for f in a b; do sed -i 's|../../../../x|y|w /etc/x' a.ts; done", true, "loop sed script writing outside stays blocked");
case_("for f in a b; do sed 's|a|b|' /etc/passwd; done", true, "loop sed with an outside input file stays blocked");
case_("sudo sed 'r /etc/passwd' f", true, "sudo sed script reading outside stays blocked");
case_("sudo sed 's|../../../../x|y|e' f", true, "sudo sed script with the e flag stays blocked");
case_("sudo -u bob sed -i 's|../../../../x|y|w /etc/x' f", true, "sudo options do not hide an outside write");
case_("env X=1 sed -i 's|a|b|' /etc/passwd", true, "env sed with an outside input file stays blocked");
case_("timeout 5 sed -i 's|../../../../x|y|w /etc/x' f", true, "timeout sed writing outside stays blocked");
case_("gsed 'r /etc/passwd' f", true, "gsed script reading outside stays blocked");
case_("gsed 's|../../../../x|y|e' f", true, "gsed script with the e flag stays blocked");
case_("sed -i .bak 's|../../../../x|y|w /etc/x' f", true, "dot backup suffix does not hide an outside write");
case_("sed -i .bak 'r /etc/passwd' f", true, "dot backup suffix does not hide an outside read");
case_("sed -i .bak 's|../../../../x|y|e' f", true, "dot backup suffix does not hide the e flag");
case_("sed -i .bak 's|a|b|' /etc/passwd f", true, "dot backup suffix does not hide an outside input file");
case_("sed -i .bak /etc/passwd", true, "a single outside operand is not a script plus a file after -i .bak");
case_("sed ':a;w /etc/x' f", true, "a label followed by a write command stays blocked");
case_("sed ':a;s|../../../../x|y|w /etc/x;ta' f", true, "a labeled script writing outside stays blocked");
case_("sed ':a;r /etc/passwd' f", true, "a label followed by an outside read stays blocked");
case_("sed ':a;s|../../../../x|y|e;ta' f", true, "a labeled script with the e flag stays blocked");
case_("sed ':a;s|../../../../x|y|;ta' /etc/passwd", true, "a labeled script with an outside input file stays blocked");
case_("sed -i '' '/^import/w /etc/x' f", true, "a slash-leading script writing outside stays blocked");
case_("sed -i '' '/^import/r /etc/passwd' f", true, "a slash-leading script reading outside stays blocked");
case_("sed -i '' '/^import/s|a|b|e' f", true, "a slash-leading script with the e flag stays blocked");
case_("sed -i '' '/^import/d' /etc/passwd", true, "a slash-leading script with an outside input file stays blocked");
case_("sed -i '' /etc/p", true, "a single operand after an empty backup suffix is not exempted");
case_("awk '/^<<<<<<</,/^>>>>>>>/' js/a.js", false, "awk range program is not a path");
case_("awk '/foo/' js/a.js", false, "awk regex program is not a path");
case_("awk -F / '{print $1}' js/a.js", false, "awk -F separator is a pattern");
case_("awk -F/ '{print $1}' js/a.js", false, "awk attached -F separator");
case_("sed -n '/start/,/end/p' js/a.js", false, "sed range address followed by a command");
case_("sed -n '/re/,+3p' js/a.js", false, "sed range with +N");
case_("sed -n '10,/end/p' js/a.js", false, "sed range from a line number");
case_("sed -n '\\%/usr%p' js/a.js", false, "sed custom-delimiter address");
case_("sed -n -e '/a/,/b/p' -e '/c/d' js/a.js", false, "multiple sed -e scripts");
case_("grep '/api/' js/a.js", false, "grep pattern is not a path");
case_("grep -e '/x/' js/a.js", false, "grep -e pattern is not a path");
case_("grep --regexp=/x/ js/a.js", false, "grep attached --regexp pattern");
case_("grep -rn '/api/' src", false, "grep pattern after a short-option cluster");
case_("rg '/api/' js", false, "rg pattern is not a path");
case_("rg -e '/a/' -e '/b/' src", false, "multiple rg -e patterns");
case_("perl -ne 'print if /foo/' js/a.js", false, "perl -ne program is not a path");
case_("node -e \"const s=x.replace(/d.order === 3/,'y'); console.log(s)\"", false, "node -e regex literal is not a path");
case_("node -e \"console.log('a/b'.replace(/a\\\\/b/, 'c'))\"", false, "node -e relative string literal");
case_("python3 -c \"import re; print(re.sub(r'/x/', '', 'a'))\"", false, "python re.sub pattern is not a path");
case_("awk '/x/' /etc/passwd", true, "awk input file outside remains blocked");
case_("grep x /etc/hosts", true, "grep input file outside remains blocked");
case_("rg x /etc", true, "rg search path outside remains blocked");
case_("awk -f /etc/p.awk js/a.js", true, "awk program file outside remains blocked");
case_("grep -f /etc/patterns js/a.js", true, "grep pattern file outside remains blocked");
case_("rg --file /etc/patterns js", true, "rg pattern file outside remains blocked");
case_("sed -n '/start/,/end/p' /etc/passwd", true, "sed input outside remains blocked");
case_("sed -n '/a/,/b/w /etc/x' js/a.js", true, "sed range that writes outside remains blocked");
case_("awk '{print > \"/etc/x\"}' js/a.js", true, "awk string literal path outside is checked");
case_("awk 'BEGIN{system(\"cat /etc/passwd\")}'", true, "awk system() command line is checked");
case_("node -e \"require('fs').readFileSync('/etc/passwd')\"", true, "node string literal path outside is checked");
case_("python3 -c \"open('/etc/passwd').read()\"", true, "python string literal path outside is checked");
case_("ruby -e 'File.read(\"/etc/passwd\")'", true, "ruby string literal path outside is checked");
case_("perl -ne 'print' /etc/passwd", true, "perl input file outside remains blocked");
case_("python3 /etc/x.py", true, "interpreter script file outside remains blocked");
case_("node -e \"s.replace(/'/g, 'x'); fs.readFileSync('/etc/passwd')\"", true, "unparseable program falls back to token analysis");
case_("rg --files /etc", true, "rg --files takes no pattern: the path outside is checked");
case_("rg --files ../other", true, "rg --files parent path outside is checked");
case_("rg --type-list /etc", true, "rg --type-list takes no pattern");
case_("rg --files src", false, "rg --files path inside is allowed");
case_("ag -g foo /etc", true, "ag -g supplies the pattern: the path outside is checked");
case_("ag -g foo src", false, "ag -g path inside is allowed");
case_("perl -e 'unlink q(/etc/x)'", true, "perl q() literal path outside is checked");
case_("perl -e 'unlink qq{/etc/x}'", true, "perl qq{} literal path outside is checked");
case_("perl -e 'print q(hello)'", false, "perl q() literal without a path");
case_("ruby -e 'IO.read(%q(/etc/passwd))'", true, "ruby %q() literal path outside is checked");
case_("ruby -e 'IO.read(%(/etc/passwd))'", true, "ruby %() literal path outside is checked");
case_("ruby -e 'puts %w[a b]'", false, "ruby %w[] literal without a path");
case_("node -pe \"require('fs').readFileSync('/etc/passwd')\"", true, "node -pe program literal is checked");
case_("node -ep \"require('fs').readFileSync('/etc/passwd')\"", true, "node -ep program literal is checked");
case_("node -p \"require('fs').readFileSync('/etc/passwd')\"", true, "node -p program literal is checked");
case_("node -pe \"'a'.replace(/x/,'y')\"", false, "node -pe regex literal is not a path");
case_("deno eval --ext ts \"Deno.readTextFileSync('/etc/passwd')\"", true, "deno eval --ext value is skipped, code is checked");
case_("deno eval --ext ts \"'a'.replace(/x/,'y')\"", false, "deno eval --ext code regex is not a path");
case_("deno eval -c /etc/deno.json \"1\"", true, "deno eval -c config path outside is checked");
case_("awk '{n=split($0,a,\"/\")}' js/a.js", false, "awk split separator literal is not a path");
case_("awk 'BEGIN{FS=\"/\"}'", false, "awk FS separator literal is not a path");
case_("python3 -c \"print('a/b'.split('/'))\"", false, "python separator literal is not a path");
case_("ruby -e 'puts \"/\"'", false, "ruby slash literal is not a path");
case_("perl -e 'print join(\"/\",1,2)'", false, "perl join separator literal is not a path");
case_("awk 'BEGIN{print \"/etc/passwd\"}'", true, "awk real path literal is still checked");
case_("perl -nle 'print if /x/' js/a.js", false, "perl -nle program is not a path");
case_("perl -lne 'print if /x/' js/a.js", false, "perl -lne program is not a path");
case_("perl -lane 'print if /x/' js/a.js", false, "perl -lane program is not a path");
case_("perl -wle 'print if /x/' js/a.js", false, "perl -wle program is not a path");
case_("perl -nle 'print if /x/' /etc/passwd", true, "perl -nle input file outside remains blocked");
case_("perl -l -e 'open(F,\"/etc/x\")'", true, "perl -l -e program literal is checked");
case_("rg --color never '/api/'", false, "rg --color value is skipped before the pattern");
case_("rg --color never x /etc", true, "rg --color search path outside remains blocked");
case_("grep -r --include='*.ts' '/x/' .", false, "grep --include= attached quoted value split by the tokenizer");
case_("grep -rn --include='*.ts' '/api/users' src", false, "attached quoted --include value, pattern allowed");
case_("grep --exclude-dir='node_modules' '/api/' f", false, "attached quoted --exclude-dir value");
case_("rg --glob='*.ts' '/api/' src", false, "attached quoted rg --glob value");
case_("rg --max-count='5' '/api/' src", false, "attached quoted rg --max-count value");
case_("rg --color='never' '/api/' src", false, "attached quoted rg --color value");
case_("rg --iglob='*.ts' '/x/' .", false, "attached quoted rg --iglob value");
case_(`grep --include="*.ts" '/x/' .`, false, "attached double-quoted value");
case_(`rg --color="" '/api/' src`, false, "attached empty value");
case_("grep -r --include='*.ts' x /etc", true, "attached quoted value, search path outside still blocked");
case_("grep -r --include='*.ts' '/x/' /etc", true, "attached quoted value, second operand outside still blocked");
case_("cd . && grep -r --include='*.ts' '/x/' .", false, "attached value after a separator");
case_("grep -r --include= '*.ts' '/x/' .", true, "separated --include= stays ambiguous");
case_("grep -r --include='*.ts' x /etc", true, "grep --include= search path outside remains blocked");
case_("grep --exclude-from= /etc/x y js/a.js", true, "grep empty --exclude-from= value is still checked");
case_("grep --regexp= /etc/passwd", true, "grep empty --regexp= next token is still checked");
case_("deno eval --import-map='/etc/x.json' 'x'", true, "deno eval split --import-map= value is checked");
case_("deno eval --config='/etc/x.json' 'x'", true, "deno eval split --config= value is checked");
case_("deno eval --lock /etc/lock 'x'", true, "deno eval --lock value is checked");
case_("deno eval --env-file /etc/x 'Deno.readTextFileSync(\"/etc/passwd\")'", true, "deno eval --env-file value is checked");
case_("deno eval --tsconfig /etc/x 'x'", true, "deno eval --tsconfig value is checked");
case_("deno eval --unknown-opt /etc/x 'x'", true, "deno eval unknown option: no program classified, generic analysis");
case_("deno eval --ext ts \"console.log(/a/.test('b'))\"", false, "deno eval --ext code regex is not a path");
case_("node -e 'var a=\"<script src=\\\"js/a.js\\\"></script>\";'", false, "escaped quotes inside a JS literal: markup is not a command line (#55)");
case_("node -e 'var a=\"</script>\"'", false, "closing tag literal (#55)");
case_("node -e 'var a=\"x</script>\"'", false, "closing tag after text (#55)");
case_("node -e 'console.log(\"</div>\")'", false, "closing div literal (#55)");
case_("node -e 'var a=\"<script src=\\\"/etc/passwd\\\"></script>\";'", true, "markup with an absolute path word is still checked (#55)");
case_("node -e 'var a=\"<x> cat /etc/passwd\"'", true, "markup-like literal with outside path stays blocked (#55)");
case_("node -e 'var a=\"<a> cat >/etc/passwd\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<a> cat </etc/passwd\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<b> cat 2>/etc/passwd\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<b> cat x>>/etc/passwd\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<a> cat x>/etc/passwd</a>\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<b> cat \\\"/etc/passwd\\\"\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<b> cat \\\"/etc/passwd\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<b> cat (/etc/passwd)\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<b> ls \\\\/etc\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<b> ls \\\"\\\"/etc\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<b> cat x/../../x\"'", true, "markup-like literal bypass stays blocked (#55)");
case_("node -e 'var a=\"<b> cat ./../../../../etc/passwd\"'", true, "markup-like literal bypass stays blocked (#55)");
{
	let dangerous = false;
	const linear = hasLinearScaling((size) => {
		dangerous = run(`node -e 'var a="<a${" ".repeat(size)}"'`).dangerous;
	}, 100_000, 400_000);
	const ok = linear && !dangerous;
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} unterminated tag scales linearly (#55)`);
}
for (const filler of ["1", ".", "a=", 'a="']) {
	let dangerous = false;
	const linear = hasLinearScaling((size) => {
		dangerous ||= run(`echo "~4px" ${filler.repeat(size)}`).dangerous;
	}, 10_000, 40_000);
	const ok = linear && !dangerous;
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} quoted tilde beside a long ${JSON.stringify(filler)} run scales linearly (#122)`);
}
case_("perl -e 'unlink \"/\"'", true, "slash literal passed to unlink is checked");
case_("python3 -c \"os.listdir('/ ')\"", true, "slash literal passed to os.listdir is checked");
case_("node -e \"require('fs').rmSync('/')\"", true, "slash literal passed to rmSync is checked");
case_("ruby -e 'FileUtils.rm_rf(\"/\")'", true, "slash literal passed to FileUtils.rm_rf is checked");

case_(
	"git add -A && git commit -m \"feat(conversazioni): lista /conversazioni su viewport < 768px\"",
	false,
	"a commit message containing path-like words is free text",
);
case_(
	"git commit -m 'fix: mention of /etc/passwd in docs'",
	false,
	"an absolute-looking path inside a commit message is not a target",
);
case_(
	'git commit --message="fix path /usr/bin mention"',
	false,
	"an attached --message value is free text",
);
case_(
	"git commit -am \"chore: full /width layout\"",
	false,
	"combined short flags ending in m take message text",
);
case_(
	"git tag -a v1.0 -m 'release /build notes' && git commit -m 'second /msg'",
	false,
	"message text is free text across chained commands",
);
case_(
	"git notes add -m 'note about /conversazioni'",
	false,
	"git notes messages are free text",
);
case_(
	"git commit -F /etc/passwd",
	true,
	"a commit message file outside the workdir remains blocked",
);
case_(
	"git add /etc/passwd",
	true,
	"git path arguments outside the workdir remain blocked",
);
case_(
	"git commit -m \"msg\" --template=/etc/template",
	true,
	"a commit template outside the workdir remains blocked",
);

case_("cat ~/.agents/skills/graphify/SKILL.md", false, "reading an installed skill is allowed");
case_("cat ~/.pi/skills/custom/SKILL.md", false, "reading a pi skill is allowed");
case_("ls ~/.agents/skills", false, "listing the skills directory is allowed");
case_("echo x > ~/.agents/skills/graphify/SKILL.md", true, "writing a skill is blocked");
case_("tee ~/.pi/skills/custom/SKILL.md", true, "teeing a skill is blocked");
case_("cp /tmp/x ~/.agents/skills/x.md", true, "copying into a skill directory is blocked");
case_("cp ~/.agents/skills/x.md /tmp/", false, "copying a skill out is allowed");
case_("chmod +x ~/.agents/skills/x.md", true, "changing skill permissions is blocked");
case_("rm -rf ~/.agents/skills", true, "removing a skill directory is blocked");
case_("rm ~/.agents/skills/x.md", true, "removing a skill is blocked");
case_("touch ~/.agents/skills/x/SKILL.md", true, "touching a skill is blocked");
case_("mkdir ~/.pi/skills/new", true, "creating a skill directory is blocked");
case_("sed -i s/a/b/ ~/.agents/skills/x/SKILL.md", true, "in-place editing a skill is blocked");
case_("rsync -a src/ ~/.pi/skills/x/", true, "copying into a skill directory is blocked");
case_("tar -xf a.tar -C ~/.pi/skills/x", true, "extracting into a skill directory is blocked");
case_("unzip a.zip -d ~/.agents/skills/x", true, "unzipping into a skill directory is blocked");
case_("patch ~/.pi/skills/x/f < p.diff", true, "patching a skill file is blocked");
case_("dd if=../secret of=out", true, "dd parent input is blocked");
case_("dd if=/tmp/a of=out", false, "dd temp input stays allowed");
case_("touch src/a.ts", false, "touch inside stays allowed");
case_("mkdir -p dist/x", false, "mkdir inside stays allowed");
case_("sed -i s/a/b/ src/a.ts", false, "in-place editing inside stays allowed");
case_("rsync -a src/ dist/", false, "rsync inside stays allowed");
case_("tar -xf a.tar -C dist", false, "tar extraction inside stays allowed");
case_("unzip a.zip -d dist", false, "unzip extraction inside stays allowed");
case_("touch /tmp/x", false, "touch in temp stays allowed");
case_("mkdir /tmp/x/y", false, "mkdir in temp stays allowed");
case_("sed -i s/a/b/ /tmp/x", false, "in-place editing in temp stays allowed");
case_("rsync -a src/ /tmp/x/", false, "rsync into temp stays allowed");
case_("tar -xf a.tar -C /tmp/x", false, "tar extraction into temp stays allowed");
case_("unzip a.zip -d /tmp/x", false, "unzip extraction into temp stays allowed");
case_("patch /tmp/x < p.diff", false, "patching in temp stays allowed");
case_("tar xf a.tar -C .git", true, "tar extraction without a dash is blocked");
case_("tar xzf a.tar --directory .git", true, "tar extraction without a dash and a long directory is blocked");
case_("tar cf a.tar -C .git .", false, "tar creation without a dash stays allowed");
case_("tar tf a.tar -C .git", false, "tar listing without a dash stays allowed");
case_("tar xf a.tar -C dist", false, "tar extraction without a dash inside stays allowed");
case_("touch 2>/dev/null .git/x", true, "touch after a stderr redirect is blocked");
case_("mkdir 2>/dev/null .git/hooks/x", true, "mkdir after a stderr redirect is blocked");
case_("sed -i 2>/dev/null s/a/b/ .git/config", true, "in-place sed after a stderr redirect is blocked");
case_("perl -pi 2>/dev/null -e s/a/b/ .git/config", true, "in-place perl after a stderr redirect is blocked");
case_("rsync -a 2>/dev/null src/ .git/", true, "rsync after a stderr redirect is blocked");
case_("patch 2>/dev/null .git/config < p.diff", true, "patch after a stderr redirect is blocked");
case_("tar -xf 2>/dev/null a.tar -C .git", true, "tar extraction after a stderr redirect is blocked");
case_("unzip 2>/dev/null a.zip -d .git", true, "unzip after a stderr redirect is blocked");
case_("touch 2>&1 .git/x", true, "touch after descriptor duplication is blocked");
case_("touch 2>/dev/null src/a.ts", false, "touch after a stderr redirect inside stays allowed");
case_("sed -i 2>/dev/null s/a/b/ src/a.ts", false, "in-place sed after a stderr redirect inside stays allowed");
case_("tar xf 2>/dev/null a.tar -C dist", false, "tar extraction after a stderr redirect inside stays allowed");
case_("touch 2>/dev/null .git/x; echo done", true, "touch after a redirect before a separator is blocked");
case_('rsync -a ./ dist/ --exclude .git', false, "written operands: allowed");
case_('rsync -a ./ dist/ --exclude node_modules --exclude .git', false, "written operands: allowed");
case_('rsync -av ./ /tmp/build/ --exclude ".git"', false, "written operands: allowed");
case_('rsync -a ./ dist/ --exclude-from .git/info/exclude', false, "written operands: allowed");
case_('for f in src/*.ts; do sed -i \'s/a/b/\' "$f"; done', false, "written operands: allowed");
case_('for f in src/*.ts; do sed -i \'\' \'s/a/b/\' "$f"; done', false, "written operands: allowed");
case_('for f in $(git ls-files); do sed -i \'s/a/b/\' "$f"; done', false, "written operands: allowed");
case_('git ls-files | while read f; do sed -i \'s/a/b/\' "$f"; done', false, "written operands: allowed");
case_('sed -i \'s/a/b/\' "$FILE"', false, "written operands: allowed");
case_('FILE=$(mktemp); sed -i \'s/a/b/\' "$FILE"', false, "written operands: allowed");
case_('sed -i \'s/a/b/\' $(grep -rl foo src)', false, "written operands: allowed");
case_('sed -i \'\' \'s/a/b/\' $(git ls-files)', false, "written operands: allowed");
case_('find . -name "*.md" -exec touch {} +', false, "written operands: allowed");
case_('find . -name "*.md" -exec touch {} \\;', false, "written operands: allowed");
case_('find src -name \'*.ts\' -exec perl -pi -e \'s/a/b/\' {} +', false, "written operands: allowed");
case_('find src -name \'*.ts\' -exec perl -i -pe \'s/a/b/\' {} \\;', false, "written operands: allowed");
case_('find dist -type d -exec mkdir {} \\;', false, "written operands: allowed");
case_('find . -name "*.orig" -exec patch {} p.diff \\;', false, "written operands: allowed");
case_('tar -cf export -C .git .', false, "written operands: allowed");
case_('tar -tf export -C .git', false, "written operands: allowed");
case_('tar --exclude index -czf a.tgz -C .git .', false, "written operands: allowed");
case_('touch -r .git/HEAD src/a.ts', false, "written operands: allowed");
case_('touch -r ~/.agents/skills/x/SKILL.md dist/x', false, "written operands: allowed");
case_('patch src/a.ts .git/p.diff', false, "written operands: allowed");
case_('patch -p1 --input .git/p.diff', false, "written operands: allowed");
case_('rsync .git/', false, "written operands: allowed");
case_('sed -fscript.sed .git/config', false, "written operands: allowed");
case_('sed -eip .git/config', false, "written operands: allowed");
case_('rsync -a src/ .git/ --exclude node_modules', true, "written operands: blocked");
case_('rsync -a src/ ~/.pi/skills/x/ --exclude node_modules', true, "written operands: blocked");
case_('rsync -a src/ .git/ --bwlimit 100', true, "written operands: blocked");
case_('rsync -a src/ .git/ --chmod u+x', true, "written operands: blocked");
case_('rsync -a src/ .git/ --partial-dir tmp', true, "written operands: blocked");
case_('rsync -a src/ .git/ --out-format "%n"', true, "written operands: blocked");
case_('D=.git; sed -i s/a/b/ "$D/config"', true, "written operands: blocked");
case_('D=~/.pi/skills/x; sed -i s/a/b/ "$D/SKILL.md"', true, "written operands: blocked");
case_('find .git -exec touch {} +', true, "written operands: blocked");
case_('find .git -type f -exec touch {} +', true, "written operands: blocked");
case_('find .git -type f -exec perl -pi -e \'s/a/b/\' {} +', true, "written operands: blocked");
case_('find ~/.pi/skills -exec touch {} \\;', true, "written operands: blocked");
case_('tar -xCf .git a.tar', true, "written operands: blocked");
case_('tar xCf .git a.tar', true, "written operands: blocked");
case_('tar xfC a.tar .git', true, "written operands: blocked");
case_('patch --directory=.git -p1 < p.diff', true, "written operands: blocked");
case_('tar -xf export -C .git', true, "written operands: blocked");
case_('touch -r src/a.ts .git/x', true, "written operands: blocked");
case_('patch .git/config p.diff', true, "written operands: blocked");
case_('patch -p1 --input p.diff .git/config', true, "written operands: blocked");
case_('rsync src/ .git/', true, "written operands: blocked");
case_('sed -f script.sed -i .git/config', true, "written operands: blocked");
case_('sed -i -e p .git/config', true, "written operands: blocked");
case_('perl -Ilib -pe s/a/b/ .git/config', false, "perl -I is the include path, not in-place editing");
case_('perl -I lib -pe s/a/b/ .git/config', false, "perl -I is the include path, not in-place editing");
case_('perl -I.git -ne print .git/config', false, "perl -I is the include path, not in-place editing");
case_('sed -I .bak s/a/b/ .git/config', true, "perl -I is the include path, not in-place editing");
case_('perl -Ilib -i -pe s/a/b/ .git/config', true, "perl -I is the include path, not in-place editing");
case_('perl -I lib -i -pe s/a/b/ .git/config', true, "perl -I is the include path, not in-place editing");
case_('perl -Ilib -pi -e s/a/b/ .git/config', true, "perl -I is the include path, not in-place editing");
case_('perl -i.bak -Ilib -pe s/a/b/ .git/config', true, "perl -I is the include path, not in-place editing");

for (const command of [
	"cp -t .git src/a.ts",
	"mv --target-directory=.git a",
	"patch -r .git/rej src/a.ts p.diff",
	"tar -xf a.tar --one-top-level=.git",
	"tar -Cxf .git a.tar",
	"find . -name x -exec cat {} \\; -exec touch .git/x \\;",
	"find . \\( -name a -o -name b \\) -exec cat {} \\; -exec touch .git/x \\;",
	"find . \\( -name '*.sh' \\) -exec cp -t .git/hooks {} +",
	"find . '(' -name a ')' -exec touch .git/x \\;",
	"find . \\( -name a \\) -exec touch ~/.agents/skills/x/f \\;",
	"cp -t ~/.agents/skills/x src/a.ts",
	"mv --target-directory=~/.pi/skills/x a",
	"patch -r ~/.agents/skills/x/rej src/a.ts p.diff",
	"tar -xf a.tar --one-top-level=~/.pi/skills/x",
	"tar -Cxf ~/.agents/skills/x a.tar",
	"find . -name x -exec cat {} \\; -exec touch ~/.pi/skills/x/f \\;",
	"cp --target-directory .git src/a.ts",
	"cp --target-directory=.git src/a.ts",
	"cp -t.git src/a.ts",
	"cp -vt .git src/a.ts",
	"cp src/a.ts -t .git",
	"cp --target-directory=\".git\" src/a.ts",
	"cp -t \".g\"\"it\" src/a.ts",
	"cp -t $'.git' src/a.ts",
	"cp -t $'.g'\"it\" src/a.ts",
	"sudo cp -t .git src/a.ts",
	"env mv -t .git src/a.ts",
	"mv -t.git src/a.ts",
	"mv src/a.ts --target-directory=.git",
	"2>/dev/null mv --target-directory=.git src/a.ts",
	"patch --reject-file .git/rej src/a.ts p.diff",
	"patch --reject-file=.git/rej src/a.ts p.diff",
	"patch -r.git/rej src/a.ts p.diff",
	"patch src/a.ts p.diff -r .git/rej",
	"patch -r \".git/\"rej src/a.ts p.diff",
	"patch --reject-file=$'.git/rej' src/a.ts p.diff",
	"REJ=.git/rej; patch -r \"$REJ\" src/a.ts p.diff",
	"bash -c 'patch -r .git/rej src/a.ts p.diff'",
	"tar --one-top-level=.git -xf a.tar",
	"tar -xf a.tar --one-top-level=\".git\"",
	"tar -xf a.tar --one-top-level=$'.git'",
	"tar -Cvxpf .git a.tar",
	"tar -fxC a.tar .git",
	"tar Cxf .git a.tar",
	"tar -Cxf \".g\"\"it\" a.tar",
	"tar -Cxf .git a.tar 2>/dev/null",
	"sudo tar -Cxf .git a.tar",
	"find src -exec tar -Cxf .git a.tar \\;",
	"find . -exec cat {} \\; -exec grep x {} \\; -exec touch .git/x \\;",
	"find . -exec cat {} \\; -exec touch 2>/dev/null .git/x \\;",
	"find . -execdir cat {} \\; -execdir touch .git/x \\;",
	"find . -ok cat {} \\; -ok touch .git/x \\;",
	"find . -okdir cat {} \\; -okdir touch .git/x \\;",
	"find . -exec cat {} + -exec cp -t .git {} \\;",
	"find . -exec cat {} \\; -exec patch -r .git/rej {} p.diff \\;",
	"sudo find . -exec cat {} \\; -exec touch .git/x \\;",
	"bash -c 'find . -exec cat {} \\; -exec touch .git/x \\;'",
]) case_(command, true, "remaining write form into protected metadata");

for (const command of [
	"cp -t dist src/a.ts",
	"mv --target-directory=dist src/a.ts",
	"cp -t \"$row\" src/a.ts",
	"mv -t \"$w\" src/a.ts",
	"patch -r \"$w\" src/a.ts p.diff",
	"patch --dry-run -r .git/rej src/a.ts p.diff",
	"patch -r $(cat rejfile) src/a.ts p.diff",
	"tar -xf a.tar --one-top-level",
	"tar -xf a.tar --one-top-level .git",
	"tar -cf a.tar --one-top-level=.git src",
	"tar -tf a.tar --one-top-level=.git",
	"tar -xf a.tar --one-top-level=\"$row\"",
	"tar -Cxf \"$FILE\" a.tar",
	"tar -Cxf dist a.tar",
	"find . -exec cat {} \\; -exec touch dist/x \\;",
	"find . -exec cat {} \\; -exec cat .git/HEAD \\;",
	"find . -exec cat {} \\; -exec touch \"$FILE\" \\;",
	"find . \\( -name a \\) -exec cp -t dist {} +",
	"(find . -name a); touch src/x",
]) case_(command, false, "uncertain or harmless write operand keeps its verdict");

case_("pushd .git && ls && popd && touch src/x", false, "a successful pushd/popd pair restores the prior directory");
case_("pushd ~/.agents/skills/x && ls && popd && touch src/x", false, "pushd/popd also restores after visiting skills");
case_("pushd .git 2>/dev/null && ls && popd 2>/dev/null && touch src/x", false, "redirects do not hide a balanced directory-stack pair");
case_("pushd .git &&\nls &&\npopd &&\ntouch src/x", false, "a balanced directory-stack pair across lines");
case_("pushd .git && ls || popd; touch src/x", true, "a conditional pop does not hide the successful pushd branch");
case_("pushd .git && popd || true; touch src/x", true, "a popd failure branch remains conservative");
case_("pushd .git && popd && touch ../x", true, "a path outside after popd stays blocked");
case_("cd .git && ls || true; touch src/x", true, "a successful cd still leaves the later write inside metadata");
case_("pushd -n .git && popd && touch x", true, "pushd -n saves no return directory and popd enters the new entry");
case_("pushd -- .git && popd && touch x", true, "an option marker does not create a known popd return entry");

case_(`node -e 'console.log("touch .git/x")'`, false, "an inline program prints a command as data");
case_("node -e 'console.log(`touch .git/x`)'", false, "a static template literal is printed data");
case_("node -e 'console.warn(\"a ${b} touch .git/x\")'", false, "ordinary quotes holding interpolation characters stay data");
case_("node -e 'console.log(`${require(\"fs\").readFileSync(\"/etc/passwd\",\"utf8\")}`)'", true, "an interpolated template retains the read check");
case_("node -e 'console.log(`removed ${require(\"fs\").rmSync(\".git\",{recursive:true})}`)'", true, "an interpolated template retains the write check");
case_(`node --eval='console.log("touch ~/.agents/skills/x/f")'`, false, "printed skill write text is data");
case_(`node -e 'console.log("cat /etc/passwd")' 2>/dev/null`, false, "printed read text with discarded errors is data");
case_(`node -e 'console.log("touch .git/x"); execSync("touch .git/x")'`, true, "an executed command beside printed text stays blocked");
case_(`node -e 'console.log(execSync("touch .git/x"))'`, true, "a command executed to produce printed text stays blocked");
case_(`node -e 'console.log("touch .git/x")' | bash`, true, "printed text piped to a shell stays blocked");
case_(`node -e 'console.log("touch .git/x")' > r.sh; bash r.sh`, true, "printed text written and run stays blocked");
case_(`bash -c "$(node -e 'console.log(\\"touch .git/x\\")')"`, true, "printed text captured for a nested shell stays blocked");
case_(`exec > a.sh; node -e 'console.log("touch .git/x")'; sh a.sh`, true, "an exec redirect sends printed text to a script");
case_(`f() { node -e 'console.log("touch .git/x")'; }; eval "$(f)"`, true, "an eval on the function line disables the printed-text exemption");

case_("node -e 'require(\"fs\").rmSync(\".git\",{recursive:true})'", true, "Node rmSync on metadata is blocked");
case_("node -e 'fs.writeFileSync(\".git/config\",\"\")'", true, "Node writeFileSync into metadata is blocked");
case_("python3 -c 'import shutil; shutil.rmtree(\".git\")'", true, "Python rmtree on metadata is blocked");
case_("python3 -c 'open(\".git/config\",\"w\")'", true, "Python open in writing mode into metadata is blocked");
case_("node -e 'execSync(\"rm -rf .git\")'", true, "Node execSync shell command is analysed");
case_("python3 -c 'os.system(\"rm -rf .git\")'", true, "Python os.system shell command is analysed");
case_("python3 -c 'import subprocess; subprocess.run(\"rm -rf .git\", shell=True)'", true, "Python subprocess shell command is analysed");
case_("node -e 'fs.renameSync(\"a\", \".git\")'", true, "Node rename destination into metadata is blocked");
case_("python3 -c 'import shutil; shutil.move(\"a\", \".git\")'", true, "Python move destination into metadata is blocked");
case_("python3 -c 'from pathlib import Path; Path(\".git\").unlink()'", true, "pathlib unlink on metadata is blocked");
case_("python3 -c 'from pathlib import Path; Path(\".git/config\").write_text(\"x\")'", true, "pathlib write_text into metadata is blocked");
case_("python3 -c 'from pathlib import Path; Path(\".git/config\").open(\"w\")'", true, "pathlib open in writing mode into metadata is blocked");
case_("python3 -c 'from pathlib import Path; Path(\"x\").rename(\".git\")'", true, "pathlib rename destination into metadata is blocked");
case_("node -e 'fs.rmSync(require(\"path\").join(\".git\"))'", true, "a Node path join on metadata is blocked");
case_(`node <<'EOF'\nrequire("fs").rmSync(".git",{recursive:true})\nEOF`, true, "a Node heredoc blocks deleting metadata");
case_(`node <<'EOF'\nfs.writeFileSync(".git/config","")\nEOF`, true, "a Node heredoc blocks writing metadata");
case_(`python3 <<'EOF'\nimport shutil; shutil.rmtree(".git")\nEOF`, true, "a Python heredoc blocks deleting metadata");
case_(`python3 <<'EOF'\nopen(".git/config","w")\nEOF`, true, "a Python heredoc blocks writing metadata");
case_(`node <<'EOF'\nexecSync("rm -rf .git")\nEOF`, true, "a Node heredoc shell command is analysed");
case_(`python3 <<'EOF'\nos.system("rm -rf .git")\nEOF`, true, "a Python heredoc shell command is analysed");
case_(`python3 <<'EOF'\nimport subprocess; subprocess.run("rm -rf .git", shell=True)\nEOF`, true, "a Python heredoc subprocess shell command is analysed");
case_("node -e 'fs.readFileSync(\".git/HEAD\")'", false, "Node reading metadata stays allowed");
case_("python3 -c 'open(\".git/HEAD\")'", false, "Python reading metadata stays allowed");
case_("node -e 'fs.existsSync(\".git\")'", false, "Node existsSync on metadata stays allowed");
case_("python3 -c 'open(\".git/config\", \"r\")'", false, "Python reading mode stays allowed");
case_("node -e 'fs.writeFileSync(\".gitignore\", \"x\")'", false, "a name containing the text is not metadata");
case_("node -e 'fs.rmSync(\".github/x\")'", false, ".github is not metadata");
case_("node -e 'fs.rmSync(\"foo.git\")'", false, "a suffix is not a metadata segment");
case_("python3 -c 'import os; os.remove(\".github/x\")'", false, "Python .github is not metadata");
case_("python3 -c 'print(\".git\")'", false, "a printed metadata name stays allowed");
case_("node -e 'name === \".git\"'", false, "a compared metadata name stays allowed");
case_("node -e 'fs.writeFileSync(\"notes.txt\", \".git\")'", false, "metadata text in a data argument stays allowed");
case_("python3 -c 'items.remove(\".git\")'", false, "a non-filesystem method named remove stays allowed");
case_("node -e 'fs.rmSync(\"x\" + \".git\")'", false, "a concatenated name ending in the text stays allowed");
case_("node -e 'fs.openSync(\".git/config\", \"r\")'", false, "Node open in reading mode stays allowed");
case_(`python3 <<'EOF'\nfrom pathlib import Path\nPath(".git/HEAD").read_text()\nEOF`, false, "pathlib reading metadata stays allowed");
case_(`node <<'EOF'\nfs.readFileSync(".git/HEAD")\nEOF`, false, "a Node heredoc reading metadata stays allowed");
case_(`python3 <<'EOF'\nprint(".git")\nEOF`, false, "a Python heredoc printing metadata stays allowed");
case_( "node -e '// fs.rmSync(\".git\")\nconsole.log(1)'", false, "a JavaScript line comment is not a write call");
case_( "node -e '/* fs.rmSync(\".git\") */ console.log(1)'", false, "a JavaScript block comment is not a write call");
case_( "node -e '// fs.rmSync(\".git\")\nfs.writeFileSync(\".git/config\",\"\")'", true, "a real write after a JavaScript comment is still blocked");
case_( "node -e 'const s = \"http://example\"; console.log(1)'", false, "a comment marker inside a JavaScript string is not a comment");
case_( "node -e 'const s = \"http://example\"; fs.rmSync(\".git\")'", true, "a real write after a string containing a comment marker is blocked");
case_( "node -e 'const s = `http://example`; console.log(1)'", false, "a comment marker inside a JavaScript template is not a comment");
case_( "node -e 'const s = `http://example`; fs.rmSync(\".git\")'", true, "a real write after a template containing a comment marker is blocked");
case_( "node -e 'const re = /[//]/; console.log(1)'", false, "a comment marker inside a regular expression class is not a comment");
case_( "node -e 'const re = /[//]/; fs.rmSync(\".git\")'", true, "a real write after a regular expression containing a comment marker is blocked");
case_( "node -e 'const re = /a\\\\/\\\\/b/; fs.rmSync(\".git\")'", true, "a real write after an escaped-slash regular expression is blocked");
case_( "python3 -c '# shutil.rmtree(\".git\")\nprint(1)'", false, "a Python comment is not a write call");
case_( "python3 -c '# shutil.rmtree(\".git\")\nimport shutil; shutil.rmtree(\".git\")'", true, "a real write after a Python comment is still blocked");
case_(`python3 <<'EOF'\n# shutil.rmtree(".git")\nprint(1)\nEOF`, false, "a Python heredoc comment is not a write call");
case_(`python3 <<'EOF'\n# shutil.rmtree(".git")\nimport shutil; shutil.rmtree(".git")\nEOF`, true, "a Python heredoc blocks a real write after a comment");
case_(`node <<'EOF'\n// fs.rmSync(".git")\nfs.writeFileSync(".git/config","")\nEOF`, true, "a Node heredoc blocks a real write after a comment");
case_(`node <<'EOF'\nconst re = /[//]/;\nfs.rmSync(".git");\nEOF`, true, "a Node heredoc blocks a write after a regex comment marker");

case_("node -e 'fs.rmSync(/* x */ \".git\")'", true, "a comment before the argument");
case_("node -e 'fs.openSync(\".git/config\", /* m */ \"w\")'", true, "a comment between arguments");
case_("python3 -c 'shutil.rmtree(\n # x\n \".git\"\n)'", true, "a Python comment before the argument");
case_("node -e '// don'\\''t\nfs.rmSync(\".git\")'", true, "a comment with an apostrophe");
case_("node <<'EOF'\nfs.rmSync(`${root}/.git`)\nEOF", true, "a template with a runtime prefix");
case_("node -e 'fs.mkdtempSync(\".git/hooks/t-\")'", true, "mkdtemp inside metadata");
case_("node <<EOF\nconst s = \"a\\\\nb\"; fs.rmSync(\".git\")\nEOF", true, "an unquoted heredoc with an escape");
case_("node <<EOF\nconst s = \"$HOME\"; fs.rmSync(\".git\")\nEOF", true, "an unquoted heredoc with an expansion");
case_("python3 <<EOF\ns = \"$(date)\"\nimport shutil; shutil.rmtree(\".git\")\nEOF", true, "an unquoted heredoc with a substitution");
case_("node <<EOF\nfs.rmSync(\"$HOME/.git\")\nEOF", true, "an expanded prefix before the metadata segment");
case_("cat > a.mjs <<EOF\nconst s = \"a\\\\nb\"; fs.rmSync(\".git\")\nEOF\nnode a.mjs", true, "a script written by an unquoted heredoc and run");
case_("if true; then node -e 'fs.rmSync(\".git\")'; fi", true, "after then");
case_("for f in a; do node -e 'fs.rmSync(\".git\")'; done", true, "after do");
case_("if false; then :; else node -e 'fs.rmSync(\".git\")'; fi", true, "after else");
case_("while node -e 'fs.rmSync(\".git\")'; do break; done", true, "after while");
case_("{ node -e 'fs.rmSync(\".git\")'; }", true, "after a brace");
case_("! node -e 'fs.rmSync(\".git\")'", true, "after bang");
case_("time node -e 'fs.rmSync(\".git\")'", true, "after time");
case_("f() { node -e 'fs.rmSync(\".git\")'; }; f", true, "in a function body");
case_("function f { node -e 'fs.rmSync(\".git\")'; }; f", true, "in a function keyword body");
case_("if true; then node -e 'fs.rmSync(\"/etc/x\")'; fi", true, "outside path after then");
case_("for f in a; do python3 -c 'open(\"/etc/x\",\"w\")'; done", true, "outside path after do");
case_("if true; then node <<'EOF'\nfs.rmSync(\".git\")\nEOF\nfi", true, "a heredoc interpreter after then");
case_("bash <<'EOF' > notes.txt\nnode -e 'fs.rmSync(\".git\")'\nEOF", true, "an executed heredoc redirected to a text file");
case_("cat <<'EOF' | bash > notes.txt\nnode -e 'fs.rmSync(\".git\")'\nEOF", true, "a heredoc piped from cat into a shell");
case_("cat > a.txt <<'EOF'; bash a.txt\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a data file that is run afterwards keeps the verdict without the program rules");
case_("node -e 'execSync(\"echo `touch .git/x`\")'", true, "a backtick substitution in a shell literal");
case_("python3 -c 'os.system(\"echo $(touch .git/x)\")'", true, "a parenthesized substitution in a shell literal");
case_("node -e 'fs.rmSync(/* \".git\" */ \"dist\")'", false, "a commented call inside the arguments");
case_("node <<EOF\nfs.writeFileSync(\"out.txt\", \"$OUT\")\nEOF", false, "an unquoted heredoc with an expanded path");
case_("python3 <<EOF\nimport os; os.system(\"echo $OUT\")\nEOF", false, "an unquoted heredoc with a shell expansion");
case_("node <<EOF\nfs.writeFileSync(\".gitignore\", \"$NAME\")\nEOF", false, "an unquoted heredoc with an expanded ignore file");
case_("for f in a; do\nnode <<EOF\nconsole.log(\"$f\")\nEOF\ndone", false, "a loop around an unquoted heredoc");
case_("echo then node -e 'fs.rmSync(\".git\")'", false, "then as an argument");
case_("cat > notes.md <<'EOF'\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a data heredoc written by cat");
case_("tee notes.md <<'EOF'\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a data heredoc written by tee");
case_("cat >> notes.md <<'EOF' && git add notes.md && npm test\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a data heredoc followed by other commands");
case_("if true; then cat > notes.md <<'EOF'\nnode -e 'fs.rmSync(\".git\")'\nEOF\nfi; bash build.sh", false, "a data heredoc inside a condition");
case_("node -e 'execSync(\"echo `date`\")'", false, "a date substitution in a shell literal");

case_("node <<-'EOF'\n\tfs.rmSync(\".git\")\n\tEOF", true, "a quoted <<- delimiter");
case_("python3 <<- 'EOF'\n\timport shutil\n\tshutil.rmtree(\".git\")\n\tEOF", true, "a spaced quoted <<- delimiter");
case_("node <<-\"EOF\"\n\tfs.rmSync(\".git\")\n\tEOF", true, "a double quoted <<- delimiter");
case_("node <<'EOF'\r\nfs.rmSync(\".git\")\r\nEOF\r\n", true, "a quoted delimiter with CRLF endings");
case_("tee notes.txt <<'EOF' | bash\nnode -e 'fs.rmSync(\".git\")'\nEOF", true, "tee output piped to a shell");
case_("node <<-'EOF'\n\tconsole.log(1)\n\tEOF", false, "a harmless program after a quoted <<- delimiter");
case_("cat > notes.md <<'EOF' && sed -n '1,5p' notes.md\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file read by sed");
case_("cat > notes.md <<'EOF' && awk 'NR<=5' notes.md\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file read by awk");
case_("cat > notes.md <<'EOF' && python3 -c 'print(open(\"notes.md\").read())'\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file read by an inline Python program");
case_("cat > notes.md <<'EOF' && node -e 'console.log(require(\"fs\").readFileSync(\"notes.md\",\"utf8\"))'\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file read by an inline Node program");
case_("cat > notes.md <<'EOF' && cat notes.md | node -e 'process.stdin.pipe(process.stdout)'\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file piped to an inline program");
case_("cat > notes.md <<'EOF' && bash lint.sh notes.md\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file passed to a script");
case_("cat > notes.md <<'EOF' && git add notes.md && git commit -F notes.md\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file committed");
case_("cat > build.log <<'EOF' && sed -n '1,5p' build.log\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a log file read");
case_("cat > notes.rst <<'EOF' && grep -n rm notes.rst\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a reStructuredText file read");
case_("tee notes.txt <<'EOF'\nnode -e 'fs.rmSync(\".git\")'\nEOF\nls | wc -l", false, "a text file written by tee before an unrelated pipe");

case_("cat > script.sh <<'EOF' && sed -n '1,5p' script.sh\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a script file read by sed");
case_("cat > script.sh <<'EOF' && bash -n script.sh\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a script file syntax checked");
case_("cat > \"$f\" <<'EOF' && sed -n '1,5p' \"$f\"\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a variable path read by sed");
case_("cat > notes.md <<'EOF' && xargs -I{} echo {} < notes.md\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file read by xargs");
case_("cat > notes.md <<'EOF' && while read l; do bash build.sh; done < notes.md\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file read by a while loop");
case_("cat > notes.txt <<'EOF' && bash notes.txt\nnode -e 'fs.rmSync(\".git\")'\nEOF", false, "a text file run afterwards keeps the verdict without the program rules");
case_("cat <<'EOF' | bash\nnode -e 'fs.rmSync(\".git\")'\nEOF", true, "a heredoc piped by cat into a shell");

case_("cat > notes.txt <<'EOF' && cat notes.txt | node -\nfs.rmSync(\".git\")\nEOF", false, "a written body piped back to Node keeps the verdict without the program rules");
case_(`cat <<< "touch .git/x"`, false, "a cat here-string is data");
case_(`cat <<<"touch ~/.pi/skills/x/f"`, false, "an attached cat here-string is data");
case_(`cat <<< $'touch .git/x'`, false, "an ANSI-C quoted cat here-string is data");
case_(`cat <<< "touch "'.git/x'`, false, "joined quoting in a cat here-string is data");
case_(`sudo cat <<< "cat /etc/passwd"`, false, "cat here-string data behind a wrapper");
case_(`cat <<< "touch .git/x" | bash`, true, "cat here-string text piped to a shell stays blocked");
case_(`cat <<< "touch .git/x" > r.sh; bash r.sh`, true, "cat here-string text written and run stays blocked");
case_(`cat <<< "$(touch .git/x)"`, true, "a substitution in cat here-string data still runs");
case_(`bash <<< "touch .git/x"`, true, "a shell here-string still executes its data");
case_(`bash -c "$(cat <<< \\"touch .git/x\\")"`, true, "cat output captured for a nested shell stays blocked");
case_(`f() { cat <<< 'touch .git/x'; }; eval "$(f)"`, true, "an eval on the function line disables the here-string exemption");
case_(`exec > a.sh; cat <<< 'touch .git/x'; sh a.sh`, true, "an exec redirect sends here-string text to a script");

case_("bash -c \"cat /etc/passwd\"", true, "nested shell command is analyzed");
case_("eval \"cat /etc/passwd\"", true, "quoted command line is analyzed");
case_("echo hello", false, "no path");
case_("git status", false, "no path");
case_("npm install", false, "no path");

function checkTool(name: string, expected: boolean, actual: CheckResult): void {
	if (expected === actual.dangerous) passed++;
	else {
		failed++;
		console.error(`  FAIL ${name}: expected blocked=${expected}, got ${actual.dangerous} reason=${actual.reason}`);
	}
}

checkTool(
	"write inside cwd",
	false,
	checkToolInputWorkdir("write", { path: "src/a.ts" }, () => [], CWD),
);
checkTool(
	"write outside cwd",
	true,
	checkToolInputWorkdir("write", { path: "/etc/passwd" }, () => [], CWD),
);
checkTool(
	"write to temp dir",
	false,
	checkToolInputWorkdir("write", { path: "/tmp/x.txt" }, () => [], CWD),
);
checkTool(
	"write to null device",
	true,
	checkToolInputWorkdir("write", { path: "/dev/null" }, () => [], CWD),
);
checkTool(
	"edit outside cwd",
	true,
	checkToolInputWorkdir("edit", { path: "../outside.ts" }, () => [], CWD),
);
checkTool(
	"apply_patch outside cwd",
	true,
	checkToolInputWorkdir("apply_patch", { input: "patch" }, () => ["/etc/passwd"], CWD),
);
checkTool(
	"read outside cwd",
	true,
	checkToolInputWorkdir("read", {}, () => [], CWD, ["/etc/passwd"]),
);
checkTool(
	"read inside cwd",
	false,
	checkToolInputWorkdir("read", {}, () => [], CWD, ["src/index.ts"]),
);
checkTool(
	"read a skill file",
	false,
	checkToolInputWorkdir("read", {}, () => [], CWD, ["~/.agents/skills/graphify/SKILL.md"]),
);
checkTool(
	"read a pi skill file",
	false,
	checkToolInputWorkdir("read", {}, () => [], CWD, ["~/.pi/skills/custom/SKILL.md"]),
);
checkTool(
	"write a skill file",
	true,
	checkToolInputWorkdir("write", { path: "~/.agents/skills/graphify/SKILL.md" }, () => [], CWD),
);
checkTool(
	"edit a skill file",
	true,
	checkToolInputWorkdir("edit", { path: "~/.pi/skills/custom/SKILL.md" }, () => [], CWD),
);
checkTool(
	"apply_patch a skill file",
	true,
	checkToolInputWorkdir("apply_patch", { input: "patch" }, () => ["~/.agents/skills/x.md"], CWD),
);

if (checkPathInsideWorkdir("src/file.ts", CWD, CWD).dangerous) {
	failed++;
	console.error("FAIL checkPathInsideWorkdir relative inside");
} else passed++;

if (!checkToolInputWorkdir("write", { path: "/tmp" }, () => [], CWD).dangerous) {
	failed++;
	console.error("FAIL write tool on the temp root must be blocked");
} else {
	passed++;
	console.log("PASS write tool on the temp root is blocked");
}

if (checkPathInsideWorkdir("/tmp/x", CWD, CWD).dangerous) {
	failed++;
	console.error("FAIL checkPathInsideWorkdir tmp allowed");
} else passed++;

if (checkPathInsideWorkdir("/etc/passwd", CWD, CWD).dangerous) {
	passed++;
} else {
	failed++;
	console.error("FAIL checkPathInsideWorkdir outside blocked");
}

case_("sonar api get \"/api/ce/activity?project=x\"", false, "sonar api endpoint");
case_("EP=\"/api/ce/activity?project=x\"; sonar api get \"$EP\"", false, "endpoint via variable");
case_("gh api /repos/o/r/pulls", false, "gh api endpoint");
case_("gh api -X GET --paginate /repos/o/r/pulls -q '.[].title'", false, "gh api endpoint after flags");
case_("gh api /repos/o/r/pulls | jq '.[0]'", false, "gh api endpoint piped");
case_("gh api \"/repos/$OWNER/r/issues\"", false, "gh api endpoint with variable");
case_("http GET /api/health", false, "httpie method + endpoint");
case_("xh --timeout 5 localhost:3000/api/health", false, "xh endpoint after value flag");
case_("curl http://localhost:3000/api/health", false, "curl URL");
case_("gh api /repos/x --input /etc/passwd", true, "gh api --input outside");
case_("gh api /repos/x --input=/etc/passwd", true, "gh api --input= outside");
case_("gh api /repos/x -F body=@/etc/passwd", true, "gh api -F @file outside");
case_("gh api /repos/x -F body=@./notes.md", false, "gh api -F @file inside");
case_("http POST /api/upload file@/etc/passwd", true, "httpie file item outside");
case_("http POST /api/upload data=@/etc/passwd", true, "httpie embedded file outside");
case_("http POST /api/upload name=value", false, "httpie data item");
case_("http --cert /etc/ssl/key.pem GET /api/x", true, "httpie cert file outside");
case_("EP=\"/etc/passwd\"; gh api /x; cat \"$EP\"", true, "assignment not feeding an endpoint still checked");
case_("gh api \"/repos/$(cat /etc/passwd)\"", true, "command substitution in endpoint");
case_("sonar api get --data /etc/passwd /api/x", true, "sonar non-strict form not exempted");
case_("gh pr view /etc/passwd", true, "other gh subcommands unaffected");
case_("p4 edit //depot/x.c", false, "p4 depot spec is not a filesystem path");
case_("p4 sync //depot/main/...", false, "p4 depot wildcard is not a filesystem path");
case_("p4 files //depot/...", false, "p4 files depot spec");
case_("p4 -c client -u bob edit //depot/x.c", false, "p4 depot spec after global options");
case_("p4 edit //depot/x.c //depot/y.c", false, "multiple p4 depot specs");
case_("echo hi && p4 edit //depot/x.c", false, "p4 after a shell operator");
case_("sudo p4 edit //depot/x.c", false, "p4 depot spec behind a wrapper");
case_("p4 add /etc/x", true, "p4 local absolute path still checked");
case_("p4 edit ../x.c", true, "p4 local parent path still checked");
case_("cat //etc/passwd", true, "double-slash path of another command still checked");
case_("echo p4 //depot/x.c", true, "p4 as an argument does not exempt the next operand");
case_("cat //depot/x.c; p4 edit file.txt", true, "cat double-slash path still blocked before p4");
case_("bash -c 'p4 edit //depot/x.c'", false, "p4 depot spec in a nested shell");
case_("p4 edit //depot/x.c > /etc/x", true, "redirect target of p4 still checked");
case_("p4 -o //depot/x.c edit file.txt", true, "output option value of p4 still checked");
case_('p4 edit "//depot/$(rm -rf /etc)"', true, "dollar-parenthesis substitution inside a depot spec");
case_('p4 edit "//depot/$(cat ~/.ssh/id_rsa)"', true, "dollar-parenthesis substitution reading a key inside a depot spec");
case_('p4 edit "//depot/$(echo hi > /etc/x)"', true, "dollar-parenthesis substitution writing outside inside a depot spec");
case_('p4 edit "//depot/`cat /etc/passwd`"', true, "backtick substitution inside a depot spec");
case_("p4 edit `cat //etc/passwd`", true, "backtick opened in an earlier token");
case_("p4 edit `rm //etc/passwd`", true, "backtick opened in an earlier token, rm");
case_(`p4 add .'.'"//x"`, true, "glued fragment starting with double slash does not exempt the word");
case_('p4 add src"//../../../../etc/passwd"', true, "glued double-slash fragment after a relative prefix");
case_('p4 add $HOME"//x"', true, "glued double-slash fragment after a variable");
case_("p4 -x //etc/passwd files", true, "global -x value is a local path");
case_("p4 -d //etc add passwd", true, "global -d value is a local path");
case_('p4 edit "//depot/x.c"', false, "quoted depot spec");
case_("p4 submit -d text", false, "subcommand -d is a description, not a global option");
case_("p4 -c cl -x //etc/passwd files", true, "global -x value after another global option stays checked");
case_("p4 -u bob -d //etc add x", true, "global -d value after another global option stays checked");
case_("p4 -p host:1666 -c cl sync //depot/main/...", false, "depot spec after several global options");
case_("p4 edit `date` `rm -rf //etc `", true, "second backtick substitution after a harmless one");
case_("p4 edit `date` `cat //etc/passwd `", true, "second backtick substitution reading outside");
case_("p4 submit -d '`' `cat //etc/passwd `", true, "quoted backtick does not pair with a later substitution");
case_("p4 -c `cat //etc/passwd ` files", true, "substitution as a global option value");
case_("p4 -u `rm //etc/passwd ` info", true, "substitution as a global user value");
case_('p4""`cat //etc/passwd `', true, "glued quoted segment on the p4 word");
case_("A=`rm p4 //etc/passwd `", true, "p4 inside a substitution in an assignment");
case_("eval p4 edit '//depot/$(rm -rf /etc)'", true, "eval with a single-quoted substitution");
case_("eval p4 sync '//depot/$(cat ~/.ssh/id_rsa)'", true, "eval sync with a single-quoted substitution");
case_("p4 print -qo //etc/x //depot/x.c", true, "grouped output option value stays checked");
case_("p4 -Gx //etc/passwd files", true, "unknown grouped global option");
case_("p4 -F %x% -x //etc/passwd files", true, "unknown global option before -x");
case_('p4 -"x" //etc/passwd files', true, "glued quoted global option");
case_('p4 print -"o" //etc/x //depot/x.c', true, "glued quoted output option");
case_("p4 edit //depot/x.c && echo ok", false, "depot spec before a trailing operator");
case_("p4 files //depot/... | head", false, "depot spec in a pipeline");
case_('p4 edit //depot/x.c; p4 submit -d "x"', false, "depot spec before a semicolon and another p4 command");
case_("p4 files //depot/... > out.txt", false, "depot spec with a trailing redirect");
case_("p4 edit //depot/a && p4 edit //depot/b", false, "depot specs in two p4 commands");
case_('p4 -"x" //etc/passwd files && p4 edit //depot/x.c', true, "non-plain first p4 command stays blocked");
case_("O=-o; p4 print $O //etc/x //depot/x.c", true, "variable output option");
case_("X=-x; p4 $X //etc/passwd files", true, "variable global option");
case_("p4 $P4FLAGS -x //etc/passwd files", true, "variable global position");
case_("p4 print {-q,-o} //etc/x //depot/x.c", true, "brace list output option");
case_('p4 edit "//depot/${ cat ~/.ssh/id_rsa; }"', true, "parameter command substitution in a depot spec");
case_('p4 edit "//depot/${| cat /etc/passwd; }"', true, "piped parameter substitution in a depot spec");
case_("eval eval 'p4 edit \"//depot/x;rm -rf //etc\"'", true, "double eval with a nested command");
case_("eval watch 'p4 files \"//depot/x;cat //etc/passwd\"'", true, "eval watch with a nested command");
case_('p4 edit //depot/"my dir"/x.c', false, "depot spec with a quoted segment");
case_('p4 edit "//depot/my dir/x.c"', false, "quoted depot spec with a space");
case_("p4 -I sync //depot/...", false, "global -I");
case_("p4 sync //depot/main/...@2024/01/01", false, "depot spec with a date revision");
case_("p4 edit //depot/x.c#3", false, "depot spec with a revision");
case_("p4 sync //depot/main/*.c", false, "depot spec with a wildcard");
case_("p4 edit -c $CL //depot/x.c", true, "variable changelist stays blocked");
case_('p4 edit "//depot/$BRANCH/x.c"', true, "variable branch stays blocked");
case_("p4 print -o $OUT //depot/a.c //depot/b.c", true, "variable output option value makes the command not plain");
case_("p4 print -o $OUT //etc/x //depot/x.c", true, "variable output option value with an outside spec");
case_("p4 print -o {a,-o} //etc/x //depot/x.c", true, "brace list output option value");
case_("p4 -c $CL sync //depot/...", true, "variable global option value");
case_('VCS="p4" cat //etc/passwd', true, "p4 as a glued assignment value");
case_("VCS='p4' tee //etc/x", true, "p4 as a single-quoted assignment value");
case_('p4"merge" a //etc/passwd', true, "p4 glued to a quoted segment");
case_(">|p4 cat //etc/passwd", true, "p4 as a clobber redirect target");
case_("cat >|p4 x //etc/passwd", true, "p4 as a clobber redirect target after a command");
case_(">&p4 cat //etc/passwd", true, "p4 as a redirect target");
case_("<<p4 cat //etc/passwd\nbody\np4", true, "p4 as a heredoc delimiter");
case_("P4PORT=x p4 edit //depot/x.c", false, "environment assignment before p4");
case_("p4 print -o src/x.c //depot/x.c", false, "literal output option value");
case_("p4 files //depot/... 2>&1 | head", false, "depot spec with a combined redirect");
case_("/usr/bin/p4 edit //depot/x.c", false, "depot spec behind a system path");
case_("sudo /usr/bin/p4 edit //depot/x.c", false, "depot spec behind a wrapper and a system path");
case_("timeout 30 p4 sync //depot/...", false, "depot spec behind a wrapper with a duration");
case_("sudo -u bob p4 edit //depot/x.c", false, "depot spec behind a wrapper with a user");
case_("find . -name x -exec p4 edit //depot/x.c \\;", false, "depot spec in a find exec");
case_("find . -exec p4 edit //depot/x.c +", false, "depot spec in a find exec with a plus terminator");
case_("p4 files > out.txt //depot/...", false, "depot spec after a redirect");
case_('p4 submit -d "fix //depot/x.c"', false, "description text of p4 submit is free text");
case_('p4 change -d "fix //depot/x.c"', false, "description text of p4 change is free text");
case_("p4 submit -d \"fix //depot/x.c\" //depot/y.c", false, "description text before a depot spec");
case_("p4 submit -d\"fix //depot/x.c\"", false, "attached description text");
case_("p4 fstat -Ol //depot/x.c", false, "clustered option without the output letter");
case_("p4 fstat -O //depot/x.c", false, "uppercase letter that is not the output option");
case_("p4 -O //depot/x.c edit //depot/y.c", true, "uppercase letter before the subcommand stays checked");
case_("p4 print -o/etc/x //depot/x.c", true, "attached output value outside stays checked");
case_("p4 print -o//etc/x //depot/x.c", true, "attached output value with a double slash stays checked");
case_("p4 print -qo/etc/x //depot/x.c", true, "clustered attached output value stays checked");
case_('p4 print -o"/etc/x" //depot/x.c', true, "quoted attached output value stays checked");
case_("p4 print -o../../x //depot/x.c", true, "attached output value with a parent traversal stays checked");
case_("sudo -u bob p4 print -o/etc/x //depot/x.c", true, "attached output value behind a wrapper stays checked");
case_("timeout 30 p4 print -o/etc/x //depot/x.c", true, "attached output value behind a wrapper with a duration stays checked");
case_("find . -exec p4 print -o/etc/x //depot/x.c \\;", true, "attached output value in a find exec stays checked");
case_("/usr/bin/p4 print -o/etc/x //depot/x.c", true, "attached output value behind a system path stays checked");
case_("p4 print -oout.c //depot/x.c", false, "attached output value inside is allowed");
case_("p4 print -o src/out.c //depot/x.c", false, "separate output value inside is allowed");
case_("p4 submit -d $MSG //depot/x.c", true, "variable description value does not exempt the spec");
case_("p4 submit -d \"$(cat /etc/passwd)\" //depot/x.c", true, "substitution in the description value stays blocked");
case_("p4 files > /etc/x //depot/...", true, "redirect target before the spec stays checked");
case_("timeout 30 p4 add /etc/passwd", true, "local path behind a wrapper stays checked");
case_("sudo -u bob p4 add /etc/passwd", true, "local path behind a wrapper with a user stays checked");
case_("find . -exec p4 add /etc/passwd \\;", true, "local path in a find exec stays checked");
case_("/usr/bin/p4 add /etc/passwd", true, "local path behind a system path stays checked");

for (const command of [
	'p4 files //depot/... > "$OUT"',
	"p4 sync //depot/... >> $LOG 2>&1",
	'p4 files //depot/... 2>"$ERR"',
	"p4 files //depot/... > $(date +%F).txt",
	'p4 edit //depot/x.c < "$IN"',
	"p4 files //depot/... &>/dev/null",
	"p4 print -kq //depot/x.c",
	"p4 print -ko out.c //depot/x.c",
	"p4 changes -uronald //depot/...",
]) {
	case_(command, false, `redirect or option keeps the depot spec: ${command}`);
}

for (const wrapper of ["", "sudo ", "timeout 30 "]) {
	for (const command of [
		`f() { ${wrapper}p4 sync //depot/...; }`,
		`case x in a) ${wrapper}p4 sync //depot/...;; esac`,
		`case x in (a) ${wrapper}p4 sync //depot/...;; esac`,
		`case x in a|b) ${wrapper}p4 sync //depot/...;; esac`,
	]) {
		case_(command, false, `p4 on the line of a function or case pattern: ${command}`);
	}
}

for (const command of [
	'jira create --summary "p4 / git"',
	`python3 -c 'print("p4 / git")'`,
	`node -e 'console.log("p4 / git")'`,
]) {
	case_(command, false, `text that mentions p4 is not a command: ${command}`);
}

for (const wrapper of ["", "sudo -u bob ", "timeout 30 ", "/usr/bin/"]) {
	for (const option of ["-ko", "-Ko", "-Ao", "-Aqo", "-Zo"]) {
		for (const path of ["/etc/x", "//etc/x", "~/x", "../../x"]) {
			const command = `${wrapper}p4 print ${option}${path} //depot/x.c`;
			case_(command, true, `attached output value in an option cluster: ${command}`);
		}
	}
}

for (const command of [
	"p4 print > log -o/etc/x //depot/x.c",
	"p4 print 2>&1 -o/etc/x //depot/x.c",
	"p4 > log -x/etc/x edit //depot/x.c",
	"p4 2>/dev/null -d/etc/x sync //depot/...",
	"p4 files //depot/... >& //etc/x",
	"p4 files >&//etc/x //depot/...",
	"p4 sync //depot/... >&2 | tee //etc/x",
	"p4 sync >&2 & cat //etc/x",
	"p4 sync & > log cat //etc/x",
	"p4 print -o 2>/dev/null //etc/x //depot/x.c",
	"p4 -x >&2 //etc/x edit //depot/x.c",
	"p4 >&2 -x //etc/x edit //depot/x.c",
	"p4 print -o 2>/dev/null .git/config //depot/x.c",
	"p4 print > log -qo .git/config //depot/x.c",
	"p4 print -o.git/config //depot/x.c",
	"p4 print -o.git/hooks/pre-commit //depot/x.c",
	"p4 print --output //etc/x //depot/x.c",
]) {
	case_(command, true, `state does not leak past a redirect or an option: ${command}`);
}

const READ_PASSWD = `require("fs").readFileSync("/etc/passwd")`;
case_(`node --eval='${READ_PASSWD}'`, true, "node --eval= split program is scanned");
case_(`node --print='${READ_PASSWD}'`, true, "node --print= split program is scanned");
case_(`node --eval=${READ_PASSWD.replace(/ /g, "")}`, true, "node --eval=CODE attached is scanned");
case_(`node -p -e '${READ_PASSWD}'`, true, "node -p -e program is scanned");
case_(`node --print -e '${READ_PASSWD}'`, true, "node --print -e program is scanned");
case_(`node --max-old-space-size 100 -e '${READ_PASSWD}'`, true, "node value option before -e");
case_(`node --stack-size 1 -pe '${READ_PASSWD}'`, true, "node value option before -pe");
case_(`node -r ./x.js -e '${READ_PASSWD}'`, true, "node -r value before -e");
case_(`deno eval --check 'Deno.readTextFileSync("/etc/passwd")'`, true, "deno eval --check program is scanned");
case_(`deno eval -q --no-remote 'Deno.readTextFileSync("/etc/passwd")'`, true, "deno eval booleans before program");
case_(`deno eval --reload 'Deno.readTextFileSync("/etc/passwd")'`, true, "deno eval --reload program is scanned");
case_("rg --color= foo /etc", true, "empty --opt= does not swallow the pattern");
case_("grep --exclude-dir= foo /etc", true, "empty --exclude-dir= does not swallow the pattern");
case_("rg --color= --hidden foo /etc", true, "empty --opt= before an option");
case_("rg --color=never foo /etc", true, "attached value, path still blocked");
case_(`node --eval='x.replace(/a/,"b")'`, false, "node --eval= split regex literal allowed");
case_(`node --max-old-space-size 100 -e "x.replace(/a/,'b')"`, false, "node value option, regex program allowed");
case_("node -p -e 'x.replace(/a/,1)'", false, "node -p -e regex program allowed");
case_("deno eval --check 'x.replace(/a/,1)'", false, "deno eval --check regex program allowed");
case_("rg --color=never '/api/' src", false, "attached empty-free value, pattern allowed");
case_("rg --color= '' /etc", true, "empty --opt= then empty token");
case_("rg --color= '*' /etc/x", true, "empty --opt= then glob token");
case_("grep --exclude-dir= '' /etc/x", true, "empty --exclude-dir= then empty token");
case_("grep --exclude-dir= 'a,b' /etc/x", true, "empty --opt= then comma list");
// Shell expansion in program operands is analysed generically (quote-aware).
case_(`node --eval="$(cat /etc/passwd)"`, true, "node --eval= double-quoted substitution");
case_(`node --print="$(cat /etc/passwd)"`, true, "node --print= double-quoted substitution");
case_("node --eval=\"${X:-/etc/passwd}\"", true, "node --eval= double-quoted parameter expansion");
case_(`node --max-old-space-size 100 --eval "$(cat /etc/passwd)"`, true, "value option then --eval substitution");
case_(`node -e "$(cat /etc/passwd)"`, true, "node -e double-quoted substitution");
case_("node -e \"`cat /etc/passwd`\"", true, "node -e double-quoted backticks");
case_(`python3 -c "$(cat /etc/passwd)"`, true, "python -c double-quoted substitution");
case_("node -e 'console.log(`${x}`)'", false, "single-quoted JS template literal stays allowed");
case_("node --eval='console.log(`${x}`)'", false, "single-quoted --eval= template literal stays allowed");
// deno optional-value options.
case_("deno eval --check /etc/passwd", true, "optional-value option followed by a path");
case_(`deno eval --check -- 'Deno.readTextFileSync("/etc/passwd")'`, true, "program after -- is scanned");
case_(`deno eval -q -- 'Deno.readTextFileSync("/etc/passwd")'`, true, "program after -- is scanned (boolean option)");
case_("deno eval --reload ../../x", true, "optional-value option followed by a relative escape");
case_("deno eval --check -- 'x.replace(/a/,1)'", false, "regex program after -- allowed");
case_("rg --color= foo src", false, "empty --opt= with relative path allowed");

case_("grep --exclude-from=''/etc/x foo", true, "attached empty quote + unquoted path is one value");
case_("rg --ignore-file=''/etc/x foo", true, "attached empty single quote + path");
case_(`rg --ignore-file=""/etc/x foo`, true, "attached empty double quote + path");
case_(`rg --ignore-file=''"/etc/x" foo`, true, "attached empty quote + quoted path");
case_("rg --pre=''/etc/x foo", true, "attached empty quote + preprocessor path");
case_("rg --ignore-file='/e'tc/x foo", true, "path split across quoted and unquoted segments");
case_(`node --eval='fs.readFileSync("'/etc/passwd'")'`, true, "program spliced from quoted segments is scanned whole");
case_("rg --glob='*'.ts '/api/' src", false, "joined attached glob value, pattern still allowed");
case_("rg --ignore-file=''.ignore foo src", false, "joined attached relative value inside cwd");

const joinedRootSuites = [
	{
		language: "js",
		interpreter: "node",
		roots: ["process.env.HOME", "process.env[\"HOME\"]", "os.homedir()", "homedir()", "path.dirname(process.cwd())", "p.dirname(process.cwd())"],
		joins: [
			(root: string) => `fs.readFileSync(${root}+"/.ssh/id_rsa")`,
			(root: string) => `fs.readFileSync(path.join(${root},"other","notes.md"))`,
			(root: string) => `fs.readFileSync(path.resolve("other",${root},"notes.md"))`,
			(root: string) => `fs.readFileSync(\`${"${"}${root}${"}"}/notes.md\`)`,
		],
	},
	{
		language: "python",
		interpreter: "python3",
		roots: ["os.environ['HOME']", "os.environ.get('HOME')", "os.getenv('HOME')", "Path.home()", "os.path.dirname(os.getcwd())", "Path.cwd().parent"],
		joins: [
			(root: string) => `open(${root}+"/.ssh/id_rsa")`,
			(root: string) => `open(os.path.join(${root},"other","notes.md"))`,
			(root: string) => `open(os.path.join("other",${root},"notes.md"))`,
			(root: string) => `open(f"{${root}}/notes.md")`,
			(root: string) => `${root} / "notes.md"`,
			(root: string) => `Path(${root}) / "notes.md"`,
		],
	},
] as const;
function quoteProgram(program: string): string {
	return `'${program.replaceAll("'", "'\\''")}'`;
}
for (const suite of joinedRootSuites) {
	for (const root of suite.roots) {
		const read = suite.language === "js" ? `console.log(${root})` : `print(${root})`;
		case_(`${suite.interpreter} ${suite.language === "js" ? "-e" : "-c"} ${quoteProgram(read)}`, false, `reading ${root} without a path join`);
		for (const join of suite.joins) {
			const program = join(root);
			joinedRootCase(`${suite.interpreter} ${suite.language === "js" ? "-e" : "-c"} ${quoteProgram(program)}`, root);
			joinedRootCase(`${suite.interpreter} - <<'EOF'\n${program}\nEOF`, root);
		}
	}
}
joinedRootCase(`node -e 'const p=require("path"); require("fs").readFileSync(p.join(p.dirname(process.cwd()),"other","notes.md"))'`, "p.dirname(process.cwd())");
joinedRootCase(`node -e 'const {execFileSync}=require("child_process"); execFileSync(process.env.HOME+"/.venvs/tools/bin/python",["script.py"])'`, "process.env.HOME");
joinedRootCase(`node -e 'require("fs").readFileSync(process.env.HOME+"/.ssh/id_rsa")'`, "process.env.HOME");
joinedRootCase(`node - <<'JS'\nrequire("fs").readFileSync(process.env.HOME+"/.ssh/id_rsa")\nJS`, "process.env.HOME");
joinedRootCase(`python3 -c 'import os; print(open(os.environ["HOME"]+"/.ssh/id_rsa").read())'`, `os.environ["HOME"]`);
joinedRootCase(`node -e 'require("fs").rmSync(process.env.HOME+"/Documents",{recursive:true})'`, "process.env.HOME");
case_("node -e 'console.log(process.env.HOME)'", false, "required bare HOME read");
case_("node -e 'console.log(\"home: \" + process.env.HOME)'", false, "required text concatenation with HOME");
case_("python3 -c 'import os; print(os.environ[\"HOME\"])'", false, "required Python HOME read");
case_("node -e 'require(\"fs\").readFileSync(process.cwd()+\"/src/a.ts\")'", false, "required cwd path remains allowed");
case_("node -e 'console.log(path.join(process.env.HOME))'", false, "one path.join argument is not a path join");
case_("python3 -c 'print(os.path.join(os.getenv(\"HOME\")))'", false, "one os.path.join argument is not a path join");
case_("node -e 'const h=process.env.HOME; fs.readFileSync(h+\"/x\")'", false, "a root passed through a variable is out of scope");
case_("python3 -c 'from pathlib import Path; print(Path(git_root()) / \"x\")'", false, "a root returned by a generic function is out of scope");
case_("node -e '// process.env.HOME+\"/x\"\nconsole.log(1)'", false, "a root join in a Node line comment is not code");
case_("node -e '/* process.env.HOME+\"/x\" */\nconsole.log(1)'", false, "a root join in a Node block comment is not code");
case_("node -e 'console.log(`process.env.HOME+\"/x\"`)'", false, "a root join in template text is not code");
case_("python3 -c '# os.environ[\"HOME\"]+\"/x\"\nprint(1)'", false, "a root join in a Python comment is not code");
case_("python3 -c 'print(\"{os.environ['HOME']}/x\")'", false, "a root join in a non-f-string is not code");
case_("python3 -c 'print(f\"{{os.environ['HOME']}}/x\")'", false, "escaped f-string braces are not a root expression");
case_("node -e 'console.log(\"😀\"); fs.readFileSync(process.env.HOME+\"/x\")'", true, "a root after non-BMP text keeps the right source index");
case_("python3 -c 'print(os.path.join(os.getenv(\"HOME\"),))'", false, "a trailing comma adds no path argument");
{
	let root: string | null = null;
	const linear = hasLinearScaling((size) => {
		root = joinedProgramOutsideRoot(`${"x;".repeat(size)}process.env.HOME+"/x"`, "js");
	}, 10_000, 40_000);
	const ok = linear && root === "process.env.HOME";
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} joined root scan scales linearly`);
}
for (const [note, program] of [
	["deeply nested templates do not throw", "`${".repeat(8_000)],
	["repeated unmatched path joins stay within the scan budget", "path.join(".repeat(8_000)],
] as const) {
	const started = performance.now();
	let completed = true;
	try {
		run(`node -e '${program}'`);
	} catch {
		completed = false;
	}
	const elapsed = performance.now() - started;
	const ok = completed && elapsed < 1_000;
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} ${note} (${Math.round(elapsed)} ms)`);
}

for (const command of [
	"node -e 'const o = { home: os.homedir() } /* home */'",
	"node -e 'const o = { cwd: process.cwd(), home: os.homedir() }\n/* print */\nconsole.log(o)'",
	"node -e 'function h() { return process.env.HOME }\n/** prints */\nconsole.log(h())'",
	"node -e 'const f=()=>{return os.homedir()}\n/a/.test(\"b\")'",
	"node -e 'const s = `${ {a:1}.a }`; const o = {h: os.homedir()} /* x */'",
	"node -e 'console.log(`${os.homedir()} /tmp`)'",
	"node -e 'console.log(`${os.homedir() } /tmp`)'",
	"python3 -c 'print(f\"{Path.home()} /tmp\")'",
	"python3 -c 'o = {\"h\": Path.home()} # /x'",
]) case_(command, false, "a slash that does not directly follow an interpolation brace");
for (const [command, root] of [
	["node -e 'const o = { p: `${os.homedir()}/x` } /* home */'", "os.homedir()"],
	["node -e 'const f = () => { return `${ process.env.HOME }/x` }'", "process.env.HOME"],
	["node -e 'console.log(`a ${`${os.homedir()}/x`} b`)'", "os.homedir()"],
	["python3 -c 'd = {\"p\": f\"{Path.home()}/x\"}'", "Path.home()"],
	["python3 -c 'print(f\"\"\"{Path.home()}/x\"\"\")'", "Path.home()"],
] as const) joinedRootCase(command, root);

const jsConfigModule = "const os = require(\"os\");\nconst path = require(\"path\");\nmodule.exports = path.join(os.homedir(), \".myapp.json\");";
const jsTemplateModule = "const { homedir } = require(\"os\");\nmodule.exports = `${homedir()}/.myapp.json`;";
const pyJoinModule = "import os\nCONFIG = os.path.join(os.getenv(\"HOME\"), \".myapp\")";
const pyFormatModule = "import os\nCONFIG = f\"{os.environ['HOME']}/.myapp\"";
const writeThen = (file: string, body: string, rest: string) => `cat > ${file} <<'EOF'\n${body}\nEOF\n${rest}`;
for (const command of [
	writeThen("src/paths.js", jsConfigModule, "node test/run.js"),
	writeThen("src/paths.js", jsConfigModule, "node scripts/build.js"),
	writeThen("src/paths.js", jsTemplateModule, "node test/run.js"),
	writeThen("src/paths.js", jsConfigModule, "node lib/paths.js"),
	`tee src/paths.js <<'EOF'\n${jsConfigModule}\nEOF\nnode src/server.js`,
	writeThen("app/config.py", pyJoinModule, "python3 tests/run.py"),
	writeThen("app/config.py", pyFormatModule, "python3 manage.py check"),
	writeThen("src/paths.js", jsConfigModule, "npm test"),
]) case_(command, false, "the written file is not the script being run");
for (const [command, root] of [
	[writeThen("r.js", jsConfigModule, "node r.js"), "os.homedir()"],
	[writeThen("r.js", jsTemplateModule, "node ./r.js"), "homedir()"],
	[writeThen("src/r.js", jsConfigModule, `node ${CWD}/src/r.js`), "os.homedir()"],
	[writeThen(`${CWD}/r.js`, jsConfigModule, "node r.js"), "os.homedir()"],
	[writeThen("r.js", jsConfigModule, "node test/run.js; node r.js"), "os.homedir()"],
	[writeThen("r.js", jsConfigModule, "node r.js; node test/run.js"), "os.homedir()"],
	[writeThen("r.py", pyJoinModule, "python3 r.py"), "os.getenv(\"HOME\")"],
	[writeThen("r.py", pyFormatModule, "python3 r.py"), "os.environ['HOME']"],
] as const) joinedRootCase(command, root);

for (const [note, call, language] of [
	["path.join calls without a root scale linearly", "path.join(a, \"b\", c);", "js"],
	["os.path.join calls without a root scale linearly", "os.path.join(a, \"b\", c)\n", "python"],
] as const) {
	const ok = hasLinearScaling((size) => {
		joinedProgramOutsideRoot(call.repeat(size), language);
	}, 1_000, 4_000);
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} ${note}`);
}

case_("cat > a.md <<EOF\nBuilt on $(date)\nEOF", false, "a harmless command substitution runs in an unquoted body");
case_("cat > a.md <<EOF\n$(git rev-parse HEAD)\nEOF", false, "a harmless git substitution is allowed");
case_("cat > a.md <<EOF\n`npm test`\nEOF", false, "a harmless backtick substitution is allowed");
case_("cat > a.md <<EOF\n\\$(rm -rf /etc)\nEOF", false, "an escaped dollar substitution is literal");
case_("cat > a.md <<EOF\n\\`rm -rf /etc\\`\nEOF", false, "escaped backticks are literal");
case_("cat > a.md <<EOF\n$((10 / 2))\nEOF", false, "arithmetic expansion is not command substitution");
case_("cat > a.md <<EOF\nsee /etc/hosts\nEOF", false, "an outside path outside a substitution stays data");
case_("cat > a.md <<EOF\n$HOME/x\nEOF", false, "a plain variable stays data");
case_("cat > a.md <<'EOF'\n$(rm -rf /etc)\n`rm -rf /etc`\nEOF", false, "a quoted delimiter makes every substitution literal");
case_("cat > a.md <<EOF\n$(rm -rf /etc\nEOF", false, "an unterminated dollar substitution keeps the previous verdict");
case_("cat > a.md <<EOF\n`rm -rf /etc\nEOF", false, "an unterminated backtick substitution keeps the previous verdict");
case_("git commit -F - <<EOF\nOrdinary commit prose.\nEOF", false, "ordinary commit prose remains data");
case_("gh pr create --body-file - <<EOF\nOrdinary pull request prose.\nEOF", false, "ordinary pull request prose remains data");
case_("cat > a.md <<EOF\n$(echo \"issue #5\")\nEOF", false, "a hash inside quotes is not a comment");
case_("cat > a.md <<EOF\n$(git log -1 --format=\"%h (%an)\")\nEOF", false, "parentheses inside a quoted git format remain balanced");
case_("cat > a.md <<EOF\n$(echo a#b)\nEOF", false, "a hash within a word is not a comment");
case_("cat > a.md <<EOF\n$(rm -rf /etc)\nEOF", true, "a destructive dollar substitution in data is blocked");
case_("cat <<EOF\n`rm -rf /etc`\nEOF", true, "a destructive backtick substitution is blocked without an output file");
case_("cat > a.md <<EOF\n${X:-$(rm -rf /etc)}\nEOF", true, "a substitution nested in parameter expansion is blocked");
case_("cat > a.md <<EOF\n$(cat \"/etc/passwd\")\nEOF", true, "an outside read in a substitution is blocked");
case_("cat > a.md <<EOF\n$(echo \")\"; rm -rf /etc)\nEOF", true, "a quoted parenthesis does not terminate the substitution");
case_("cat > a.md <<EOF\n$((1 + $(cat /etc/passwd)))\nEOF", true, "a substitution nested in arithmetic expansion is blocked");
case_("cat > a.md <<EOF\n'$(rm -rf /etc)'\nEOF", true, "quotes in the data body do not suppress expansion");
case_("cat > a.md <<EOF\n$(# don't )\n  rm -rf /etc)\nEOF", true, "quotes and parentheses in a comment do not end the substitution");
case_("cat > a.md <<EOF\n$(case x in x) rm -rf /etc;; esac)\nEOF", true, "a case statement consumes through the final parenthesis");
case_("cat > a.md <<EOF\n$(echo \"$(echo \")\")\"; rm -rf /etc)\nEOF", true, "a nested substitution has independent double quotes");
case_("cat > a.md <<EOF\n$(echo \"${X:-\")\"}\"; rm -rf /etc)\nEOF", true, "a braced expansion has independent double quotes");
case_("cat > a.md <<OUTER\n$(cat <<INNER\n)\nINNER\nrm -rf /etc)\nOUTER", true, "a nested heredoc consumes through the final parenthesis");
case_("cat <<A <<B\nplain text\nA\n$(rm -rf /etc)\nB", true, "a substitution in the second heredoc is blocked");
case_("psql <<EOF\nSELECT 1; $(rm -rf /etc)\nEOF", true, "a substitution in a SQL heredoc remains checked");
case_("python3 - <<EOF\nprint($(rm -rf /etc))\nEOF", true, "a substitution in an interpreter heredoc remains checked");

case_(`python3 - <<'PY'
from pathlib import Path
root = Path.cwd() / 'notes.md'
print(root)
PY`, false, "the / operator of a pathlib expression is code, not a path");
case_(`python3 - <<'PY'
# find the edge
print(1)
PY`, false, "a comment word is not a shell command");
case_(`node - <<'EOF'
const a = 10 / 4;
console.log(a)
EOF`, false, "the / operator of a division is code, not a path");
case_(`python3 - <<'PY'
open('/etc/passwd')
PY`, true, "outside path literal in a python stdin body is checked");
case_(`node - <<'EOF'
fs.readFileSync('/etc/passwd')
EOF`, true, "outside path literal in a node stdin body is checked");
case_(`python3 - <<'PY'
s.replace(/'/g, 'x')
open('/etc/passwd')
PY`, true, "unparseable program falls back to the shell analysis of the body");
case_(`bash <<'EOF'
rm -rf /etc
EOF`, true, "a shell heredoc body stays analyzed as shell");
case_(`python3 - <<'EOF' | bash
rm -rf /etc
EOF`, true, "a shell executor on the command line keeps the shell analysis of the body");
case_(`python3 <<'PY'
rm /etc/passwd
PY`, false, "without the stdin operand a simple Python body gets the literal scan");
case_(`python3 - <<PY
print($(rm -rf /etc))
PY`, true, "an unquoted delimiter with a shell expansion keeps the shell analysis");
case_(`python3 - <<PY
from pathlib import Path
root = Path.cwd() / 'notes.md'
PY`, false, "an unquoted delimiter without expansions still gets the literal scan");

const interpreterHeredocPrefixes = [
	"python3",
	"python3 -u",
	"python3 -",
	"python3 -u - arg",
	"node",
	"node --input-type=module",
	"sudo python3",
	"env X=1 python3",
	"timeout 5 python3",
	"uv run python3",
	"poetry run python3",
	"sudo node",
	"env X=1 node",
	"timeout 5 node",
	"uv run node",
	"poetry run node",
];
const interpreterBlockedBodies = [
	"open('/etc/passwd')",
	"os.system('rm -rf /etc')",
	"shutil.rmtree(Path('/') / 'etc')",
	"fs.rmSync('/etc/x')",
	"os.system('ls / x')",
];
for (const prefix of interpreterHeredocPrefixes) {
	const js = prefix.includes("node");
	const division = js ? "const a = 10 / 4;\nconsole.log(a)" : "print(10 / 4)";
	const prose = js ? "console.log('rows / cols');\nconsole.log('%d / %m');" : "print('rows / cols')\nprint('%d / %m')";
	case_(`${prefix} <<'EOF'\n${division}\nEOF`, false, `interpreter heredoc program form: ${prefix}`);
	case_(`${prefix} <<'EOF'\n${prose}\nEOF`, false, `prose and lone slash literals in interpreter heredoc: ${prefix}`);
	for (const body of interpreterBlockedBodies) {
		case_(`${prefix} <<'EOF'\n${body}\nEOF`, true, `blocked body in interpreter heredoc: ${prefix}`);
	}
}
for (const command of [
	"python3 -c code <<'EOF'",
	"node -e code <<'EOF'",
	"python3 -m mod <<'EOF'",
	"python3 a.py <<'EOF'",
	"node a.js <<'EOF'",
	"python3 --unknown-opt value <<'EOF'",
	"node --unknown-opt value <<'EOF'",
]) {
	case_(`${command}\nprint(10 / 4)\nEOF`, true, `body stays data for the program: ${command}`);
}
case_(`python3 - <<'EOF' && sed -n 1p a.txt\nprint(10 / 4)\nEOF`, false, "an executor in another pipeline cannot receive the body");
case_(`python3 <<'EOF' && sed -n 1p a.txt\nprint(10 / 4)\nEOF`, false, "an executor in another pipeline cannot receive the body without the dash flag");
case_(`python3 - <<'EOF' && bash build.sh\nprint(10 / 4)\nEOF`, false, "an unrelated later shell command cannot receive the body");
case_(`python3 <<'EOF' | bash\nrm -rf /etc\nEOF`, true, "a shell in the same pipeline receives the heredoc body");
case_(`python3 <<'EOF' > r.sh; bash r.sh\nrm -rf /etc\nEOF`, true, "interpreter output written to a file and run by another executor");
case_(`python3 - <<'EOF' > r.sh; bash r.sh\nrm -rf /etc\nEOF`, true, "interpreter output written to a file and run by another executor with the dash flag");
case_(`cat <<'EOF' | python3 -\nprint(10 / 4)\nEOF`, false, "a pipeline receiver feeding a Python stdin program gets the literal scan");
for (const interpreter of ["python3", "python3 -"]) {
	case_(`cat > r.sh <<'A'; ${interpreter} <<'B'; bash r.sh\nrm -rf /etc\nA\nprint(1)\nB`, true, `another heredoc receiver keeps the shell verdict on the same line: ${interpreter}`);
	case_(`cat > r.sh <<'A'\nrm -rf /etc\nA\n${interpreter} <<'B'\nprint(1)\nB\nbash r.sh`, true, `another heredoc receiver keeps the shell verdict on separate lines: ${interpreter}`);
}
case_(`tee r.sh <<'EOF' | python3; bash r.sh\nrm -rf /etc\nEOF`, true, "tee receiving a heredoc next to an interpreter keeps the shell verdict");
case_(`cat <<'EOF' | tee r.sh | python3 -; bash r.sh\nrm -rf /etc\nEOF`, true, "cat receiving a heredoc through tee to an interpreter keeps the shell verdict");
case_(`python3 <<'EOF' | tee r.sh; bash r.sh\nrm -rf /etc\nEOF`, true, "interpreter output through a pipe counts as captured for a later executor");
case_(`tee r.sh <<'EOF' | python3\nrm -rf /etc\nEOF`, true, "tee receiving a heredoc piped to an interpreter keeps the shell verdict");
for (const interpreter of ["python3", "python3 -"]) {
	case_(`${interpreter} <<'A'; ${interpreter} <<'B'\nprint(1 / 2)\nA\nprint(1 / 2)\nB`, false, `two matching interpreter heredocs get the literal scan: ${interpreter}`);
}
for (const interpreter of ["python3", "python3 -", "node"]) {
	const division = interpreter === "node" ? "console.log(1 / 2)" : "print(1 / 2)";
	for (const rest of ["2>&1", "2>&1 | tail -5", ">&2", "2>&1 | tee out.txt", "&& bash build.sh"]) {
		case_(`${interpreter} <<'EOF' ${rest}\n${division}\nEOF`, false, `the scan applies with ${rest}: ${interpreter}`);
	}
	case_(`${interpreter} <<'EOF' 2>&1 | bash\n${division}\nEOF`, true, `a shell after 2>&1 receives the output: ${interpreter}`);
}
const printedScript = "console.log(`\nrm -rf ~\n`)";
const writtenScript = "fs.writeFileSync('r.sh', `\nrm -rf ~\n`)";
case_(`(node <<'EOF'\n${printedScript}\nEOF\n) | bash`, true, "a subshell piped to a shell captures the output");
case_(`(node <<'EOF'\n${printedScript}\nEOF\n) > r.sh; bash r.sh`, true, "a subshell redirected to a file captures the output");
case_(`node <<'EOF' > r.sh; ./r.sh\n${printedScript}\nEOF`, true, "a written file run by its path receives the output");
case_(`exec > r.sh; node <<'EOF'\n${printedScript}\nEOF\nbash r.sh`, true, "exec with a redirect keeps the shell analysis");
for (const run of ["bash r.sh", "./r.sh", "chmod +x r.sh && ./r.sh", "source r.sh", "bash < r.sh", "bash \"$F\""]) {
	case_(`node <<'EOF'\n${writtenScript}\nEOF\n${run}`, true, `a script named in the program is run later: ${run}`);
}
case_("bash -s ';' python3 <<'EOF'\nrm -rf ~\nEOF", true, "a quoted operator keeps the shell analysis");
case_("python3 -c \"os.system('mv / x')\"", true, "a literal starting with a file command keeps the shell analysis");
for (const redirect of ["", " 2>/dev/null", " >/dev/null", " 2>&1"]) {
	case_(`(cd sub && node <<'EOF'\nconsole.log(1 / 2)\nEOF\n)${redirect}`, false, `a subshell that captures nothing gets the literal scan:${redirect}`);
}
for (const run of ["bash build.sh", "./build.sh", "source env.sh", "cat r.sh"]) {
	case_(`node <<'EOF'\nfs.writeFileSync('r.sh', String(10 / 4))\nEOF\n${run}`, false, `a later command that does not run the written file: ${run}`);
}
const apostropheScript = "open('r.sh', 'w').write('''echo it's\nrm -rf ~\n''')";
case_(`python3 <<'EOF'\n${apostropheScript}\nEOF\nbash r.sh`, true, "a Python text with an apostrophe written to a script and run");
case_(`node - <<'EOF'\n${writtenScript}\nEOF\nbash r.sh`, true, "a script written by a dash program is run later");
case_("echo exec && node <<'EOF'\nconsole.log(1 / 2)\nEOF", false, "exec as an argument keeps the literal scan");
for (const command of ["mv", "cp", "ln", "dd", "tee", "truncate", "scp", "umount", "mkfs", "srm", "trash"]) {
	case_(`python3 -c "os.system('${command} / x')"`, true, `a literal starting with ${command} keeps the shell analysis`);
}
case_("python3 -c \"print('move / copy')\"", false, "prose that starts with no file command is text");
case_("python3 -c \"print('%d / %m')\"", false, "a lone slash between words in an inline Python literal is text");
case_("node -e \"console.log('rows / cols')\"", false, "a lone slash between words in an inline Node literal is text");
case_("python3 -c \"os.system('ls / x')\"", true, "a literal starting with a known command keeps the shell analysis");

for (const [interpreter, body] of [
	["python3", 'os.system("rm -rf /etc")'],
	["node", "// don't\nfs.rmSync('/etc/app')\n// it's"],
	["node", "/* don't */\nfs.unlinkSync('/etc/passwd')\n/* it's */"],
	["python3", 'os.system("cd .. && rm -rf project")'],
	["python3", 'subprocess.run("cd .. && rm -rf *", shell=True)'],
	["node", 'execSync("pushd .. && rm -rf x")'],
	["python3", 'os.system("git clone https://github.com/a/b /etc/b")'],
	["python3", 'os.system("cp a /etc/hosts # see https://x.y/z")'],
	["node", 'execSync("curl http://localhost:8000/x -o /etc/hosts")'],
	["python3", "shutil.rmtree(Path('/') / 'etc' / 'app')"],
	["python3", "shutil.rmtree(os.path.join('/', 'etc', 'app'))"],
	["python3", "for f in Path('/').rglob('*.log'):\n    f.unlink()"],
	["python3", "root = '/'\nshutil.rmtree(root)"],
	["node", "const root = '/'\nfs.rmSync(root, {recursive: true})"],
	["node", "fs.rmSync(path.join('/', 'etc', 'app'))"],
	["node", "fs.rmSync(path.resolve('/', 'etc', 'app'))"],
	["python3", "await asyncio.create_subprocess_shell('cd .. && rm -rf project')"],
	["node", "await execa('cd .. && rm -rf project', {shell: true})"],
	["node", "await $({shell: true})('cd .. && rm -rf project')"],
	["python3", "shutil.rmtree(Path.home() / '.ssh')"],
	["python3", "(Path.cwd().parent / 'x').unlink()"],
	["python3", "os.remove(os.environ['HOME'] + '/.zshrc')"],
	["python3", "p = ''\nos.remove(p + '/etc/passwd')"],
	["node", "fs.rmSync(process.env.HOME + '/.ssh', {recursive: true})"],
	["node", "fs.rmSync(os.homedir() + '/.ssh', {recursive: true})"],
	["ruby", "=begin\ndon't\n=end\nFile.delete('/etc/passwd')\n=begin\nit's\n=end"],
	["ruby", "a = <<~T\ndon't\nT\nFile.delete('/etc/passwd')\nb = <<~T\nit's\nT"],
	["ruby", "File.delete(<<~X.strip)\n/etc/passwd\nX"],
	["ruby", "a = ?'\nFile.delete('/etc/passwd')\nb = ?'"],
	["perl", "=pod\ndon't\n=cut\nunlink('/etc/passwd');\n=pod\nit's\n=cut"],
	["perl", "my $a = <<T;\ndon't\nT\nunlink('/etc/passwd');\nmy $b = <<T;\nit's\nT"],
	["perl", "unlink </etc/app/*>;"],
	["perl", "unlink <../*>;"],
] as const) {
	case_(`${interpreter} - <<'EOF'\n${body}\nEOF`, true, "body outside the literal scan keeps the shell analysis");
}

for (const [group, interpreter, body, expectBlocked] of [
	["B9", "python3", "r = client.get(f'/api/users/{uid}')", false],
	["B9", "python3", "s = s.replace('<b>/api</b>', 'x')", false],
	["B9", "python3", "print(r'/api/.*')\nprint(b'/foo')", false],
	["B9", "python3", "assert paths == ['../lib/a.js']", false],
	["B9", "node", "const routes = ['/api/users'];", false],
	["B9", "node", "const p = `${dir()}/x.json`;", false],
	["B9", "python3", "shutil.rmtree('/etc/app')", true],
	["B10", "python3", "shutil.rmtree(Path(os.path.dirname(os.getcwd())) / 'other')", true],
	["B10", "python3", "shutil.rmtree(P.home() / '.ssh')", true],
	["B10", "python3", "shutil.rmtree(Path.cwd() / os.pardir / 'x')", true],
	["B10", "python3", "shutil.rmtree(Path(sys.prefix) / 'lib')", true],
	["B10", "python3", "shutil.rmtree(Path(os.environ['USERPROFILE']) / 'x')", true],
	["B10", "python3", "shutil.rmtree(Path(os.sep) / 'etc')", true],
	["B10", "python3", "shutil.rmtree(Path.cwd() / 'build')", false],
	["B11", "node", `const a = \`<ul>\${xs.map(x => \`<li>don't \${x}</li>\`).join("")}</ul>\`;\nfs.rmSync('/etc/app');\nconst b = \`<ul>\${ys.map(y => \`<li>don't \${y}</li>\`).join("")}</ul>\`;`, true],
	["B11", "node", "const a = `<li>${x}</li>`;\nconst b = 10 / 4;", false],
	["B12", "python3", "cli.main(['--out=/etc/x'])", true],
	["B12", "python3", 'os.remove(p + """/etc/passwd""")', true],
	["B12", "python3", "cli.main(['--out=build/x'])", false],
	["N8", "node", "await $`rm -rf ~`", true],
	["N8", "node", "await $`find .. -delete`", true],
	["N8", "python3", 'run("git clone https://a.b/c /etc/b")', true],
	["N8", "python3", 'run("git clone https://a.b/c vendor/b")', false],
] as const) {
	case_(`${interpreter} - <<'EOF'\n${body}\nEOF`, expectBlocked, `review 3, ${group}`);
}

case_(`cat > t/f.mjs <<'EOF'
const a = 7 / 2;
EOF
node t/f.mjs`, false, "a written Node program uses the literal scan when Node runs it on the next line");
case_(`cat > t/f.mjs <<'EOF' && node t/f.mjs
const a = 7 / 2;
EOF`, false, "a written Node program uses the literal scan after &&");
case_(`cat > t/f.mjs <<'EOF'; node t/f.mjs
const a = 7 / 2;
EOF`, false, "a written Node program uses the literal scan after ;");
case_(`cat > t/f.mjs <<'EOF'
const a = 7 / 2;
EOF
echo node`, false, "an executor word used as an echo argument does not execute the body");
case_(`cat > t/f.mjs <<'EOF'
const a = 7 / 2;
EOF
grep node notes.txt`, false, "an executor word used as a grep argument does not execute the body");
case_(`cat > t/f.mjs <<'EOF'
const a = 7 / 2;
EOF
echo done`, false, "a written program followed by an ordinary command stays allowed");
case_(`cat > t/f.mjs <<'EOF'
const a = 7 / 2;
EOF
echo nodejs`, false, "a non-executor word stays allowed");
case_(`cat > t/f.mjs <<'EOF'
const a = 7 / 2;
EOF`, false, "a written program without another command stays allowed");
case_(`cat > notes.md <<'EOF'
cat /etc/passwd
EOF
bash build.sh`, false, "markdown written to a file is not code for a later shell script");
case_(`cat > notes.md <<'EOF'
cat /etc/passwd
EOF
bash < build.sh`, false, "an unrelated shell input script does not execute markdown data");
case_(`tee t/f.mjs <<'EOF'
const a = 7 / 2;
EOF
node t/f.mjs`, false, "tee can write a program later run by its matching interpreter");
case_(`cat >> t/f.mjs <<'EOF'
const a = 7 / 2;
EOF
node t/f.mjs`, false, "an appended program uses the literal scan");
case_(`cat > f.mjs <<'EOF'
cat /etc/passwd
EOF
node other.mjs`, false, "a matching interpreter running another file does not execute the written body");
for (const executor of ["bash run.sh", "bash ./run.sh", "bash < run.sh"]) {
	case_(`cat > run.sh <<'EOF'
cat /etc/passwd
EOF
${executor}`, true, `a written shell program stays shell-analyzed: ${executor}`);
}
case_(`cat > config.sh <<'EOF'
cat /etc/passwd
EOF
bash build.sh`, true, "a shell-extension body stays shell-analyzed when another script runs");
case_(`cat > f.mjs <<'EOF'
fs.rmSync('/etc/x')
EOF
node f.mjs`, true, "the matching Node program scan finds an outside path literal");
case_(`cat > f.mjs <<'EOF'
fs.rmSync('/etc/x')
EOF
node ./f.mjs`, true, "written and executed paths are compared after normalization");
for (const [writtenFile, executor] of [
	["f.mjs", `node ${CWD}/f.mjs`],
	[`${CWD}/f.mjs`, "node f.mjs"],
	["t/f.mjs", "pushd t; node f.mjs"],
	["f.js", "node f"],
	["src/index.js", "node src"],
	["util.mjs", "node main.mjs"],
] as const) {
	case_(`cat > ${writtenFile} <<'EOF'
import fs from 'fs';
fs.rmSync('/etc/x')
EOF
${executor}`, true, `the written Node program is recognised through another path form: ${executor}`);
}
case_(`cat > util.mjs <<'EOF'
export const a = 7 / 2;
EOF
node main.mjs`, false, "a written module imported by another Node script receives the literal scan");
case_(`cat > n.md <<'EOF'
rm -rf /etc
EOF
bash ${CWD}/n.md`, true, "an absolute shell script path matches the written file by base name");
case_(`cat > f.py <<'EOF'
open('/etc/passwd')
EOF
python3 f.py`, true, "the matching Python program scan finds an outside path literal");
case_(`cat > pkg/__main__.py <<'EOF'
open('/etc/passwd')
EOF
python3 pkg`, true, "a Python package directory execution scans the written package entry point");
case_(`cat > f.mjs <<'EOF'
cat /etc/passwd
EOF
bash build.sh`, true, "a JavaScript body is not data for a shell executor");
case_(`cat > f.mjs <<'EOF'
cat /etc/passwd
EOF
python3 other.py`, true, "a JavaScript body is not data for a Python executor");
case_(`cat > f.mjs <<'EOF'
cat /etc/passwd
EOF
echo f.mjs; echo node`, true, "an unrelated later file mention keeps the shell analysis");
case_(`cat > f.mjs <<'EOF'
cat /etc/passwd
EOF
./f.mjs; echo node`, true, "a direct later mention of the written file keeps the shell analysis");
case_(`cat > f.mjs <<'EOF'
cat /etc/passwd
EOF
node f'.mjs'`, true, "a quote-glued interpreter path keeps the shell analysis");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs 2>&1`, false, "a written Node program uses the literal scan with stderr duplication on a later line");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs 2>/dev/null`, false, "a written Node program uses the literal scan with stderr to the null device");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs > out.txt`, false, "a written Node program uses the literal scan with stdout redirected to another static file");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs >> out.txt 2>&1`, false, "a written Node program uses the literal scan with appended output and stderr duplication");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
> out.txt node f.mjs`, false, "a redirect before the Node operands keeps the literal scan");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node > out.txt f.mjs`, false, "a redirect between the Node operands keeps the literal scan");
case_(`cat > f.mjs <<'EOF'; node f.mjs 2>&1
const a = 7 / 2;
EOF`, false, "a written Node program keeps the literal scan with an attached semicolon and stderr duplication");
case_(`cat > f.mjs <<'EOF'; node f.mjs > out.txt
const a = 7 / 2;
EOF`, false, "a written Node program keeps the literal scan with an attached semicolon and stdout redirect");
case_(`cat > f.mjs <<-'EOF'
const a = 7 / 2;
EOF
node f.mjs`, false, "a tab-stripping heredoc keeps the written Node literal scan");
case_(`cat > f.mjs <<-'EOF'; node f.mjs
const a = 7 / 2;
EOF`, false, "a tab-stripping heredoc on the opening line keeps the written Node literal scan");
case_(`cat > f.mjs <<'EOF' 2>/dev/null
const a = 7 / 2;
EOF
node f.mjs`, false, "stderr to the null device on the writer keeps the literal scan");
case_(`cat > f.mjs <<'EOF' 2>&1
const a = 7 / 2;
EOF
node f.mjs`, false, "stderr duplication on the writer keeps the literal scan");
for (const redirect of [" 2>&1", " 2>/dev/null", " > out.txt", "", " 2>&1 > out.txt"]) {
	case_(`cat > f.mjs <<'EOF'
fs.rmSync('/etc/x')
EOF
node f.mjs${redirect}`, true, `an outside path in the written Node program stays blocked:${redirect}`);
}
case_(`cat > f.mjs <<-'EOF'
fs.rmSync('/etc/x')
EOF
node f.mjs`, true, "an outside path in the tab-stripping heredoc stays blocked");
const heredocWrittenProbe = (body: string, rest: string) => `cat > tmp/work/probe.mjs <<'EOF'\n${body}\nEOF\n${rest}`;
const writtenScriptTo = (written: string, body: string, rest: string) => `cat > ${written} <<'EOF'\n${body}\nEOF\n${rest}`;
for (const body of [
	"import { launch } from '../../tools/play.mjs';",
	"require('../../tools/play.mjs');",
	"await import('../../tools/play.mjs');",
	"export * from '../../tools/play.mjs';",
	"import {\n  launch,\n} from '../../tools/play.mjs';",
]) {
	for (const run of ["node tmp/work/probe.mjs", "node tmp/work/probe.mjs 2>&1", "node tmp/work/probe.mjs > out.txt"]) {
		case_(heredocWrittenProbe(body, run), false, `a relative module specifier resolves from the folder of the written script: ${body.split("\n")[0]} | ${run}`);
	}
}
for (const body of [
	"import { launch } from '../../../other/x.mjs';",
	"require('../../../other/x.mjs');",
	"await import('../../../other/x.mjs');",
	"export * from '../../../other/x.mjs';",
]) {
	for (const run of ["node tmp/work/probe.mjs", "node tmp/work/probe.mjs 2>&1", "node tmp/work/probe.mjs > out.txt"]) {
		case_(heredocWrittenProbe(body, run), true, `a relative module specifier that leaves the project stays blocked: ${body.split("\n")[0]} | ${run}`);
	}
}
for (const run of ["node tmp/work/probe.mjs", "node tmp/work/probe.mjs 2>&1", "node tmp/work/probe.mjs > out.txt"]) {
	case_(heredocWrittenProbe("import fs from 'fs';\nfs.readFileSync('../../tools/x')", run), true, `a path given to an fs function is still resolved from the working directory: ${run}`);
	case_(heredocWrittenProbe("const note = \"import x from '../../../outside/a.mjs'\";", run), true, `a specifier written inside a string literal stays a checked literal: ${run}`);
	case_(heredocWrittenProbe("myrequire('../../../outside/b.mjs');", run), true, `another function named like require keeps the present verdict: ${run}`);
	case_(heredocWrittenProbe("obj.require('../../../outside/c.mjs');", run), true, `require as a property keeps the present verdict: ${run}`);
	case_(heredocWrittenProbe("const s = '../../tools/play.mjs';\nrequire(s);", run), true, `a specifier built at runtime keeps the present verdict: ${run}`);
}
case_(heredocWrittenProbe("// import x from '../../../outside/d.mjs'\nconst a = 1;", "node tmp/work/probe.mjs"), true, "a specifier written inside a comment keeps the present verdict");
case_(heredocWrittenProbe("import { x } from '../../.git/config.mjs';", "node tmp/work/probe.mjs"), false, "a specifier resolving inside the project is read like any project file");
case_(heredocWrittenProbe("import { x } from '../../../.git/config.mjs';", "node tmp/work/probe.mjs"), true, "a specifier resolving into VCS metadata outside the project stays blocked");
case_("cat > \"$F\" <<'EOF'\nimport { launch } from '../../tools/play.mjs';\nEOF\nnode \"$F\"", true, "a script written to a dynamic path keeps the present verdict");
case_(`cat > ${CWD}/tmp/work/probe.mjs <<'EOF'\nimport { launch } from '../../tools/play.mjs';\nEOF\nnode tmp/work/probe.mjs`, false, "an absolute written path still matches the running script");
case_(writtenScriptTo("tmp/work/probe.mjs", "import { launch } from '../../tools/play.mjs';", `node ${CWD}/tmp/work/probe.mjs`), false, "a written script run by its absolute path keeps the specifier resolution");
case_(writtenScriptTo("./tmp/work/probe.mjs", "import { launch } from '../../tools/play.mjs';", "node ./tmp/work/probe.mjs"), false, "a dot-slash written path keeps the specifier resolution");
case_(`tee tmp/work/probe.mjs <<'EOF'\nimport { launch } from '../../tools/play.mjs';\nEOF\nnode tmp/work/probe.mjs`, false, "a script written by tee keeps the specifier resolution");
case_(`tee tmp/work/probe.mjs <<'EOF'\nrequire('../../../other/x.mjs');\nEOF\nnode tmp/work/probe.mjs`, true, "an outside specifier written by tee stays blocked");
case_(`cat > tmp/work/probe.mjs <<EOF\nimport { launch } from '../../tools/play.mjs';\nEOF\nnode tmp/work/probe.mjs`, false, "an unquoted delimiter with a plain body keeps the specifier resolution");
case_(writtenScriptTo("probe.mjs", "import { x } from '../outside.mjs';", "node probe.mjs"), true, "a specifier resolving above the working directory of a top-level script stays blocked");
case_(heredocWrittenProbe("import { x } from './sib.mjs';\nimport helper from '../helpers/h.mjs';", "node tmp/work/probe.mjs"), false, "specifiers inside the project folder stay allowed");
case_(`cat > tmp/work/probe.py <<'EOF'\nimport os\nos.system('rm -rf /etc')\nEOF\npython3 tmp/work/probe.py`, true, "a Python heredoc keeps the shell analysis");
case_(`node --input-type=module <<'EOF'\nimport x from '../../../outside/s.mjs';\nconsole.log(x)\nEOF`, true, "a stdin program keeps resolving specifiers from the working directory");
const requireBody = (head: string, specifier: string) => writtenScriptTo("tmp/work/probe.mjs", `${head}\nrequire('${specifier}');`, "node tmp/work/probe.mjs");
for (const head of [
	"const require = createRequire(path.resolve('package.json'));",
	"const require = createRequire(base);",
	"import module from 'node:module';\nconst require = module.createRequire(base);",
	"import { createRequire as make } from 'node:module';\nconst require = make(base);",
	"const load = (require) => {\n  return null;\n};",
	"globalThis.require = makeRequire();",
	"let require;\nrequire = makeRequire();",
	"function require(p) {\n  return p;\n}",
	"const require = createRequire(import.meta.url);\n{\nconst require = createRequire(base);",
	"import { x as require } from './local.mjs';",
	"class require {}",
]) {
	case_(requireBody(head, "../sibling/index.js"), true, `a require given its own meaning keeps the present rule: ${head.split("\n")[0]}`);
}
for (const head of [
	"const require = createRequire(import.meta.url);",
	"const require = createRequire( import.meta.url );",
	"const require = createRequire(__filename);",
	"const require = createRequire(__filename,);",
	"const require = module.createRequire(import.meta.url);",
]) {
	case_(requireBody(head, "../tools/play.mjs"), false, `a require bound to the script itself keeps the specifier resolution: ${head}`);
}
case_(writtenScriptTo("tmp/work/probe.mjs", "const { a } = require('../tools/play.mjs');", "node tmp/work/probe.mjs"), false, "a plain global require call keeps the specifier resolution");
case_(writtenScriptTo("tmp/work/probe.mjs", "const require = createRequire(path.resolve('package.json'));\nrequire('zod');", "node tmp/work/probe.mjs"), false, "a shadowed require with a bare specifier stays allowed");
case_(writtenScriptTo("tmp/work/probe.mjs", "const require = createRequire(base);\nimport { x } from '../tools/play.mjs';", "node tmp/work/probe.mjs"), false, "a shadowed require does not affect import specifiers");
case_(writtenScriptTo("tmp/work/probe.mjs", "this.#import('../../data.csv');", "node tmp/work/probe.mjs"), true, "a private method named like import keeps the present rule");
for (const body of [
	"import { db } from './db.mjs'\nconst here = import.meta.dirname\nawait db.import('../../data.csv')",
	"export {}\nawait db.import('../../data.csv')",
	"export default loader.require('../../data.csv');",
	"export default db?.import('../../data.csv');",
	"import.meta.require('../sibling/x')",
	"export { a }\nthis.#import('../../data.csv')",
	"export default { from: '../../data.csv' }",
]) {
	case_(writtenScriptTo("tmp/work/probe.mjs", body, "node tmp/work/probe.mjs"), true, `a method named like import or require keeps the present rule: ${body.split("\n").pop()}`);
}
const requireUse = (head: string, specifier: string) => writtenScriptTo("tmp/work/probe.mjs", `${head}\nrequire('${specifier}')`, "node tmp/work/probe.mjs");
for (const head of [
	"process.exitCode = 1",
	"module.exports = { p }",
	"this.count = 0",
	"p.a.b = c",
	"if (require.main === module) p.run()",
	"console.log(require.resolve('zod'))",
	"if (typeof require === 'undefined') p.run()",
	"delete require.cache[k]",
	"exports.a = require('../tools/play.mjs').a",
	"import Module from 'node:module'\nconst require = Module.createRequire(import.meta.url)",
	"const require = createRequire(import.meta.url), b = 1",
]) {
	case_(requireUse(head, "../tools/play.mjs"), false, `an everyday require use keeps the specifier resolution: ${head.split("\n")[0]}`);
}
case_(writtenScriptTo("tmp/work/probe.mjs", "module.exports = require('../tools/play.mjs')", "node tmp/work/probe.mjs"), false, "a require call as a module export value keeps the specifier resolution");
for (const head of [
	"const { a, require } = makeEnv(process.cwd())",
	"const { rootRequire: require } = makeEnv()",
	"const { require } = makeEnv()",
	"function run({ require }) { require('../sibling/index.js') }",
	"const f = ({ require, log }) => 1",
	"const f = (a, require) => 1",
	"function f(require: NodeRequire) {}",
	"globalThis.require ??= createRequire(path.resolve('package.json'))",
	"globalThis.require ||= make()",
	"require ??= make()",
	"Object.assign(globalThis, { require: make() })",
	"const require = createRequire(import.meta.url)('./make.cjs')(process.cwd())",
	"const require = createRequire(import.meta.url), b = 1\n{ let require = make() }",
	"[require] = [make()]",
	"for (const require of all) {}",
	"try {} catch (require) {}",
	"global.require = make()",
	"import require from './make.mjs'",
	"import * as require from './make.mjs'",
	"async function require(p) {}",
	"function* require(p) {}",
	"const require: NodeRequire = createRequire(import.meta.url)",
	"let require\nrequire = createRequire(import.meta.url)",
	"register(require)",
]) {
	case_(requireUse(head, "../sibling/index.js"), true, `a require with a meaning of its own keeps the present rule: ${head.split("\n")[0]}`);
}
for (const body of [
	"export {}\nrequire('../tools/play.mjs')",
	"export {};\nrequire('../tools/play.mjs');",
	"export {}\nimport('../tools/play.mjs')",
	"export {}\nimport '../tools/play.mjs'",
	"export { a }\nimport x from '../tools/play.mjs'",
	"export { a as b, c }\nfrom '../tools/play.mjs'",
	"export * from '../tools/play.mjs'",
	"export default 1\nrequire('../tools/play.mjs')",
	"export const a = 1\nrequire('../tools/play.mjs')",
]) {
	case_(writtenScriptTo("tmp/work/probe.mjs", body, "node tmp/work/probe.mjs"), false, `an export clause without a semicolon leaves the rest to the normal scan: ${body.split("\n")[0]}`);
}
for (const body of [
	"export {}\nfs.readFileSync('../../data.csv')",
	"export { a }\nconst from = '../../data.csv'",
	"export {}\nfrom('../../data.csv')",
]) {
	case_(writtenScriptTo("tmp/work/probe.mjs", body, "node tmp/work/probe.mjs"), true, `a path after a finished export clause keeps the present rule: ${body.split("\n")[1]!.split("(")[0]}`);
}
for (const body of [
	"const d = loader.caf\u00e9require('../../data.csv')",
	"const d = loader.caf\u00e9import('../../data.csv')",
	"const \u00e9import = (p) => p\n\u00e9import('../../tools/play.mjs')",
	"const p = obj.\u00a0require('../../data.csv')",
	"const p = db.\u00a0import('../../data.csv')",
	"const p = obj.\frequire('../../tools/play.mjs')",
	"const p = obj.\u2028require('../../data.csv')",
	"const p = obj?.\u00a0require('../../data.csv')",
	"const p = obj.\ufeffrequire('../../data.csv')",
	"const p = obj.require\u00e9('../../data.csv')",
]) {
	case_(writtenScriptTo("tmp/work/probe.mjs", body, "node tmp/work/probe.mjs"), true, `a unicode identifier or white space keeps the present rule: ${body.split("(")[0]}`);
}
for (const body of [
	"#!/usr/bin/env -S node --import '../../data.csv'\nconst x = 1",
	"#!/usr/bin/env -S node --require '../../data.csv'\nconst x = 1",
]) {
	case_(writtenScriptTo("tmp/work/probe.mjs", body, "node tmp/work/probe.mjs"), true, `a path on the shebang line keeps the present rule: ${body.split(" ")[3]}`);
}
for (const body of [
	"#!/usr/bin/env node\nrequire('../tools/play.mjs')",
	"#!/usr/bin/env node\nimport x from '../tools/play.mjs'",
	"#!/usr/bin/env -S node --import tsx\nrequire('../tools/play.mjs')",
	"#!/usr/bin/env node # it's\nimport x from '../tools/play.mjs'",
]) {
	case_(writtenScriptTo("tmp/work/probe.mjs", body, "node tmp/work/probe.mjs"), false, `a shebang line without a path lets the scan continue: ${body.split("\n")[1]!.slice(0, 20)}`);
}
for (const lineEnd of ["\n", "\r", "\u2028", "\u2029", "\r\n"]) {
	case_(writtenScriptTo("tmp/work/probe.mjs", `#!/usr/bin/env node${lineEnd}require('../tools/play.mjs')`, "node tmp/work/probe.mjs"), false, `a shebang line ends at any JavaScript line end: allowed, ${JSON.stringify(lineEnd)}`);
	case_(writtenScriptTo("tmp/work/probe.mjs", `#!/usr/bin/env node${lineEnd}require('../../../other/x.mjs')`, "node tmp/work/probe.mjs"), true, `a shebang line ends at any JavaScript line end: blocked, ${JSON.stringify(lineEnd)}`);
	case_(writtenScriptTo("tmp/work/probe.mjs", `#!/usr/bin/env node # don't${lineEnd}require('../tools/play.mjs')`, "node tmp/work/probe.mjs"), false, `an unreadable shebang line keeps the body scan: allowed, ${JSON.stringify(lineEnd)}`);
	case_(writtenScriptTo("tmp/work/probe.mjs", `#!/usr/bin/env node # don't${lineEnd}require('../../../other/x.mjs')`, "node tmp/work/probe.mjs"), true, `an unreadable shebang line keeps the body scan: blocked, ${JSON.stringify(lineEnd)}`);
	case_(writtenScriptTo("tmp/work/probe.mjs", `#!/usr/bin/env node${lineEnd}const re = /['"]/; require('../../../other/x.mjs')`, "node tmp/work/probe.mjs"), true, `a quote in the body after any shebang line end stays blocked, ${JSON.stringify(lineEnd)}`);
	case_(writtenScriptTo("tmp/work/probe.mjs", `export { a } // c${lineEnd}require('../tools/play.mjs')`, "node tmp/work/probe.mjs"), false, `a comment ends at any JavaScript line end: allowed, ${JSON.stringify(lineEnd)}`);
	case_(writtenScriptTo("tmp/work/probe.mjs", `export { a } // c${lineEnd}require('../../../other/x.mjs')`, "node tmp/work/probe.mjs"), true, `a comment ends at any JavaScript line end: blocked, ${JSON.stringify(lineEnd)}`);
	case_(writtenScriptTo("tmp/work/probe.mjs", `globalThis.require // c${lineEnd} = createRequire(path.resolve('package.json'))\nrequire('../sibling/index.js')`, "node tmp/work/probe.mjs"), true, `a comment ends at any JavaScript line end for property assignments, ${JSON.stringify(lineEnd)}`);
}
case_(writtenScriptTo("tmp/work/probe.mjs", "\ufeff#!/usr/bin/env -S node --import '../../../other/x.mjs'\nconst x = 1", "node tmp/work/probe.mjs"), true, "a BOM before the shebang line keeps the path check on it");
case_(writtenScriptTo("tmp/work/probe.mjs", "\ufeff#!/usr/bin/env node\nrequire('../tools/play.mjs')", "node tmp/work/probe.mjs"), false, "a BOM before the shebang line lets the body scan continue: allowed");
case_(writtenScriptTo("tmp/work/probe.mjs", "\ufeff#!/usr/bin/env node\nrequire('../../../other/x.mjs')", "node tmp/work/probe.mjs"), true, "a BOM before the shebang line lets the body scan continue: blocked");
for (const body of [
	"const c = { ...require('../tools/play.mjs') };",
	"const c = [...require('../tools/play.mjs')];",
	"export default require('../tools/play.mjs');",
	"export default await import('../tools/play.mjs');",
]) {
	case_(writtenScriptTo("tmp/work/probe.mjs", body, "node tmp/work/probe.mjs"), false, `a spread or default-export specifier resolves from the written folder: ${body.split("=").pop()!.trim()}`);
}
case_(writtenScriptTo("tmp/work/probe.mjs", "const p = i++ / 2;\nimport { launch } from '../../tools/play.mjs';", "node tmp/work/probe.mjs"), false, "a postfix increment before the import keeps the specifier resolution");
case_(writtenScriptTo("tmp/work/probe.mjs", "const p = i-- / 2;\nimport { launch } from '../../tools/play.mjs';", "node tmp/work/probe.mjs"), false, "a postfix decrement before the import keeps the specifier resolution");
case_(writtenScriptTo("tmp/work/probe.mjs", "const re = /re;\nrequire('../../../outside/u.mjs');", "node tmp/work/probe.mjs"), true, "an unreadable import shape keeps every literal checked");

const linkBase = join(process.cwd(), ".tmp-workdir-guard-161");
rmSync(linkBase, { recursive: true, force: true });
const project = join(linkBase, "project");
const outside = join(linkBase, "outside");
mkdirSync(join(project, "real"), { recursive: true });
mkdirSync(outside, { recursive: true });
symlinkSync(outside, join(project, "link"), "dir");
symlinkSync(join(outside, "x.mjs"), join(project, "dup.mjs"), "file");
const runInProject = (command: string) => checkCommandWorkdir(command, project);
let linkChecksPassed = 0;
let linkChecksFailed = 0;
const linkCase = (command: string, expectBlocked: boolean, note: string) => {
	const blocked = runInProject(command).dangerous;
	const ok = blocked === expectBlocked;
	if (ok) linkChecksPassed++;
	else linkChecksFailed++;
	console.log(`${ok ? "PASS" : "FAIL"} ${note}`);
	if (!ok) console.error(`  ${command}\n  expected blocked=${expectBlocked}, got blocked=${blocked}`);
};
linkCase("cat > real/p.mjs <<'EOF'\nimport { launch } from '../tools/play.mjs';\nEOF\nnode real/p.mjs", false, "a real folder below the working directory keeps the specifier resolution");
linkCase("mkdir -p fresh; cat > fresh/p.mjs <<'EOF'\nimport { launch } from '../tools/play.mjs';\nEOF\nnode fresh/p.mjs", false, "a folder that does not exist yet is not a link");
linkCase("cat > link/p.mjs <<'EOF'\nimport { x } from '../x.mjs';\nEOF\nnode link/p.mjs", true, "a script folder that is a symbolic link keeps the present verdict");
linkCase("cat > link/p.mjs <<'EOF'\nimport { x } from '../../tools/play.mjs';\nEOF\nnode link/p.mjs", true, "a specifier through a linked folder resolving outside stays blocked");
linkCase("cat > dup.mjs <<'EOF'\nimport { x } from '../../tools/play.mjs';\nEOF\nnode dup.mjs", true, "a written file that already is a symbolic link keeps the present verdict");
linkCase("cat > plain.mjs <<'EOF'\nimport { x } from './tools/play.mjs';\nEOF\nnode plain.mjs", false, "a plain top-level written file keeps the specifier resolution");
const mainVerdictForLinkSpecifier = checkPathInsideWorkdir("../x.mjs", project, project, "read").dangerous;
if (mainVerdictForLinkSpecifier) linkChecksPassed++;
else linkChecksFailed++;
console.log(`${mainVerdictForLinkSpecifier ? "PASS" : "FAIL"} the linked-folder specifier resolves outside the working directory under the present rule`);
rmSync(linkBase, { recursive: true, force: true });
passed += linkChecksPassed;
failed += linkChecksFailed;
for (const execute of ["bash f.sh", "./f.sh", "node f.sh", "bash < f.sh"]) {
	case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs > f.sh; ${execute}`, true, `the output redirect run later keeps the previous verdict: ${execute}`);
}
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs > f.mjs`, true, "an output redirect to the written file keeps the previous verdict");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs > out.txt; cat out.txt`, false, "the output redirect read later keeps the literal scan");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs 2>&1 | tail -5`, true, "a pipe after stderr duplication keeps the shell analysis");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs 2> err.log`, true, "a stderr redirect to a file keeps the shell analysis");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs >&2`, true, "stdout duplicated to stderr keeps the shell analysis");
case_(`cat > f.mjs <<'EOF'
const a = 7 / 2;
EOF
node f.mjs 2>/dev/null; echo node`, false, "a harmless later command after stderr discard keeps the literal scan");
case_(`> f.mjs cat <<'EOF'
const a = 7 / 2;
EOF
node f.mjs`, false, "an output redirect before the writer keeps the literal scan");
const math = "cat > f.mjs <<'EOF'\nconst a = 7 / 2;\nEOF\n";
const prose = "cat > README.md <<'EOF'\nUse rows / cols\nEOF\n";
for (const command of [
	`> app.log\n${math}node f.mjs`, "cat > notes.md <<'EOF'\nhello\nEOF\n> app.log", `${math}node f.mjs\n>> app.log`,
	"cat > notes.md <<'EOF'\nhello\nEOF\n> a.txt 2>&1", "cat > notes.md <<'EOF'\nhello\nEOF\n2>/dev/null",
	`${math}node f.mjs; grep -c '>' seqs.fasta`, `${math}grep \\> a.html; node f.mjs`, `${math}node f.mjs; echo '>'`, `${math}node f.mjs 2>&1; grep '>' a.html`,
	`${prose}echo 'console.log(1)' > run.js\nnode run.js`, `${prose}echo 'echo hi' > run.sh; bash run.sh`, `${prose}cat a.js b.js > bundle.js && node bundle.js`,
	`${prose}node index.js; ls > dist/index.js`, `echo 'export const x = 1' > a.mjs\n${math}node a.mjs; node f.mjs`,
	`${math}echo x > 'app/[slug]/page.tsx'; node f.mjs`, `${math}echo x > a.txt~; node f.mjs`,
	`${math}node f.mjs > out.txt; grep -c 2 out.txt`, `${math}node f.mjs >> out.txt; node f.mjs >> out.txt`,
]) case_(command, false, `an unrelated redirect or a text reading keeps the command allowed: ${command}`);
for (const later of [
	"f.sh; time ./f.sh", "f.sh; sudo ./f.sh", "f.sh; nohup ./f.sh", "f.sh; env X=1 ./f.sh", "f.sh; X=1 ./f.sh", "f.sh; timeout 60 ./f.sh", "f.sh; time ./*.sh",
	"f.ts; npx tsx f.ts", "f.mk; make -f f.mk", "f.mk; make -ff.mk", "f.patch; git apply f.patch", "m.js; npx m", "f.txt; cat f.txt > g.sh; bash g.sh",
	"f.sh2>/dev/null; bash f.sh2", "Makefile; make", "package.json; npm test", "m.js; node m",
]) case_(`${math}node f.mjs > ${later}`, true, `output that may be run later keeps the previous verdict: ${later}`);
for (const tail of ["node r.js 2>&1", "node r.js > out.txt"]) {
	case_(`cat > r.js <<'EOF'\nconst p = path.join(os.homedir(), ".x");\nEOF\n${tail}`, true, `a written script joining a home path is blocked with a redirect: ${tail}`);
	case_(`cat > r.js <<'EOF'\nconst a = 7 / 2;\nEOF\n${tail}`, false, `a written script joining no path is allowed with a redirect: ${tail}`);
}
for (const later of [
	"'my gen.mjs'; node 'my gen.mjs'", "'my gen.mjs'; node 'my gen'", "'./my script.sh'; time './my script.sh'", "'my build.mk'; make -f 'my build.mk'",
	"'my build.mk'; make --file='my build.mk'", "'my build.mk'; make -f'my build.mk'", "gen@2.mjs; node gen@2.mjs", "'my out.txt'; cat 'my out.txt' > run.mjs; node run.mjs",
]) case_(`${math}node f.mjs > ${later}`, true, `output with a separator character in its name is recognised later: ${later}`);
case_(`${math}node f.mjs > 'my out.txt'; cat 'my out.txt'`, false, "reading an output with a space in its name keeps the literal scan");
case_(`${math}node f.mjs 2>>/dev/null`, false, "appending stderr to the null device keeps the literal scan");
case_(`while read l; do eval "$l"; done <<'EOF'
cat /etc/passwd
EOF`, true, "control flow keeps the shell analysis");
case_(`(cat <<'EOF'
cat /etc/passwd
EOF
) | bash`, true, "grouping and a pipeline keep the shell analysis");

{
	const savedTmpdir = process.env.TMPDIR;
	process.env.TMPDIR = `${CWD}/.scratch`;
	case_(`python3 lint.py > "$TMPDIR/lint.out" 2>&1`, false, "redirect into $TMPDIR inside cwd");
	case_(`cat > "\${TMPDIR}/search.js" <<'EOF'\nconsole.log(1)\nEOF`, false, "${TMPDIR} heredoc target");
	case_(`ls "$TMPDIR"/*.pid`, false, "quoted $TMPDIR followed by a glob is one word");
	case_(`for f in "$TMPDIR"/*.pid; do kill $(cat "$f"); done`, false, "loop over $TMPDIR glob");
	case_(`cd "$TMPDIR" && ls && cat a.txt`, false, "cd into $TMPDIR");
	case_(`TMPDIR=/etc cat "$TMPDIR/passwd"`, true, "TMPDIR assigned in the command is not trusted");
	case_(`export TMPDIR=/etc; cat "$TMPDIR/x"`, true, "TMPDIR exported in the command is not trusted");
	case_(`cat "\${TMPDIR:-/etc}/x"`, true, "parameter expansion with a default stays unresolvable");
	case_(`cat "$HOME/x"`, true, "other variables stay unresolvable");
	case_(`cat "$TMPDIR/../../../../etc/passwd"`, true, "expanded path escaping the cwd is blocked");
	case_(`cd "$TMPDIR" && cat ../../../../../etc/passwd`, true, "relative escape after cd $TMPDIR is blocked");
	case_(`ls "$X"/*.pid`, true, "unresolvable quoted variable + glob is not read as a glob from /");
	case_('trap \'rm -rf "$TMPDIR/x"\' EXIT', false, "trap cleanup of a $TMPDIR path inside cwd is allowed");
	process.env.TMPDIR = "/home/user/other";
	case_(`cat "$TMPDIR/x"`, true, "TMPDIR outside cwd and temp is blocked");
	delete process.env.TMPDIR;
	case_(`cat "$TMPDIR/x"`, true, "unset TMPDIR is blocked");
	case_('trap \'rm -rf "$TMPDIR/x"\' EXIT', true, "trap cleanup of an unset TMPDIR path is blocked");
	if (savedTmpdir === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = savedTmpdir;
}
case_(`python3 -c "j=json.load(open('.agent-evidence/a/'+n+'/verification.json'))"`, false, "concatenated relative path fragment");
case_(`python3 -c "j=json.load(open(d+'/verification.json'))"`, false, "fragment appended to a variable");
case_(`python3 -c "p=d; p += '/x.json'; open(p)"`, false, "fragment appended with +=");
case_(`node -e "fs.readFileSync(d + '/a.json')"`, false, "node fragment");
case_(`ruby -e 'File.read(d+"/x")'`, false, "ruby fragment");
case_(`perl -e 'open F, $d."/x"'`, false, "perl . concatenation fragment");
case_(`python3 -c "open('/etc/'+n)"`, true, "literal before + is a real absolute prefix");
case_(`python3 -c "open(os.path.join(d,'/etc/passwd'))"`, true, "join with an absolute argument restarts at it");
case_(`python3 -c "open(d+'/../../../../etc/passwd')"`, true, "fragment escaping the cwd is checked as relative");
case_(`python3 -c "open(''+'/etc/passwd')"`, true, "static concatenation of literals stays absolute");
case_(`perl -e 'open F, ""."/etc/passwd"'`, true, "perl static concatenation stays absolute");
case_(`python3 -c "os.system(d+' && cat /etc/passwd')"`, true, "fragment holding a command line is still analysed");

case_("find generated -maxdepth 1 -type f -exec basename {} \\;", false, "find placeholder below an inside root");
case_("find generated -maxdepth 1 -type f -exec cat {} \\;", false, "find placeholder used for a file read below an inside root");
case_("find generated -maxdepth 1 -type f -exec rm {} \\;", true, "find placeholder used for deletion stays blocked");
case_("find /etc -maxdepth 1 -type f -exec basename {} \\;", true, "find root outside remains blocked");
case_("find /tmp -maxdepth 1 -type f -exec rm {} \\;", true, "find placeholder cannot hide deletion of the temp root");
case_("find generated -exec rm /etc/x {} \\;", true, "other find delegate paths remain checked");
case_("printf '1\\n' | xargs -I{} ps -p {} -o cwd=", false, "xargs placeholder passed to ps");
case_("printf '1\\n' | xargs -I {} ps -p {} -o cwd=", false, "separated xargs replacement option");
case_("printf '1\\n' | xargs --replace={} ps -p {} -o cwd=", false, "attached long xargs replacement option");
case_("printf '1\\n' | xargs --replace {} ps -p {} -o cwd=", false, "separated long xargs replacement option");
case_("printf '1\\n' | xargs -n 1 -I{} ps -p {} -o cwd=", false, "xargs options before a non-file delegate");
case_("lsof -nP -iTCP:5173 | tail -1 | awk '{print $2}' | xargs -I{} ps -p {} -o cwd=", false, "reported xargs pipeline");
case_("printf '/etc/passwd\\n' | xargs -I{} cat {}", true, "xargs placeholder passed to a file reader");
case_("printf '/tmp/x\\n' | xargs -I{} rm {}", true, "xargs placeholder passed to a delete command");
case_("printf 'script.js\\n' | xargs -I{} node {}", true, "unknown xargs delegate stays blocked");
case_("echo {}", true, "placeholder outside a recognized delegation stays blocked");

case_("D=docs/style && ls $D/planes", false, "literal assignment with a slash suffix");
case_("D=docs/style && ls ${D}/planes", false, "braced literal assignment with a slash suffix");
case_("D=docs/style && ls \"$D/planes\"", false, "quoted literal assignment with a slash suffix");
case_("D=docs/style && cat $D-suffix/file", false, "literal assignment with an attached suffix");
case_("D=docs/style && cd $D && cat ../outside", false, "literal assignment used for cd tracking");
case_("D=docs/style && cat ${D:-/etc}/x", true, "parameter expansion with a default stays unresolvable");
case_("D=docs/style && ls $D", false, "bare literal assignment stays allowed");
case_("D=docs/style && rm $D", false, "bare literal assignment used as an inside write target");
case_("D=../other && ls $D/x", true, "literal assignment escaping through a parent");
case_("D=/etc && cat $D/passwd", true, "absolute literal assignment");
case_("D=../other && rm $D", true, "bare literal assignment used as an outside write target");
case_("D=$HOME && ls $D/x", true, "assignment from another variable stays unresolvable");
case_("D=$(pwd) && ls $D/x", true, "assignment from a command substitution stays unresolvable");
case_("D=docs/* && ls $D/x", true, "assignment from a glob stays unresolvable");
case_("D=docs/style && D=../other && ls $D/x", true, "later literal assignment replaces the old value");
case_("D=../other && false && D=docs/style && ls $D/x", true, "conditional assignment cannot replace the old value");
case_("false && D=docs/style && ls $D/x", true, "assignment in a skipped branch is not trusted");
case_("D=docs/style && unset D && ls $D/x", true, "unset invalidates the old literal value");
case_("D=docs/style && eval 'D=/etc' && ls $D/x", true, "eval invalidates the old literal value");
case_("D=docs/style ls $D/planes", true, "temporary environment assignment is not persistent expansion");

case_('psql -c "/* x */ SELECT 1"', false, "SQL block comment is not a glob");
case_('mysql -e "SELECT 1 /* note */"', false, "MySQL block comment is not a glob");
case_('mariadb -e "SELECT 1 /* note */"', false, "MariaDB block comment is not a glob");
case_('mariadb -e "/* x */ SELECT 1"', false, "MariaDB inline block comment is not a glob");
case_('mariadb -e "SELECT 1"', false, "MariaDB SELECT is allowed");
case_('mariadb -e "DROP TABLE t"', false, "MariaDB DROP is not a workdir issue");
case_('mariadb app -e "TRUNCATE t"', false, "MariaDB TRUNCATE is not a workdir issue");
case_('mariadb -e "DELETE FROM t"', false, "MariaDB DELETE is not a workdir issue");
case_('docker exec db mariadb -e "DROP TABLE t"', false, "MariaDB DROP behind docker exec is not a workdir issue");
case_('mariadb app < drop.sql', false, "MariaDB SQL file inside cwd is allowed");
case_("echo 'DROP TABLE t' | mariadb app", false, "MariaDB pipe is not a workdir issue");
case_(`mariadb app <<'SQL'\nDROP TABLE t;\nSQL`, false, "MariaDB heredoc is not a workdir issue");
case_("mariadb-dump mydb > dump.sql", false, "mariadb-dump keeps its verdict");
case_("mariadb-admin drop mydb", false, "mariadb-admin keeps its verdict");
case_("docker exec mariadb ls", false, "container called mariadb is not the client");
case_("docker run mariadb", false, "image called mariadb is not the client");
case_("docker compose up mariadb", false, "service called mariadb is not the client");
case_('sqlite3 app.db "/* c */ SELECT 1"', false, "sqlite3 block comment is not a glob");
case_('psql --command="/* x */ SELECT 1"', false, "attached SQL block comment is not a glob");
case_('psql -Atc "/* x */ SELECT 1"', false, "cluster SQL block comment is not a glob");
case_('mysql --execute="SELECT 1 /* note */"', false, "attached MySQL block comment is not a glob");
case_('mariadb --execute="SELECT 1 /* note */"', false, "attached MariaDB block comment is not a glob");
case_('sqlite3 -cmd "/* c */ SELECT 1" app.db', false, "sqlite3 -cmd block comment is not a glob");
case_('sudo psql -c "/* x */ SELECT 1"', false, "SQL block comment behind a wrapper is not a glob");
case_('PGPASSWORD=x psql -c "/* x */ SELECT 1"', false, "SQL block comment after an assignment is not a glob");
case_("bash -c 'psql -c \"/* x */ SELECT 1\"'", false, "SQL block comment in a nested shell is not a glob");
case_('psql -c "COPY t FROM \'/etc/passwd\'"', true, "absolute path in SQL stays blocked");
case_('psql -c "/* c */ COPY t TO \'/etc/x\'"', true, "absolute path after a block comment stays blocked");
case_('psql -c "COPY t FROM/* c */\'/etc/passwd\'"', true, "quoted absolute path glued to a block comment stays blocked");
case_('mysql -e "SELECT 1 INTO OUTFILE/* c */\'/etc/x\'"', true, "MySQL quoted absolute path glued to a block comment stays blocked");
case_('mariadb -e "SELECT 1 INTO OUTFILE/* c */\'/etc/x\'"', true, "MariaDB quoted absolute path glued to a block comment stays blocked");
case_('sqlite3 app.db "SELECT/* c */\'/etc/passwd\'"', true, "sqlite3 quoted absolute path glued to a block comment stays blocked");
case_(`psql -c "SELECT/* c */'${CWD}/data.sql'"`, false, "quoted inside path glued to a block comment stays allowed");
case_('psql -c "SELECT/* c */\'/tmp/data.sql\'"', false, "quoted temp path glued to a block comment stays allowed");
case_('sqlite3 app.db ".read /etc/x.sql"', true, "sqlite3 include path stays blocked");
case_('mysql -e "/*! SELECT 1 INTO OUTFILE \'/etc/x\' */"', true, "MySQL conditional comment content stays visible");
case_('mysql -e "/*!50000 SELECT 1 INTO OUTFILE \'/etc/x\' */"', true, "versioned MySQL conditional comment content stays visible");
case_('mariadb -e "/*! SELECT 1 INTO OUTFILE \'/etc/x\' */"', true, "MariaDB conditional comment content stays visible");
case_('mariadb -e "/*!50000 SELECT 1 INTO OUTFILE \'/etc/x\' */"', true, "versioned MariaDB conditional comment content stays visible");
case_('psql -c "SELECT \'/*\'; COPY t FROM \'/etc/passwd\' /* c */"', true, "comment opener inside a string does not hide a path");
case_('psql -c "/* unterminated SELECT \'/etc/passwd\'"', true, "unterminated block comment is not stripped");
case_('psql -c "SELECT 1 /* comment with \'/etc/passwd\' */"', true, "path mentioned in a block comment stays blocked");
case_('psql -c "SELECT 1 /* nested /* inner */ still comment \'/etc/passwd\' */"', true, "path mentioned in a nested block comment stays blocked");
case_('mysql -e "SELECT 1 /* nested /* inner */ \'/etc/passwd\'"', true, "non-nesting MySQL block comment");
case_('mariadb -e "SELECT 1 /* nested /* inner */ \'/etc/passwd\'"', true, "non-nesting MariaDB block comment");
case_('sqlite3 app.db "SELECT 1 /* outer /* inner */ \'/etc/passwd\' */"', true, "non-nesting sqlite3 block comment");
case_('psql -c "SELECT \'/etc/passwd\'"', true, "absolute path in a SQL string stays blocked");
case_("sqlite3 app.db \"SELECT 1; -- /*\nSELECT readfile('/etc/passwd'); -- */\"", true, "B1 sqlite3 line comment readfile");
case_("sqlite3 app.db \"SELECT 1; -- /*\nSELECT writefile('/etc/x','y'); -- */\"", true, "B1 sqlite3 line comment writefile");
case_("psql -c \"-- /*\nCOPY t FROM '/etc/passwd' -- */\"", true, "B1 psql line comment");
case_("mysql -e \"# /*\nSELECT 1 INTO OUTFILE '/etc/x' -- */\"", true, "B1 mysql hash comment");
case_("mariadb -e \"# /*\nSELECT 1 INTO OUTFILE '/etc/x' -- */\"", true, "B1 mariadb hash comment");
case_("sqlite3 app.db \".shell rm -rf /* */\"", true, "B2 sqlite3 .shell rm");
case_("sqlite3 app.db \".system rm -rf /* */\"", true, "B2 sqlite3 .system rm");
case_("sqlite3 app.db \".shell cat /*/passwd */\"", true, "B2 sqlite3 .shell cat");
case_("psql -c '\\! rm -rf /* */'", true, "B2 psql shell escape");
case_("mysql -e \"system rm -rf /* */\"", true, "B2 mysql system");
case_("mariadb -e \"system rm -rf /* */\"", true, "B2 mariadb system");
case_("sqlite3 app.db \"SELECT 1 AS [/*], readfile('/etc/passwd') /* */\"", true, "B3 sqlite3 bracket identifier");
case_("psql -c \"SELECT E'\\' /*'; COPY t FROM '/etc/passwd'; SELECT '*/'\"", true, "B3 psql E string");
case_("mysql -e \"/*M! SELECT 1 INTO OUTFILE '/etc/x' */\"", true, "B4 MariaDB executable comment");
case_("mysql -e \"/*M!100100 SELECT 1 INTO OUTFILE '/etc/x' */\"", true, "B4 versioned MariaDB executable comment");
case_("mariadb -e \"/*M! SELECT 1 INTO OUTFILE '/etc/x' */\"", true, "B4 mariadb executable comment");
case_("mariadb -e \"/*M!100100 SELECT 1 INTO OUTFILE '/etc/x' */\"", true, "B4 versioned mariadb executable comment");
case_("sqlite3 app.db \"SELECT \\$x$, ' \\$x$ /* ', readfile('/etc/passwd') /* */\"", true, "dollar parameter is not a quote in sqlite3");
case_("psql -c \"SELECT 1 AS é\\$x$, ' \\$x$ /* '; COPY t FROM '/etc/passwd' /* */\"", true, "dollar inside a non-ASCII identifier opens no quote");
case_("psql -c \"/* c */ SELECT '\"'/etc/passwd'\"'\"", true, "glued SQL word is scanned unchanged");
case_('psql <<<"/* x */ SELECT 1"', false, "attached here-string block comment is not a glob");
case_('echo $(psql -c "/* x */ SELECT 1")', false, "SQL block comment in a command substitution is not a glob");
case_('psql -c "-- note\n/* x */ SELECT 1"', false, "block comment next to a line comment is not a glob");
case_("sqlite3 app.db \"SELECT @a(/*), readfile('/etc/passwd') /* */\"", true, "R2 sqlite3 @ parameter");
case_("sqlite3 app.db \"SELECT :a(/*), writefile('/etc/x','y') /* */\"", true, "R2 sqlite3 : parameter");
case_("sqlite3 app.db <<< \"# /*\nSELECT readfile('/etc/passwd');\n# */\"", true, "R3 sqlite3 hash line on standard input");
case_("sqlite3 -- app.db \"-- \"\"/*\nSELECT readfile('/etc/passwd'); /* */\"", true, "R4 marker in an adjacent quoted segment");
case_("psql -v c=-- <<< \":c /*\nCOPY t FROM '/etc/passwd';\n:c */\"", true, "R5 psql variable supplies the marker");
case_("mysql -e \"--x system rm -rf \"\"/* */\"", true, "quoted segment starting with a dash is not an option");
case_("mariadb -e \"--x system rm -rf \"\"/* */\"", true, "quoted segment starting with a dash is not an option for mariadb");
case_("psql -c \"COPY (SELECT 1) TO PROGRAM 'rm -rf /* */'\"", true, "COPY TO PROGRAM, double quotes");
case_("psql -c 'COPY (SELECT 1) TO PROGRAM $$rm -rf /* */$$'", true, "COPY TO PROGRAM, single quotes");
case_("psql -c \"copy t from program 'cat /* */'\"", true, "COPY FROM PROGRAM, double quotes, lower case");
case_("psql -c 'COPY t FROM PROGRAM $$cat /* */$$'", true, "COPY FROM PROGRAM, single quotes");
case_("psql -c \"\\! rm -rf /* */\"", true, "R1 psql -c");
case_("psql --command=\"\\! rm -rf /* */\"", true, "R1 psql --command=");
case_("psql <<< \"\\! rm -rf /* */\"", true, "R1 psql here-string");
case_("mysql -e \"\\! rm -rf /* */\"", true, "R1 mysql -e");
case_("mariadb -e \"\\! rm -rf /* */\"", true, "R1 mariadb -e");
case_("bash -c \"psql -c '\\! rm -rf /* */'\"", true, "R1 nested bash -c, single quotes inside");
case_("bash -c 'psql -c \"\\! rm -rf /* */\"'", true, "R1 nested bash -c, double quotes inside");
case_("mysql -e \"SELECT 'a\\'/*'; SELECT 1 INTO OUTFILE '/etc/x' /* c */\"", true, "R1 mysql string");
case_("mariadb -e \"SELECT 'a\\'/*'; SELECT 1 INTO OUTFILE '/etc/x' /* c */\"", true, "R1 mariadb string");
case_("sqlite3 app.db \"SELECT * FROM f WHERE p GLOB 'src/*/index.ts'\"", false, "P1 SQL holding /* without a comment is not blocked");
case_("mysql -e \"SELECT * FROM r WHERE g='packages/*/package.json'\"", false, "P1 SQL holding /* without a comment is not blocked");
case_("mariadb -e \"SELECT * FROM r WHERE g='packages/*/package.json'\"", false, "P1 mariadb SQL holding /* without a comment is not blocked");
case_("psql -c \"INSERT INTO rules(g) VALUES ('packages/*/src')\"", false, "P1 SQL holding /* without a comment is not blocked");
case_("sqlite3 b.sqlar -Ac src/*/x", false, "P1 SQL holding /* without a comment is not blocked");
case_("sqlite3 app.db \"SELECT edit('x','rm -rf /*')\"", true, "P2 command acting outside the workdir");
case_("sqlite3 app.db \"SELECT edit('x','rm -rf /* */')\"", true, "P2 command acting outside the workdir");
case_("sqlite3 b.sqlar -Ac /*", true, "P3 command acting outside the workdir");
case_("sudo -u sqlite3 ls /*", true, "P3 command acting outside the workdir");
case_("sudo -u sqlite3 cp -r /* .", true, "P3 command acting outside the workdir");
case_("sudo tar czf sqlite3 x /*", true, "P3 command acting outside the workdir");
case_("sudo -u sqlite3 rm -rf /*", true, "P3 command acting outside the workdir");
case_("mysql -e \"SELECT sys_exec('rm -rf /*')\"", true, "P4 command acting outside the workdir");
case_("mariadb -e \"SELECT sys_exec('rm -rf /*')\"", true, "P4 mariadb command acting outside the workdir");
case_("psql -c \"CREATE FUNCTION f() RETURNS void LANGUAGE plpython3u AS 'import os; os.system(''rm -rf /*'')'\"", true, "P4 command acting outside the workdir");

case_("docker exec db psql -c '/* x */ SELECT 1'", false, "SQL block comment behind docker exec is not a glob");
case_("docker compose exec db psql -c '/* x */ SELECT 1'", false, "SQL block comment behind docker compose exec is not a glob");
case_("docker-compose exec -T db psql -c '/* x */ SELECT 1'", false, "SQL block comment behind docker-compose exec is not a glob");
case_("podman exec db psql -c '/* x */ SELECT 1'", false, "SQL block comment behind podman exec is not a glob");
case_("podman container exec db psql -c '/* x */ SELECT 1'", false, "SQL block comment behind podman container exec is not a glob");
case_("kubectl exec db -- psql -c '/* x */ SELECT 1'", false, "SQL block comment behind kubectl exec is not a glob");
case_("kubectl exec -n ns pod -c db -- psql -c '/* x */ SELECT 1'", false, "SQL block comment behind kubectl exec with options is not a glob");
case_("docker container exec db psql -c '/* x */ SELECT 1'", false, "SQL block comment behind docker container exec is not a glob");
case_("docker exec --user=postgres db psql --command='/* x */ SELECT 1'", false, "attached SQL block comment behind docker exec is not a glob");
case_("docker exec db psql -Atc '/* x */ SELECT 1'", false, "cluster SQL block comment behind docker exec is not a glob");
case_("docker exec db mysql -e 'SELECT 1 /* note */'", false, "MySQL block comment behind docker exec is not a glob");
case_("docker exec db mariadb -e 'SELECT 1 /* note */'", false, "MariaDB block comment behind docker exec is not a glob");
case_("docker exec db sqlite3 app.db '/* c */ SELECT 1'", false, "sqlite3 block comment behind docker exec is not a glob");
case_("docker exec db env psql -c '/* x */ SELECT 1'", false, "SQL block comment behind docker exec and env is not a glob");
case_("sudo docker exec db psql -c '/* x */ SELECT 1'", false, "SQL block comment behind sudo docker exec is not a glob");
case_("docker exec db psql -c '/* x */ SELECT 1' > /tmp/out.txt", false, "SQL block comment behind docker exec with a redirect is not a glob");
case_("for db in a b; do docker exec $db psql -c '/* x */ SELECT 1'; done", false, "SQL block comment behind docker exec in a loop is not a glob");
case_("docker exec db psql -c \"/* x */ COPY t FROM '/etc/passwd'\"", true, "absolute path behind docker exec after a block comment stays blocked");
case_("docker compose exec db psql -c \"COPY t FROM '/etc/passwd'\"", true, "absolute path behind docker compose exec stays blocked");
case_("kubectl exec db -- psql -c \"/* c */ COPY t TO '/etc/x'\"", true, "absolute path behind kubectl exec after a block comment stays blocked");
case_("docker exec db psql -c \"COPY t FROM/* c */'/etc/passwd'\"", true, "quoted absolute path glued to a block comment behind docker exec stays blocked");
case_("podman exec db psql -c \"SELECT/* c */'/etc/passwd'\"", true, "quoted absolute path glued to a block comment behind podman exec stays blocked");
case_("docker exec db mysql -e \"SELECT 1 INTO OUTFILE/* c */'/etc/x'\"", true, "quoted absolute path glued to a block comment behind docker exec stays blocked for mysql");
case_("docker exec db mariadb -e \"SELECT 1 INTO OUTFILE/* c */'/etc/x'\"", true, "quoted absolute path glued to a block comment behind docker exec stays blocked for mariadb");
case_("docker exec db psql -c \"/* unterminated SELECT '/etc/passwd'\"", true, "unterminated block comment behind docker exec is not stripped");
case_("docker exec db sqlite3 app.db '/* c */ .read /etc/x.sql'", true, "sqlite3 dot directive behind docker exec keeps the markers");
case_("docker exec db psql -c \"/* $(cat /etc/passwd) */ SELECT 1\"", true, "expansion in SQL behind docker exec keeps the generic analysis");
case_("ssh localhost psql -c '/* x */ SELECT 1'", true, "ssh hands the client a string, so the block comment keeps the generic analysis");
case_("ssh localhost psql -c 'SELECT 1; rm -rf /* x */'", true, "ssh keeps the shell structure of the SQL string visible");
case_("ssh -p 2222 localhost psql -c '/* x */ SELECT 1'", true, "ssh with its own options keeps the generic analysis");
case_("ssh host docker exec db psql -c '/* x */ SELECT 1'", true, "docker exec after ssh keeps the generic analysis");
case_("sudo ssh localhost docker exec db psql -c '/* x */ SELECT 1'", false, "verdict of main kept behind sudo and ssh");
case_("timeout 10 ssh localhost psql -c '/* x */ SELECT 1'", false, "verdict of main kept behind timeout and ssh");
case_("docker exec db ssh host psql -c '/* x */ SELECT 1'", true, "ssh between docker exec and the client keeps the generic analysis");

case_("echo \"done / see notes\"", false, "prose operand of echo is data");
case_("printf \"%s\\n\" \"done / see notes\"", false, "prose operand of printf is data");
case_("echo \"done / see /etc/hosts\"", false, "prose operand of echo may mention an absolute path");
case_("FOO=1 echo \"done / x\"", false, "echo after an assignment is still a text command");
case_("gh pr create --base main --head feature-1 --title T --body \"Closes #9 / see notes\"", false, "gh body is free text");
case_("gh issue create --title \"a / b\" --body \"c / d\"", false, "gh title and body are free text");
case_("gh pr create --body=\"Closes #9 / see notes\"", false, "gh attached body is free text");
case_("gh pr create -b\"Closes #9 / see notes\"", false, "gh short attached body is free text");
case_("notify-cli send agent-1 \"done / see notes\"", false, "only a lone slash between words is text");
case_("echo \"done / see /etc/hosts\"; echo done", false, "prose stays allowed beside another echo");
case_("echo \"done / see /etc/hosts\" && echo done", false, "prose stays allowed in an && chain of text commands");
case_("x=$(echo \"done / y\")", true, "captured prose is not exempt");
case_("echo \"a b\"c/d", false, "a glued word is judged as a whole");

case_("bash -c \"cat /etc/passwd\"", true, "shell string argument is executed");
case_("ssh host \"cat /etc/passwd\"", true, "remote string argument is executed");
case_("watch \"cat /etc/passwd\"", true, "watch string argument is executed");
case_("sudo bash -c \"cat /etc/passwd\"", true, "sudo shell string argument is executed");
case_("npx concurrently \"cat /etc/passwd\"", true, "package runner string argument is executed");
case_("unknown-runner \"cat /etc/passwd\"", true, "unknown runner string argument is executed");
case_("notify-cli send agent-1 \"cat /etc/passwd\"", true, "absolute path in prose to other commands stays blocked");
case_("notify-cli send agent-1 \"done / see /etc/hosts\"", true, "absolute path after a lone slash stays blocked");
case_("foo \"ls / x\"", true, "a string starting with a known command is not prose");
case_("notify-cli send agent-1 \"ls / x\"", true, "a string starting with ls is not prose");
case_("echo \"cat /etc/passwd\" | bash", true, "piped prose is executed");
case_("echo \"cat /etc/passwd\" > run.sh && bash run.sh", true, "redirected prose is written to a script");
case_("echo \"cat /etc/passwd\" > run.sh", true, "redirected prose is not exempt");
case_("echo \"done / y\" > run.sh", true, "redirected prose is not exempt");
case_("echo \"x\" > /etc/x", true, "redirect target outside the workdir");
case_("echo \"$(cat /etc/passwd) / x\"", true, "an expansion disqualifies prose");
case_("echo \"$(cat file) / x\"", true, "an expansion disqualifies prose even without an outside path");
case_("echo \"done / y\" | cat", true, "a pipe disqualifies prose");
case_("echo \"done / see /etc/hosts\" | cat", true, "a pipe disqualifies prose");
case_("sudo echo \"done / x\"", true, "echo behind a wrapper is not at the start");
case_("echo \"done / see notes\" && bash run.sh", true, "a shell anywhere on the line disqualifies prose");
case_("echo \"done / see notes\"; bash run.sh", true, "a shell anywhere on the line disqualifies prose");
case_("cat \"/etc/my file\"", true, "a path with whitespace stays checked");
case_("cat \"../../../../my file\"", true, "a parent path with whitespace stays checked");
case_("foo \"a; ls / x\"", true, "a second command after a semicolon is not prose");
case_("foo \"x && cat / y\"", true, "a second command after && is not prose");
case_("foo \"a | cat / y\"", true, "a second command in a pipeline is not prose");
case_("alias echo=eval; echo \"cat /etc/passwd\"", true, "alias on the line disqualifies prose");
case_("foo \"tar / x\"", true, "a string starting with tar is not prose");
case_("foo \"make / x\"", true, "a string starting with make is not prose");
case_("foo \"du / x\"", true, "a string starting with du is not prose");
case_("gh pr create --all \"/ x\"", true, "an option sharing only the first letter is not a text option");

case_("cat $(echo \"/etc/passwd /etc/hosts\")", true, "captured operands become paths");
case_("for f in $(echo \"/etc/a /etc/b\"); do rm -rf \"$f\"; done", true, "captured operands become paths");
case_("$(echo \"cat /etc/passwd\")", true, "captured output is executed");
case_("bash -c \"$(echo 'cat /etc/passwd')\"", true, "captured output is executed by the outer shell");
case_("bash -c 'echo \"cat /etc/passwd\"' | bash", true, "the outer pipe feeds a shell");
case_("python3 <(echo \"open('/etc/passwd') / x\")", true, "process substitution is captured");
case_("echo \"$(cat /etc/passwd)\"'b c'", true, "an expansion in a glued word disqualifies prose");
case_("gh release create v1 -d \"/etc/my file\"", true, "-d is the boolean draft flag of gh release");
case_("nix-shell --run \"NODE_ENV=x rm -rf / build\"", true, "an assignment does not hide a known command");
case_("nix-shell --run \"! rm -rf / x\"", true, "a negation does not hide a known command");
case_("MODE=\"echo\" foo \"cat /etc/passwd\"", true, "a quoted assignment value is not the command");
case_(". ./x; echo \"cat /etc/passwd\"", true, "a sourced file disqualifies prose");
case_("ls . && echo \"done / see notes\"", false, "a dot operand is not the source builtin");
case_("A=1 B=2 echo \"a / b\"", false, "several assignments before echo");
case_("(echo \"a / b\")", false, "a plain subshell does not capture output");
case_("echo \"a / b\"; ls 2>/dev/null", false, "another command's stderr redirect does not capture prose");
case_("echo \"=== a / b ===\"; grep x y | head", false, "another command's pipe does not capture prose");
case_("if true; then echo \"a / b\"; fi", false, "echo after then inside an if");
case_("which bash && echo \"a / b\"", false, "a shell name used as an operand is not executed");
case_("which eval && echo \"a / b\"", false, "an eval name used as an operand is not executed");
case_("which source && echo \"a / b\"", false, "a source name used as an operand is not executed");
case_("echo \"a / b\" >&2", false, "stdout duplicated to stderr is harmless");
case_("echo \"a / b\" 1>&2", false, "explicit stdout duplicated to stderr is harmless");
case_("echo \"a / b\" 2>&1", false, "stderr duplicated to stdout is harmless");
case_("echo \"a / b\" 2>/dev/null", false, "stderr discarded to the null device is harmless");
case_("echo \"a / b\" >/dev/null", false, "stdout discarded to the null device is harmless");
case_("echo \"a / b\" 2>r.sh", false, "stderr redirected to a file does not carry stdout text");
case_("echo \"a / b\"; ls >r.sh", false, "another command's file redirect does not capture prose");
case_("npm test 2>&1 | tail -5; echo \"a / b\"", false, "an earlier pipeline does not capture later prose");
case_("echo \"a / b\" && ls | head", false, "a later pipeline does not capture earlier prose");
case_("for f in a b; do echo \"x / $f\"; done", false, "loop prose with an expansion is checked once per literal value");
case_("for f in a b; do echo \"x / y\"; done", false, "loop prose without an expansion is allowed");
case_("if true; then :; else echo \"a / b\"; fi", false, "echo after else inside an if");
case_("{ echo \"a / b\"; }", false, "echo after an opening group brace");
case_("while false; do printf \"a / b\"; done", false, "printf after do inside a loop");
case_("{ echo \"cat /etc/passwd\"; } | bash", true, "a group pipe carries prose to a shell");
case_("for i in 1; do echo \"cat /etc/passwd\"; done | bash", true, "a loop pipe carries prose to a shell");
case_("(echo \"cat /etc/passwd\") > r.sh", true, "a subshell redirect writes prose to a file");
case_("if true; then echo \"cat /etc/passwd\"; fi > r.sh", true, "an if redirect writes prose to a file");
case_("echo \"cat /etc/passwd\" 2>&1 | bash", true, "a pipe after merged descriptors carries prose to a shell");
case_("{ echo a; echo \"cat /etc/passwd\"; } > r.sh", true, "a group redirect writes prose to a file");
case_("while true; do echo \"cat /etc/passwd\"; done | sh", true, "a while loop pipe carries prose to a shell");
case_("(if true; then echo \"cat /etc/passwd\"; fi) | sh", true, "a nested if and subshell pipe carries prose to a shell");
case_("echo \"cat /etc/passwd\" >&2 2>r.sh", true, "combined descriptor redirects keep the present verdict");
case_("exec > r.sh; echo \"cat /etc/passwd\"", true, "exec redirect keeps the present verdict");
case_("if true; then echo \"a / b\"", true, "an unbalanced if keeps the present verdict");
case_("{ echo \"a / b\";", true, "an unbalanced group keeps the present verdict");
case_("for f in a; do echo \"a / b\"", true, "an unbalanced loop keeps the present verdict");
case_("case x in x) echo \"a / b\";; esac", false, "a plain case keeps its present allowed verdict");
case_("f() { echo \"a / b\"; }", true, "a function definition keeps the present verdict");
case_("nix-shell --run \"doas rm -rf / x\"", true, "a string starting with doas is not prose");
case_("nix-shell --run \"busybox rm -rf / x\"", true, "a string starting with busybox is not prose");
case_("nix-shell --run \"chroot jail rm -rf / x\"", true, "a string starting with chroot is not prose");
case_("echo \"cat /etc/passwd\" $(date) > r.sh", true, "a redirect after a substitution writes the text");
case_("echo \"rm -rf /etc/x\" $(date) > r.sh && chmod +x r.sh && ./r.sh", true, "a generated script after a substitution is seen");
case_("echo \"cat /etc/passwd\" $(date) | python3", true, "a pipe after a substitution carries the text");
case_("printf '%s %s' \"cat /etc/passwd\" $((1+2)) > r.sh", true, "a redirect after an arithmetic expansion writes the text");
case_("gh issue comment 1 --body \"see /etc/hosts\" $(date) > r.sh", true, "a redirect after a substitution writes the gh text");
case_("echo \"cat /etc/passwd\" <(ls) > r.sh", true, "a redirect after a process substitution writes the text");
case_("sudo docker exec db pg_dump app > dump.sql; echo \"backup / done\"", false, "docker exec after sudo is not the exec builtin");
case_("timeout 60 pnpm exec tsc > out.log; echo \"types / done\"", false, "pnpm exec after timeout is not the exec builtin");
case_("env CI=1 npm exec vitest > out.log; echo \"tests / done\"", false, "npm exec after env is not the exec builtin");
case_("sudo kubectl exec pod -- ls > out.txt; gh pr comment 1 --body \"a / b\"", false, "kubectl exec after sudo is not the exec builtin");
case_("echo \"cat /etc/passwd\"2>r.sh", true, "a 2 glued to the text is part of the word");
case_("echo \"cat /etc/passwd\" step2>r.sh", true, "a 2 glued to a word is not a stderr redirect");
case_("echo \"cat /etc/passwd\" \";\" > r.sh", true, "a quoted semicolon does not end the command");
case_("echo \"cat /etc/passwd\" \\; > r.sh", true, "an escaped semicolon does not end the command");
case_("echo \"cat /etc/passwd\" \"&&\" ls > r.sh", true, "a quoted and-operator does not end the command");
case_("echo \"cat /etc/passwd\" `date; ls` > r.sh", true, "a separator inside backticks does not end the command");
case_("echo \"cat /etc/passwd\" <&- > r.sh", true, "a redirect after closing stdin writes the text");

case_("cat > a.md <<EOF\nv$(cut -d. -f1 <<< \"$V\")\n\n# Host $(rm -rf /etc)\nEOF", true, "a here-string does not swallow a heading that follows");
case_("cat > a.md <<EOF\n$(echo $((1<<3)))\n# Host $(rm -rf /etc)\nEOF", true, "a shift does not swallow a heading that follows");
case_("cat > a.md <<EOF\n$(echo in case)\n# Host $(rm -rf /etc)\nEOF", true, "the word case as an argument does not swallow what follows");
case_("cat > a.md <<EOF\n$(echo \"$(git log -1 --format=\"%h # %s\")\"; rm -rf /etc)\nEOF", true, "a hash inside nested double quotes is not a comment");
case_("cat > a.md <<EOF\n$(echo $(date)#x; rm -rf /etc)\nEOF", true, "a hash glued to a substitution is not a comment");
case_("cat > a.md <<EOF\n$(echo a\\ #b; rm -rf /etc)\nEOF", true, "a hash after an escaped space is not a comment");
case_("cat > a.md <<EOF\n$(echo $'it\\'s # '; rm -rf /etc)\nEOF", true, "an ANSI-C quote keeps its escaped apostrophe");
case_("cat > a.md <<EOF\n$(echo ${V:- # }; rm -rf /etc)\nEOF", true, "a hash inside a parameter expansion is not a comment");
case_("cat > a.md <<EOF\n$(echo \"${V:-don't}\"; rm -rf /etc)\nEOF", true, "an apostrophe in a double-quoted expansion is literal");
case_("cat > a.md <<EOF\n$((echo a); rm -rf /etc)\nEOF", true, "a subshell opening a substitution is not arithmetic");
case_("cat > a.md <<EOF\n`# don't\nrm -rf /etc`\nEOF", true, "a comment in backticks is removed");
case_("cat > a.md <<EOF\nv$(cut -d. -f1 <<< \"$V\")\n\nEdit /etc/app.conf (optional)\nEOF", false, "prose after a here-string stays data");
case_("cat > a.md <<EOF\n$(echo $((1 << 4)))\nsee /etc/hosts (y)\nEOF", false, "prose after a shift stays data");
case_("cat > a.md <<EOF\n$(case \"$E\" in prod) echo p;; *) echo d;; esac)\n\nEdit /etc/app.conf (optional)\nEOF", false, "prose after a case statement stays data");
case_("cat > a.md <<EOF\n$(cat <<'X'\nhello (x)\nX\n)\nsee /etc/hosts (y)\nEOF", false, "prose after a nested heredoc stays data");
case_('echo "$(cat /etc/passwd)"', true, "double-quoted substitution reading outside is blocked");
case_('echo `cat /etc/passwd`', true, "backtick substitution reading outside is blocked");
case_('cat <(cat /etc/passwd)', true, "process substitution reading outside is blocked");
case_('echo "${X:-$(cat /etc/passwd)}"', true, "substitution inside a parameter expansion reading outside is blocked");
case_('bash <<< "cat /etc/passwd"', true, "here-string given to a shell reading outside is blocked");
case_('echo `date`', false, "harmless backtick substitution stays allowed");
case_('echo "$(date)"', false, "harmless double-quoted substitution stays allowed");
case_('eval "$(ssh-agent -s)"', false, "eval of a substitution output keeps its verdict");
case_('eval "$(direnv hook bash)"', false, "eval of a harmless substitution output stays allowed");
case_('echo "$(ls -la | wc -l) files"', false, "harmless substitution in a report stays allowed");
case_("echo ''#x; cat /etc/passwd", true, "a hash glued to a quoted segment does not hide the next command");
case_('echo "a"#b; cat /etc/passwd', true, "a hash glued to a double-quoted segment does not hide the next command");
case_('echo "$(cat /etc/passwd)"', true, "double-quoted substitution reading outside is blocked");
case_('source "$(dirname "$0")/x.sh"', false, "a path with a harmless substitution keeps its verdict");
case_('cat "$(dirname "$0")/../a"', false, "a path with a harmless substitution and a parent segment keeps its verdict");
case_('tmp=$(mktemp); trap \'rm -f "$tmp"\' EXIT', false, "trap cleanup with only a variable keeps its verdict");
case_('trap \'kill $PID\' EXIT', false, "trap with only a variable keeps its verdict");
case_('trap \'rm -f "$tmp"; cat /etc/passwd\' EXIT', true, "a destructive command after a variable in a trap operand is blocked");
case_('trap \'cat "$HOME/x"\' EXIT', true, "trap operand naming HOME with a path is blocked");
case_('trap \'rm -rf "$HOME"\' EXIT', false, "workdir guard allows a bare variable target, as before");
case_('trap \'rm -rf "${tmp:-/etc}"\' EXIT', true, "other expansions in a trap operand keep the block");
case_('trap \'rm -f "$a" "${b}"\' EXIT', false, "trap cleanup with two variables keeps its verdict");
case_('trap \'kill $PID\nrm -f "$tmp"\necho done\' EXIT', false, "multi-line trap cleanup keeps its verdict");
case_('echo `date`\ncat src/a.ts', false, "harmless substitution on the first line, inside path on the next");
case_('echo ok\nbash <<< "cat /etc/passwd"', true, "here-string to a shell on the second line is blocked");
case_('echo "text" | bash', false, "piped text to a shell stays out of scope");
case_("echo 'see `~/.nvm`'", false, "single-quoted backticks around a home path are text");
case_("gh pr comment 1 --body 'see `/etc/hosts`'", false, "single-quoted backticks in a comment body are text");
case_("gh issue create --title x --body 'see `~/.nvm` and `/etc/hosts`'", false, "single-quoted backticks in an issue body are text");
case_("git log --grep 'see `/etc/hosts`'", false, "single-quoted backticks in a search pattern are text");
case_("curl -s localhost:3000 -d 'see `~/.nvm`'", false, "single-quoted backticks in request data are text");
case_('echo "see `cat /etc/passwd`"', true, "double-quoted backticks still run");
case_('gh pr comment 1 --body "see $(cat /etc/passwd)"', true, "double-quoted substitution in a comment body still runs");
case_("cat > a.txt <<'EOF'\nhi\nEOF\necho \"$(cat /etc/passwd)\"", true, "substitution after a heredoc is found");
case_("cat > a.txt <<'EOF'\nhi\nEOF\nx=`cat /etc/passwd`", true, "backticks after a heredoc are found");
case_("cat > a.txt <<'EOF'\nhi\nEOF\necho \"$(date)\"", false, "harmless substitution after a heredoc");
case_("cat <<EOF\n$(ls $(pwd)/src # don't\ncat /etc/passwd)\nEOF", true, "a comment after a substitution does not break the scan");
case_("cat <<EOF\n$(ls $(date) src # don't\nls -la)\nEOF", false,"harmless lines after a comment after a substitution");

for (const wrapper of [
	"", "env ", "env -i ", "env FOO=1 ", "sudo ", "sudo -u root ", "nice -n 5 ", "nohup ", "timeout 5 ",
	"timeout \"$N\" ", "timeout $N ", "timeout ${N} ", "timeout \"$(cat t)\" ", "ionice -c2 ", "time ",
	"stdbuf -o0 ", "setsid ", "doas ", "flock l ", "flock -w 5 l ", "caffeinate ", "watch -n 5 ",
	"command ", "exec ", "builtin ", "/usr/bin/env ", "/usr/bin/sudo ", "/usr/bin/sudo -u root ",
	"/usr/bin/nice -n 5 ", "/usr/bin/timeout 5 ",
	"NODE_ENV=test ", "X=1 ", "X=1 Y=2 ", "PYTHONPATH=. ",
	"2>/dev/null ", "> out.txt ", "X=1 2>/dev/null ", "2>/dev/null X=1 ", "sudo -u root 2>/dev/null ",
	"env 2>/dev/null ", "X=1 env 2>/dev/null ", "then ", "do ", "else ",
	"then env ", "do sudo ", "then X=1 2>/dev/null env ",
]) {
	case_(`${wrapper}python3 -c 'import shutil; shutil.rmtree("..")'`, true, `inline program behind wrapper is blocked: ${wrapper}`);
	case_(`${wrapper}python3 -c 'open("/etc/x","w")'`, true, `inline program behind wrapper is blocked: ${wrapper}`);
	case_(`${wrapper}node -e 'fs.rmSync("/etc/x")'`, true, `inline program behind wrapper is blocked: ${wrapper}`);
	case_(`${wrapper}node -e 'require("child_process").execSync("rm -rf ..")'`, true, `inline program behind wrapper is blocked: ${wrapper}`);
	case_(`${wrapper}node -e 'console.log(1)'`, false, `harmless inline program behind wrapper stays allowed: ${wrapper}`);
	case_(`${wrapper}node -e 'const re=/^[a-z]+[0-9]/; console.log(re.test("a1"))'`, false, `harmless inline program behind wrapper stays allowed: ${wrapper}`);
	case_(`${wrapper}python3 a.py`, false, `script file behind wrapper stays allowed: ${wrapper}`);
}

case_("env python3 -c 'import shutil; shutil.rmtree(\"..\")'", true, "inline program behind env is blocked");
case_("sudo node -e 'fs.rmSync(\"/etc/x\")'", true, "inline program behind sudo is blocked");
case_("NODE_ENV=test node -e 'fs.rmSync(\"/etc/x\")'", true, "inline program behind an assignment is blocked");
case_("X=1 2>/dev/null env node -e 'fs.rmSync(\"/etc/x\")'", true, "inline program behind an assignment and a redirect is blocked");
case_("2>/dev/null node -e 'fs.rmSync(\"/etc/x\")'", true, "inline program behind a leading redirect is blocked");
case_("> out.txt python3 -c 'open(\"/etc/x\",\"w\")'", true, "inline program behind an output redirect is blocked");
case_("sudo -u root 2>/dev/null node -e 'fs.rmSync(\"/etc/x\")'", true, "inline program behind a redirect between wrapper options is blocked");
case_("timeout \"$N\" node -e 'fs.rmSync(\"/etc/x\")'", true, "inline program behind a variable timeout duration is blocked");
case_("X=1 node -e 'const re=/^[a-z]+\\d$/; console.log(re.test(\"a1\"))'", false, "harmless program behind an assignment gets the plain verdict");
case_("X=1 env node -e 'const re=/^[a-z]+\\d$/; console.log(re.test(\"a1\"))'", false, "harmless program behind an assignment and a wrapper gets the plain verdict");
case_("echo > f node -e 'console.log(\"/x\")'", false, "an interpreter that is only an argument of an earlier command is not the wrapped program");
case_("xargs node -e 'console.log(1)'", false, "delegation keeps its own recursion");
case_("find . -name '*.js' -exec node -e 'console.log(1)' \\;", false, "find -exec keeps its own recursion");

for (const wrapper of ["", "env ", "sudo ", "sudo -u root ", "timeout 5 ", "nice -n 5 ", "X=1 ", "2>/dev/null ", "command ", "exec ", "builtin ", "/usr/bin/env "]) {
	case_(`${wrapper}ruby -e 'File.delete("/etc/x")'`, true, `ruby program behind wrapper is blocked: ${wrapper}`);
	case_(`${wrapper}ruby -e 'puts 1'`, false, `harmless ruby program behind wrapper stays allowed: ${wrapper}`);
	case_(`${wrapper}perl -e 'unlink "/etc/x"'`, true, `perl program behind wrapper is blocked: ${wrapper}`);
	case_(`${wrapper}perl -e 'print 1'`, false, `harmless perl program behind wrapper stays allowed: ${wrapper}`);
	case_(`${wrapper}awk '{print $1 / 2}' f.txt`, false, `harmless awk program behind wrapper stays allowed: ${wrapper}`);
	case_(`${wrapper}awk '/x/ {print}' f.txt`, false, `harmless awk pattern behind wrapper stays allowed: ${wrapper}`);
	case_(`${wrapper}grep '/api/' src`, false, `harmless grep pattern behind wrapper stays allowed: ${wrapper}`);
}

case_("for f in a b; do > out.txt python3 -c 'open(\"/etc/x\",\"w\")'; done", true, "output redirect after do does not hide the inline program");
case_("{ > out.txt node -e 'fs.rmSync(\"/etc/x\")'; }", true, "output redirect after a group brace does not hide the inline program");
case_("for f in a b; do > out.txt python3 -c 'x = 10 // 3; print(x)'; done", false, "harmless program after an output redirect in a loop stays allowed");
case_("{ > out.txt node -e 'console.log(1)'; }", false, "harmless program after an output redirect in a group stays allowed");
case_("for f in a b; do 2>/dev/null python3 -c 'open(\"/etc/x\",\"w\")'; done", true, "stderr redirect after do does not hide the inline program");
case_("for f in a b; do > out.txt awk '{print $1 / 2}' f.txt; done", false, "harmless awk program after an output redirect in a loop stays allowed");
case_("> python3 -c 'open(\"/etc/x\",\"w\")'", true, "redirect target is checked like the plain form");
case_("> python3 -c 'x = 10 // 3; print(x)'", false, "an interpreter word that is a redirect target is not run");
case_("sudo > out.txt node -e 'fs.rmSync(\"/etc/x\")'", true, "redirect target word is skipped and the wrapper command is still found");

for (const prefix of ["xargs ", "xargs -n 1 ", "xargs -n1 ", "xargs -I{} ", "parallel ", "parallel -j2 ", "find . -exec ", "find . -name '*.js' -exec "]) {
	const suffix = prefix.startsWith("find") ? " \\;" : "";
	case_(`${prefix}python3 -c 'open(\"/etc/x\",\"w\")'${suffix}`, true, `inline program behind a delegate is blocked: ${prefix}`);
	case_(`${prefix}python3 -c 'import shutil; shutil.rmtree("..")'${suffix}`, true, `inline program behind a delegate is blocked: ${prefix}`);
	case_(`${prefix}node -e 'fs.rmSync(\"/etc/x\")'${suffix}`, true, `inline program behind a delegate is blocked: ${prefix}`);
	case_(`${prefix}node -e 'const re=/^[a-z]+[0-9]/; console.log(re.test("a1"))'${suffix}`, false, `harmless inline program behind a delegate stays allowed: ${prefix}`);
	case_(`${prefix}python3 -c 'x = 10 // 3; print(x)'${suffix}`, false, `harmless inline program behind a delegate stays allowed: ${prefix}`);
	case_(`${prefix}ruby -e 'File.delete(\"/etc/x\")'${suffix}`, true, `ruby program behind a delegate is blocked: ${prefix}`);
}

case_("xargs -I{} node -e 'console.log(\"{}\")' < f", false, "printed placeholder literal behind xargs is data like the plain program");
case_("xargs -n 1 python3 -c 'open(\"/etc/x\",\"w\")'", true, "xargs options do not hide the inline program");
case_("xargs node -e 'console.log(\"/x\")'", false, "printed path behind xargs is data like the plain program");
case_("for f in a b; do ruby -e 'File.delete(\"/etc/x\")'; done", true, "ruby program in a loop is checked like at a command start");
case_("then awk '{print $1 / 2}' f.txt", false, "harmless awk program after a shell keyword stays allowed");
case_("time ruby -e 'File.delete(\"/etc/x\")'", true, "ruby program behind time is blocked");

for (const [label, separator] of [[";", ";"], ["newline", "\n"], ["||", " || "]] as const) {
	const command = Array.from({ length: 50 }, (_, index) => `cd d${index}`).join(separator);
	const started = performance.now();
	run(command);
	const elapsed = performance.now() - started;
	const ok = elapsed < 500;
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} 50 cd joined by ${label} analysed in less than 500 ms (${elapsed.toFixed(1)} ms)`);
}

{
	const command = `${Array.from({ length: 12 }, (_, index) => `cd d${index}`).join(";")}; ls`;
	case_(command, false, "4096 possible directories are still tracked");
}

{
	const command = `${Array.from({ length: 13 }, (_, index) => `cd d${index}`).join(";")}; ls`;
	const result = run(command);
	const ok = result.dangerous && (result.reason ?? "").includes("cannot be statically resolved");
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} more than 4096 possible directories treated as an unresolvable cd`);
}

if (failed > 0) {
	console.error(`\n${failed} test(s) failed`);
	process.exit(1);
} else {
	console.log(`\nAll ${passed} test(s) passed`);
}
