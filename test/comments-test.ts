import { checkCommand } from "../src/checker";
import { neutralizeQuotedTexts, removeCertainComments, removeComments } from "../src/comments";
import { checkCommandWorkdir } from "../src/rules/workdir-guard";
import type { CheckResult } from "../src/rules/types";
import { type CheckCase, check, finishTest, hasLinearScaling, isBlocked, runCheckCases } from "./helpers";

const CWD = "/home/user/projects/demo";

function either(command: string): CheckResult {
	const result = checkCommand(command, CWD);
	return result.dangerous ? result : checkCommandWorkdir(command, CWD);
}

const commentCases: CheckCase[] = [
	{ command: "# don't do this\ngit reset --hard", expectBlocked: true },
	{ command: "# don't worry\ndocker compose down -v\n# it's done", expectBlocked: true },
	{ command: "ls # it's fine\ngit reset --hard", expectBlocked: true },
	{ command: "# don't \"worry\"\ngit reset --hard", expectBlocked: true },
	{ command: "# don't `worry`\ngit reset --hard", expectBlocked: true },
	{ command: "#!/bin/bash\nset -e\n# don't do this\ngit reset --hard", expectBlocked: true },
	{ command: "# setup\necho start\n# don't do this\nif true; then\n  git reset --hard\nfi", expectBlocked: true },
	{ command: "# don't do this\nfor f in a b c; do\n  git reset --hard\ndone", expectBlocked: true },
	{ command: "cat <<EOF\n# don't do this\nEOF\ngit reset --hard", expectBlocked: true },
	{ command: "cat <<EOF\nhello\nEOF\n# don't blink\ngit reset --hard", expectBlocked: true },
	{ command: "bash -c '# don\'t do this\ngit reset --hard'", expectBlocked: true },
	{ command: "bash -c \"# don't do this\ngit reset --hard\"", expectBlocked: true },
	{ command: "x=1 # don't worry\ndocker compose down -v", expectBlocked: true },
	{ command: "true && # don't worry\ngit reset --hard", expectBlocked: true },
	{ command: "true || # don't worry\nrm -rf /etc", expectBlocked: true },
	{ command: "echo | # don't worry\nrm -rf /etc", expectBlocked: true },
	{ command: "(echo sub) # don't worry\nrm -rf /etc", expectBlocked: true },
	{ command: "{ echo a; } # don't worry\nrm -rf /etc", expectBlocked: true },
	{ command: 'echo ""#x; rm -rf /etc', expectBlocked: true },
	{ command: 'echo "a"#b; git reset --hard', expectBlocked: true },
	{ command: "echo a#b; git reset --hard", expectBlocked: true },
	{ command: "echo $(ls)#x; rm -rf /etc", expectBlocked: true },
	{ command: "echo \\ #x; rm -rf /etc", expectBlocked: true },
	{ command: "echo ${x#y}; rm -rf /etc", expectBlocked: true },
	{ command: "echo ${#x}; rm -rf /etc", expectBlocked: true },
	{ command: "echo $((16#ff)); rm -rf /etc", expectBlocked: true },
	{ command: "echo '#'; rm -rf /etc", expectBlocked: true },
	{ command: "curl http://localhost/#a; rm -rf /etc", expectBlocked: true },
	{ command: 'echo "$(git log --format="%h # %s")"; rm -rf /etc', expectBlocked: true, note: "a hash inside nested double quotes is not a comment" },
	{ command: "git commit -m \"fix #12\"", expectBlocked: true, note: "the quoted hash keeps the git commit guard verdict" },
	{ command: "echo \\;#x; git reset --hard", expectBlocked: true, note: "a hash after an escaped operator is part of the word" },
	{ command: "echo \\&# git reset --hard", expectBlocked: true },
	{ command: "echo \\(#x; git reset --hard", expectBlocked: true },
	{ command: "echo \\>#x; git reset --hard", expectBlocked: true },
	{ command: "echo `ls # list`; git reset --hard", expectBlocked: true, note: "a comment inside backticks ends at the closing backtick" },
	{ command: "x=`ls #`; git reset --hard", expectBlocked: true },
	{ command: "# a ` tick\ngit reset --hard", expectBlocked: true },
	{ command: "x=`echo a # it's`\ngit reset --hard", expectBlocked: true },
	{ command: "x=(a b)#c; git reset --hard", expectBlocked: true, note: "a hash right after a closing parenthesis is never a comment" },
	{ command: "echo >(cat)#x; git reset --hard", expectBlocked: true },
	{ command: "echo $(echo \\))#x; git reset --hard", expectBlocked: true },
	{ command: "[[ a =~ (a)#x ]]; git reset --hard", expectBlocked: true },
	{ command: "cat <<EOF\nit's\nEOF\n# <<EOF\ngit reset --hard", expectBlocked: true, note: "a << inside a comment does not open a heredoc" },
	{ command: "(ls)# it's\ngit reset --hard", expectBlocked: true },
	{ command: "[[ $line =~ ^//|# ]] && git reset --hard", expectBlocked: true, note: "a hash after | in a regex is not a comment" },
	{ command: "if [[ $msg =~ issue|#[0-9]+ ]]; then git push --force; fi", expectBlocked: true },
	{ command: "declare -A m; m[issue #5]=done; git reset --hard", expectBlocked: true, note: "a hash in an array subscript is not a comment" },
	{ command: "# use git reset --hard to undo", expectBlocked: false },
	{ command: "ls # see /etc/hosts", expectBlocked: false },
	{ command: "echo \"#5 don't\"", expectBlocked: false },
	{ command: "grep '#' a", expectBlocked: false },
	{ command: "echo a #comment; echo tail", expectBlocked: false, note: "a comment runs to the end of the line" },
	{ command: "echo \\ ;#x; echo tail", expectBlocked: false },
	{ command: "echo \\\n#ok\necho tail", expectBlocked: false, note: "a hash after a line continuation is part of the word" },
];

