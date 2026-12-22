import {
	checkCommandWorkdir,
	checkPathInsideWorkdir,
	checkToolInputWorkdir,
} from "../src/rules/workdir-guard";
import { type CheckResult } from "../src/rules/types";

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

case_("cat ./README.md", false, "relative path inside cwd");
case_("cat src/index.ts", false, "relative path inside cwd");
case_("ls .", false, "dot is inside cwd");
case_("ls ./subdir", false, "subdir inside cwd");
case_("cd ./subdir && cat file.txt", false, "cd inside the boundary");

case_("cat /etc/passwd", true, "absolute path outside cwd");
case_("rm /tmp/../etc/passwd", true, "path traversal outside cwd");
case_("cat ../../secret.txt", true, "parent dir traversal outside cwd");
case_("cat ~/document.txt", true, "home dir outside cwd");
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
case_("echo output >> /dev/null", false, "appended stdout redirected to the null device");
case_("cat /dev/null", true, "direct null device reads remain blocked");
case_("rm /dev/null", true, "destructive null device access remains blocked");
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
	const started = Date.now();
	const r = run(`node -e 'var a="<a${" ".repeat(100000)}"'`);
	const ms = Date.now() - started;
	const ok = ms < 200 && !r.dangerous;
	if (ok) passed++;
	else failed++;
	console.log(`${ok ? "PASS" : "FAIL"} unterminated tag followed by 100k spaces is linear - ${ms} ms (#55)`);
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
	process.env.TMPDIR = "/home/user/other";
	case_(`cat "$TMPDIR/x"`, true, "TMPDIR outside cwd and temp is blocked");
	delete process.env.TMPDIR;
	case_(`cat "$TMPDIR/x"`, true, "unset TMPDIR is blocked");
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

if (failed > 0) {
	console.error(`\n${failed} test(s) failed`);
	process.exit(1);
} else {
	console.log(`\nAll ${passed} test(s) passed`);
}
