import { checkCommand } from "../src/checker";
import { checkCommandWorkdir } from "../src/rules/workdir-guard";
import { type CheckCase, check, finishTest, runCheckCases } from "./helpers";

const CWD = "/home/user/project";

const workdirAllowed: CheckCase[] = [
	{ command: "for f in a b; do cat docs/$f.png; done", expectBlocked: false },
	{ command: "for f in a b; do cat \"docs/$f.png\"; done", expectBlocked: false },
	{ command: "for f in a b; do cat \"docs/${f}.png\"; done", expectBlocked: false },
	{ command: "for d in docs src; do ls $d/img; done", expectBlocked: false },
	{ command: "for i in 1 2; do echo x > out/$i.txt; done", expectBlocked: false },
	{ command: "for f in a b; do rm -rf dist/$f; done", expectBlocked: false },
	{ command: "for a in x y; do for b in 1 2; do cat $a/$b.txt; done; done", expectBlocked: false },
	{ command: "for f in a b; do cat docs/$f.png; done | head", expectBlocked: false },
	{ command: "for f in a b\ndo\n  cat docs/$f.png\ndone", expectBlocked: false },
	{ command: "if true; then for f in a b; do cat docs/$f.png; done; fi", expectBlocked: false },
	{ command: "(for f in a b; do cat docs/$f.png; done)", expectBlocked: false },
	{ command: "{ for f in a b; do cat docs/$f.png; done; }", expectBlocked: false },
	{ command: "echo hi; for f in a b; do cat docs/$f.png; done", expectBlocked: false },
	{ command: "for f in a b; do cat docs/$f.png; done && echo done", expectBlocked: false },
	{ command: "for f in a; do cat $f; done", expectBlocked: false },
	{ command: "for f in a b; do echo \"$f\" > $f.log; done", expectBlocked: false },
];

const workdirBlocked: CheckCase[] = [
	{ command: "for f in a ../../..; do cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do cat docs/$f/x; done; cat docs/$f/x", expectBlocked: true },
	{ command: "f=/etc; for f in a; do :; done; cat $f/x", expectBlocked: true },
	{ command: "for f in a b; do cd $f; cat ../../$f/x; done", expectBlocked: true },
	{ command: "for f in etc; do cat /$f/passwd; done", expectBlocked: true },
	{ command: "for f in a \"b c\"; do cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in ../../etc a; do cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in passwd; do cat ../../etc/$f; done", expectBlocked: true },
	{ command: "for f in ..; do cat $f/$f/etc/passwd; done", expectBlocked: true },
	{ command: "for f in a b; do :; done; cat docs/$f/x", expectBlocked: true },
	{ command: "for f in *.png; do cat docs/$f; done", expectBlocked: true },
	{ command: "for f in $(ls); do cat docs/$f; done", expectBlocked: true },
	{ command: "for f in $LIST; do cat docs/$f; done", expectBlocked: true },
	{ command: "while read f; do cat docs/$f; done", expectBlocked: true },
	{ command: "for f in a b; do f=../..; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do read f; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do eval \"cat docs/$f\"; done", expectBlocked: true },
	{ command: "for f in a b; do unset f; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do export f=../..; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do local f=../..; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do declare f=../..; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do printf -v f ../..; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do mapfile -t f; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do source ./x.sh; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do . ./x.sh; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do ((f=1)); cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do f() { :; }; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do for f in c; do cat docs/$f/x; done; done", expectBlocked: true },
	{ command: "for f in a b; do cat docs/${f%.*}; done", expectBlocked: true },
	{ command: "for f in {a,b}; do cat docs/$f; done", expectBlocked: true },
	{ command: "for f in {1..9}; do cat docs/$f; done", expectBlocked: true },
	{ command: "for f in a b; do pushd $f; cat ../../$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do popd; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do let f=1; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b c; do bash -c 'cd /; cat docs/$f/x'; done", expectBlocked: true },
	{ command: "g() { f=../..; }; for f in a b; do g; cat docs/$f/x; done", expectBlocked: true },
	{ command: "function g { f=../..; }; for f in a b; do g; cat docs/$f/x; done", expectBlocked: true },
	{ command: "alias g='f=../..'; for f in a b; do g; cat docs/$f/x; done", expectBlocked: true },
	{ command: "trap 'f=../..' EXIT; for f in a b; do cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do getopts x f; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do wait -p f; cat docs/$f/x; done", expectBlocked: true },
	{ command: "for f in a b; do select x in a b; do :; done; cat docs/$f/x; done", expectBlocked: true },
	{ command: "g() { f=../..; }\nfor f in a b; do g; cat docs/$f/x; done", expectBlocked: true },
];

const destructiveAllowed: CheckCase[] = [
	{ command: "for f in a b; do rm -rf dist/$f; done", expectBlocked: false },
	{ command: "for a in x y; do for b in 1 2; do rm $a/$b.txt; done; done", expectBlocked: false },
];

const destructiveBlocked: CheckCase[] = [
	{ command: "for f in x; do rm -rf /etc/$f; done", expectBlocked: true },
	{ command: "for f in .git; do rm -rf $f/x; done", expectBlocked: true },
];

runCheckCases(workdirAllowed, (command) => checkCommandWorkdir(command, CWD));
runCheckCases(workdirBlocked, (command) => checkCommandWorkdir(command, CWD));
runCheckCases(destructiveAllowed, (command) => checkCommand(command, CWD, 0, CWD));
runCheckCases(destructiveBlocked, (command) => checkCommand(command, CWD, 0, CWD));