runCheckCases(commentCases, either);

const DESTRUCTIVE = ["git reset --hard", "docker compose down -v", "rm -rf /etc"];

const reviewForms: ((destructive: string) => string)[] = [
	(d) => `gh pr create --title x --body "$(cat <<'EOF'\n1) Fix "issue #12 thing"\nEOF\n)" && ${d}`,
	(d) => `gh pr create --title x --body "$(cat <<'EOF'\nDone :) "see #12 now"\nEOF\n)" && ${d}`,
	(d) => `gh pr create --title x --body "$(cat <<'EOF'\nDon't (it's odd) use "issue #12 thing"\nEOF\n)" && ${d}`,
	(d) => `#usage="\\\n#Usage: x"\n${d}`,
	(d) => `# run it\\\n# don't\n${d}`,
	(d) => `echo "$HOME"\`echo x # list\`; ${d}`,
	(d) => `ls --opt="a"\`echo x # list\`; ${d}`,
	(d) => `echo --opt="a"\${y:- #z}; ${d}`,
	(d) => `x="$(case x in a) echo "b # c";; x) echo "d";; esac)"; ${d}`,
	(d) => `cat > f <<\\EOF\n# don't\nit's\nEOF\n${d}`,
	(d) => `# don't\nx="$(echo "it's")"\n${d}`,
	(d) => `# <<EOF\n#!/bin/bash\necho "a"#b\ncat <<\\EOF\n# don't\nEOF\ntrue; ${d}`,
];

const reviewCases: CheckCase[] = reviewForms.flatMap((form) => [
	...DESTRUCTIVE.map((destructive) => ({ command: form(destructive), expectBlocked: true })),
]);

const nestedQuoteForms = [
	"gh pr comment 5 --body $'It doesn\\'t work\\n\\nCloses #12' && rm -rf /etc",
	"echo \"$(echo \"it's #1\")\"; rm -rf /etc",
	"msg=\"$(printf \"it's #%s\" 5)\"; rm -rf /etc",
	"gh pr create --title x --body \"$(cat <<'EOF'\n1) Fix \"issue #12 thing\"\nEOF\n)\" && git push --force",
	"gh pr comment 5 --body $'It doesn\\'t work\\n\\nCloses #12' && rm -rf ../x",
	'msg="$(printf "it\'s #%s" 5)"; rm -rf ../x',
];

runCheckCases(
	[...reviewCases, ...nestedQuoteForms.map((command) => ({ command, expectBlocked: true }))],
	either,
);

const nestedDestructive = ["git reset --hard", "docker compose down -v", "git push --force"];

const apostropheForms: ((destructive: string, separator: string) => string)[] = [
	(d, s) => `echo "$(echo "it's")"${s}${d}`,
	(d, s) => `msg="$(printf "it's %s" 5)"${s}${d}`,
	(d, s) => `gh pr comment 5 --body $'It doesn\\'t work'${s}${d}`,
	(d, s) => `echo "$(echo "$(echo "it's")")"${s}${d}`,
	(d, s) => `x="\${y:-"it's"}"${s}${d}`,
	(d, s) => `echo "\`echo "it's"\`"${s}${d}`,
];

const apostropheCases: CheckCase[] = apostropheForms.flatMap((form) =>
	nestedDestructive.flatMap((destructive) => [
		{ command: form(destructive, "; "), expectBlocked: true },
		{ command: form(destructive, "\n"), expectBlocked: true },
		{ command: form(destructive, " && "), expectBlocked: true },
	]),
);

const apostropheAllowed: CheckCase[] = [
	{ command: 'source "$(dirname "$0")/x.sh"', expectBlocked: false },
	{ command: 'echo "$(echo "it\'s")"', expectBlocked: false },
	{ command: "printf $'it\\'s\\n'", expectBlocked: false },
	{ command: '"$(echo rm)" -rf x', expectBlocked: false },
	{ command: 'echo "$(echo "it\'s")"\necho done', expectBlocked: false },
	{ command: 'cd "$(git rev-parse --show-toplevel)"', expectBlocked: true },
	{ command: 'echo "${y:-"it\'s"}"', expectBlocked: false },
];

runCheckCases([...apostropheCases, ...apostropheAllowed], either);

const joinedWordCases: CheckCase[] = [
	{ command: "bash -c 'echo '\\''a'\\''; git reset --hard'", expectBlocked: true },
	{ command: `bash -c 'echo '"'"'a'"'"'; git reset --hard'`, expectBlocked: true },
	{ command: "bash -c '# don'\\''t\ngit reset --hard'", expectBlocked: true, note: "a split script with a comment and a newline" },
	{ command: "sh -c 'echo '\\''a'\\''; docker compose down -v'", expectBlocked: true },
	{ command: "eval 'echo '\\''a'\\''; git reset --hard'", expectBlocked: true },
	{ command: "su -c 'echo '\\''a'\\''; git reset --hard'", expectBlocked: true },
	{ command: "npx -c 'echo '\\''a'\\''; git reset --hard'", expectBlocked: true },
	{ command: "trap 'echo '\\''a'\\''; git reset --hard' EXIT", expectBlocked: true },
	{ command: "parallel 'echo '\\''a'\\''; git reset --hard'", expectBlocked: true },
	{ command: "watch 'echo '\\''a'\\''; git reset --hard'", expectBlocked: true },
	{ command: "strace 'echo '\\''a'\\''; git reset --hard'", expectBlocked: true },
	{ command: "ltrace 'echo '\\''a'\\''; git reset --hard'", expectBlocked: true },
	{ command: "bash <<< 'echo '\\''a'\\''; git reset --hard'", expectBlocked: true },
	{ command: "bash -c 'echo '\\''a'\\''; rm -rf /etc'", expectBlocked: true },
	{ command: "bash -c \"bash -c 'echo '\\''a'\\''; git reset --hard'\"", expectBlocked: true, note: "nested bash -c" },
	{ command: "bash -c 'echo '\\''a'\\''\ngit reset --hard'", expectBlocked: true, note: "multi-line script" },
	{ command: "bash -c 'echo '\\''a'\\''; ls'", expectBlocked: false },
	{ command: "bash -c 'echo it'\\''s'", expectBlocked: false },
	{ command: "bash -c 'grep '\\''git reset --hard'\\'' notes.md'", expectBlocked: false },
	{ command: "bash -c 'echo it'\\''s; git reset --hard'", expectBlocked: false, note: "a bash syntax error runs nothing, so it keeps the verdict of main" },
	{ command: "watch 'ls'", expectBlocked: false },
	{ command: "watch 'find dist '\\''('\\'' -name '\\''*.js'\\'' -o -name '\\''*.css'\\'' '\\'')'\\'' -exec du -h {} +", expectBlocked: false },
	{ command: "strace -f 'rsync -av -e '\\''ssh -p 22'\\'' src/ dst/'", expectBlocked: false },
	{ command: "parallel 'FOO='\\''a b'\\'' npm test | grep '\\''git reset --hard'\\'' notes.md'", expectBlocked: false },
];

runCheckCases(joinedWordCases, either);