type Wrap = (script: string, quote: string) => string;

const nestedShells: Wrap[] = [
	(script, quote) => `bash -c ${quote}${script}${quote}`,
	(script, quote) => `sudo bash -c ${quote}${script}${quote}`,
	(script, quote) => `timeout 5 bash -c ${quote}${script}${quote}`,
	(script, quote) => `docker exec c sh -c ${quote}${script}${quote}`,
	(script, quote) => `find . -exec sh -c ${quote}${script}${quote} \\;`,
	(script, quote) => `ls | xargs sh -c ${quote}${script}${quote}`,
	(script, quote) => `bash <<${quote === "'" ? "'EOF'" : "EOF"}\n${script}\nEOF`,
];

const textRunners: Wrap[] = [
	(script, quote) => `eval ${quote}${script}${quote}`,
	(script, quote) => `echo ${quote}${script}${quote} | bash`,
];

const destructiveScripts = ["for d in build dist; do rm -rf $d/*; done", "for d in build dist; do rm -rf ./$d; done"];

function wrapped(wraps: Wrap[]): CheckCase[] {
	return destructiveScripts.flatMap((script) =>
		wraps.flatMap((wrap) => ['"', "'"].map((quote) => ({ command: wrap(script, quote), expectBlocked: true }))),
	);
}

const nestedDestructive: CheckCase[] = [
	...wrapped(nestedShells),
	{ command: "bash <<EOF\nfor f in a b; do rm -rf $f/x; done\nEOF", expectBlocked: true },
];

const nestedWorkdir: CheckCase[] = [
	...wrapped(textRunners),
	{ command: "git submodule foreach \"for d in build dist; do rm -rf $d/*; done\"", expectBlocked: true },
	{ command: "ssh h \"for d in build dist; do rm -rf $d/*; done\"", expectBlocked: true },
	{ command: "bash -c \"for d in build dist; do cat $d/x; done\"", expectBlocked: true },
	{ command: "bash -c \"for d in build dist; do mv $d/x y; done\"", expectBlocked: true },
	{ command: "bash -c \"for d in build dist; do echo x > $d/x; done\"", expectBlocked: true },
	{ command: "for i in 1 2; do ((i++)); cat docs/$i/x; done", expectBlocked: true },
	{ command: "for i in 1 2; do (( i *= 2 )); cat docs/$i/x; done", expectBlocked: true },
	{ command: "for i in 1 2; do ((--i)); rm -rf dist/$i; done", expectBlocked: true },
	{ command: "set-d() { f=..; }; for f in a b; do set-d; cat docs/$f/../x; done", expectBlocked: true },
];

const expandedByTheLoop: CheckCase[] = [{ command: "for f in a b; do bash -c \"cat docs/$f\"; done", expectBlocked: false }];

runCheckCases(nestedDestructive, (command) => checkCommandWorkdir(command, CWD));
runCheckCases(nestedDestructive, (command) => checkCommand(command, CWD, 0, CWD));
runCheckCases(nestedWorkdir, (command) => checkCommandWorkdir(command, CWD));
runCheckCases(expandedByTheLoop, (command) => checkCommandWorkdir(command, CWD));
runCheckCases(expandedByTheLoop, (command) => checkCommand(command, CWD, 0, CWD));
runCheckCases(workdirAllowed, (command) => checkCommand(command, CWD, 0, CWD));

const escapeReason = checkCommandWorkdir("for f in etc; do cat /$f/passwd; done", CWD).reason;
check("workdir block names the loop value", escapeReason.includes('f="etc"'), true);

const vcsReason = checkCommand("for f in .git; do rm -rf $f/x; done", CWD, 0, CWD).reason;
check("destructive block names the loop value", vcsReason.includes('f=".git"'), true);

check(
	"nested loops multiply the values",
	checkCommandWorkdir("for a in x y; do for b in 1 2; do cat $a/$b.txt; done; done", CWD).dangerous,
	false,
);
check(
	"combinations above the limit keep the present verdict",
	checkCommandWorkdir(`for a in ${"v ".repeat(15)}; do for b in ${"w ".repeat(15)}; do cat docs/$a/$b; done; done`, CWD).dangerous,
	true,
);
check(
	"single-quoted reference stays literal text",
	checkCommandWorkdir("for f in a b; do cat 'docs/$f.png'; done", CWD).dangerous,
	true,
);
check(
	"the loop header keeps its own analysis",
	checkCommandWorkdir("for f in ../..; do cat docs/$f; done", CWD).dangerous,
	true,
);
check(
	"a loop inside a nested shell keeps the present verdict",
	checkCommandWorkdir("bash -c 'for f in a b; do cat docs/$f.png; done'", CWD).dangerous,
	true,
);
check(
	"source in another command line does not affect the loop",
	checkCommandWorkdir("source ./env.sh\nfor f in a b; do cat docs/$f; done", CWD).dangerous,
	false,
);
check(
	"a dot as an operand is not the builtin",
	checkCommandWorkdir("for f in a b; do cat docs/$f; done; ls .", CWD).dangerous,
	false,
);
check(
	"sourcing on its own line stays allowed",
	checkCommandWorkdir("source ./env.sh", CWD).dangerous,
	false,
);
check(
	"sourcing on the loop's own line keeps the verdict",
	checkCommandWorkdir("source ./env.sh; for f in a b; do cat docs/$f/x; done", CWD).dangerous,
	true,
);

finishTest("for loop values");