for (const destructive of DESTRUCTIVE) {
	for (const form of [
		(command: string) => `bash -c 'echo '\''a'\''; ${command}`,
		(command: string) => `bash -c 'echo '"'"'a'"'"'; ${command}`,
		(command: string) => `bash -c '# don'\''t\n${command}`,
		(command: string) => `sh -c 'echo '\''a'\''; ${command}`,
		(command: string) => `eval 'echo '\''a'\''; ${command}`,
		(command: string) => `su -c 'echo '\''a'\''; ${command}`,
		(command: string) => `npx -c 'echo '\''a'\''; ${command}`,
		(command: string) => `trap 'echo '\''a'\''; ${command}' EXIT`,
		(command: string) => `parallel 'echo '\''a'\''; ${command}`,
		(command: string) => `watch 'echo '\''a'\''; ${command}`,
		(command: string) => `bash <<< 'echo '\''a'\''; ${command}`,
	]) {
		check(`joined word blocks ${destructive}`, either(form(destructive)).dangerous, true);
	}
}

const tableAndLoopCases: CheckCase[] = [
	{ command: "# don't do this\ngit reset --hard", expectBlocked: true },
	{ command: "# don't worry\ndocker compose down -v\n# it's done", expectBlocked: true },
	{ command: "ls # it's fine\ngit reset --hard", expectBlocked: true },
	{ command: "# ok\ngit reset --hard", expectBlocked: true },
	{ command: "x=\"$(# don't\ngit reset --hard)\"", expectBlocked: true },
	{ command: "bash <<'EOF'\n# don't\ngit reset --hard\nEOF", expectBlocked: true },
	{ command: "eval \"# don't\ngit reset --hard\"", expectBlocked: true },
	{ command: "for f in a b; do rm \"$f\"; done", expectBlocked: false },
	{ command: "# the files\nfor f in a b; do rm \"$f\"; done", expectBlocked: false },
	{ command: "# don't keep them\nfor f in a b; do rm \"$f\"; done", expectBlocked: false },
	{ command: "# don't keep them\nfor f in a /etc/x; do rm \"$f\"; done", expectBlocked: true },
	{ command: "ls # \"all\"\nfor f in a b; do rm \"$f\"; done", expectBlocked: false },
	{ command: "# use git reset --hard to undo", expectBlocked: false },
	{ command: "# don't use rm -rf /etc", expectBlocked: false },
	{ command: "ls # see /etc/hosts", expectBlocked: false },
	{ command: "echo \"#5 don't\"", expectBlocked: false },
	{ command: "grep '#' a", expectBlocked: false },
	{ command: "echo \"$x\"\n# use git reset --hard", expectBlocked: true, note: "known limit: prose after an uncertain construct keeps its verdict" },
];

runCheckCases(tableAndLoopCases, either);

check('git commit -m "fix #12" has the git guard verdict', isBlocked('git commit -m "fix #12"', CWD, true), true);
check('git commit -m "fix #12" is allowed without the git guards', isBlocked('git commit -m "fix #12"', CWD, false), false);
check('git commit -m "fix #12" passes the workdir guard', checkCommandWorkdir('git commit -m "fix #12"', CWD).dangerous, false);

check(
	"a loop value block is reported",
	checkCommandWorkdir("# don't\nfor f in /etc/x; do rm \"$f\"; done", CWD).reason?.includes('for loop value f="/etc/x"'),
	true,
);

for (const [name, open, close] of [
	["quoted substitutions", 'echo "$( # c\n', ')"'],
	["unquoted substitutions", "echo $( # c\n", ")"],
] as const) {
	const analysedDepths = new Set<number>();
	let dangerous = false;
	const linear = hasLinearScaling((depth) => {
		for (let repetition = 0; repetition < 20; repetition++) {
			analysedDepths.add(depth);
			dangerous ||= either(`${open.repeat(depth)}ls${close.repeat(depth)}`).dangerous;
		}
	}, 2, 5);
	check(`nested ${name} at depths 2 and 5 are analysed and allowed`, analysedDepths.size === 2 && !dangerous, true);
	check(`nested ${name} scale linearly`, linear, true);
}

check(
	"timing helper rejects quadratic work",
	hasLinearScaling((size) => {
		let total = 0;
		for (let i = 0; i < size; i++) {
			for (let j = 0; j < size; j++) total += i * j;
		}
		if (total === -1) throw new Error("unreachable");
	}, 1_000, 3_000),
	false,
);

const certain: [string, string, string][] = [
	["a heredoc redirect of a comment is kept", "# see <<EOF here\nls", "<<EOF\nls"],
	["a trailing comment", "ls # see /etc", "ls "],
	["quotes of a comment are kept", "# don't \"x\" `y`\nls", "'\"\"``\nls"],
	["an escaped quote of a comment keeps its backslash", "# a \\\" b\\\nls", "\\\"\nls"],
	["after separators", "a;#x\nb&#x\nc|#x\n\t#x", "a;\nb&\nc|\n\t"],
	["after quotes and variables", "echo 'a' \"b\" $HOME # x", "echo 'a' \"b\" $HOME "],
	["inside a word", "echo a#x ''#y", "echo a#x ''#y"],
	...["\\", "`", "(", ")", "<<", "$(x)", "${x}", "$1", "$'a'", '"$x"', "'", '"', "=~", "m["].map(
		(stop): [string, string, string] => [`stops at ${stop}`, `echo ${stop} # x`, `echo ${stop} # x`],
	),
];

for (const [name, input, expected] of certain) {
	check(`removeCertainComments: ${name}`, removeCertainComments(input), expected);
}

const all: [string, string, string][] = [
	["keeps the newline", "ls # a\nls", "ls \nls"],
	["quoted hashes", "echo '#a' \"#b\" $'\\'#c'", "echo '#a' \"#b\" $'\\'#c'"],
	["substitution", 'echo "$(ls # a\n)" `ls # b`', 'echo "$(ls \n)" `ls `'],
	["process substitution", "cat <(ls # a\n)", "cat <(ls \n)"],
	["parameters and arithmetic", "echo ${x:- #y} $((16#ff)) ${#x} $#", "echo ${x:- #y} $((16#ff)) ${#x} $#"],
	["arithmetic command", "for ((i=16#f; i; i--)); do :; done # a", "for ((i=16#f; i; i--)); do :; done "],
	["heredoc body", "cat <<\\EOF # a\n# b\nEOF\n# c", "cat <<\\EOF \n# b\nEOF\n"],
	["two heredocs", "cat <<A <<-B\n# a\nA\n\t# b\n\tB\n# c", "cat <<A <<-B\n# a\nA\n\t# b\n\tB\n"],
	["after a subshell", "(ls)# a", "(ls)"],
	["after a substitution", "echo $(ls)#a", "echo $(ls)#a"],
	["escaped blank and operator", "echo \\ #a \\;#b", "echo \\ #a \\;#b"],
	["continuation after a blank", "ls \\\n# a", "ls \\\n"],
	["continuation inside a word", "ls a\\\n#b", "ls a\\\n#b"],
	["unclosed quote", "# a\necho ' # b", "\necho ' # b"],
	["unclosed substitution", "echo $(ls # a", "echo $(ls "],
	["unterminated heredoc", "cat <<EOF\n# a", "cat <<EOF\n# a"],
];

for (const [name, input, expected] of all) {
	check(`removeComments: ${name}`, removeComments(input), expected);
}

const neutral: [string, string, string | null][] = [
	["a double-quoted substitution becomes a word", 'echo "$(echo "it\'s")"; ls', "echo x; ls"],
	["an ansi-quoted text becomes a word", "gh pr comment 5 --body $'It doesn\\'t work' && ls", "gh pr comment 5 --body x && ls"],
	["a nested path becomes a word", 'source "$(dirname "$0")/x.sh"', "source x"],
	["a command name becomes a word", '"$(echo rm)" -rf x', "x -rf x"],
	["only the outermost text is replaced", 'echo "$(echo "$(echo "it\'s")")"; ls', "echo x; ls"],
	["an ansi-quoted newline", "printf $'it\\'s\\n'", "printf x"],
	["a variable alone is kept", 'echo "$HOME"', null],
	["plain quotes are kept", 'echo "it\'s"', null],
	["an unterminated substitution is skipped", 'echo "$(echo "it\'s"; ls', null],
	["an unterminated ansi quote is skipped", "echo $'it\\'s; ls", null],
	["a parameter with a double quote inside", 'x="${y:-"it\'s"}"; ls', "x=x; ls"],
	["backticks with a double quote inside", 'echo "`echo "it\'s"`"; ls', "echo x; ls"],
	["a parameter without a double quote is kept", 'echo "port ${p}"', null],
	["no dollar or backtick", "echo it's", null],
];

for (const [name, input, expected] of neutral) {
	check(`neutralizeQuotedTexts: ${name}`, neutralizeQuotedTexts(input), expected);
}

finishTest("comments");
