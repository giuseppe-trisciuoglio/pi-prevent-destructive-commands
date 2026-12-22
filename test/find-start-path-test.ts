import assert from "node:assert/strict";
import { join } from "node:path";
import { checkCommand, checkTokens } from "../src/checker";
import { runCheckCases } from "./helpers";

async function main(): Promise<void> {
	const root = "/home/user/projects/demo";
	const outside = "/home/user/other";

	{
		// Safe: default start path and explicit in-boundary paths.
		assert.equal(checkTokens(["find", ".", "-name", "*.ts"], root).dangerous, false);
		assert.equal(checkTokens(["find", "src", "test", "-type", "f"], root).dangerous, false);
		assert.equal(checkTokens(["find"], root).dangerous, false);
		assert.equal(
			checkTokens(["find", join(root, "src"), "-maxdepth", "1"], root).dangerous,
			false,
		);

		// Unsafe: search roots outside the working directory.
		assert.equal(checkTokens(["find", "/etc"], root).dangerous, true);
		assert.equal(checkTokens(["find", ".."], root).dangerous, true);
		assert.equal(checkTokens(["find", "~"], root).dangerous, true);
		assert.equal(checkTokens(["find", outside], root).dangerous, true);
		assert.equal(checkTokens(["find", join(outside, "x")], root).dangerous, true);

		assert.equal(checkTokens(["find", "/tmp/*"], root).dangerous, false);
		assert.equal(checkTokens(["find", join(root, "src", "*")], root).dangerous, false);
		assert.equal(checkTokens(["find", "/etc/*"], root).dangerous, true);
		assert.equal(checkTokens(["find", join(outside, "*")], root).dangerous, true);
		assert.equal(checkTokens(["find", "../*"], root).dangerous, true);

		// Unsafe: a preceding unresolved `cd` makes relative start paths unverifiable.
		assert.equal(checkTokens(["cd", "-", ";", "find", "."], root).dangerous, true);

		// `cd` inside the boundary still resolves relative starts correctly.
		assert.equal(checkTokens(["cd", "src", "&&", "find", "."], root).dangerous, false);
		// A `cd` that escapes the boundary makes even `.` unsafe.
		assert.equal(checkTokens(["cd", "..", "&&", "find", "."], root).dangerous, true);
		assert.equal(checkTokens(["cd", "src", "&&", "find", ".."], root).dangerous, false);

		// -exec analysis keeps working alongside the new check.
		assert.equal(
			checkTokens(["find", outside, "-maxdepth", "1", "-exec", "rm", "{}", "\\;"], root)
				.dangerous,
			true,
		);

		runCheckCases([
			{ command: "find . \\( -name a \\) -print", expectBlocked: false },
			{ command: "find . \\( -path ./node_modules -prune \\) -o -name '*.ts' -print", expectBlocked: false },
			{ command: "find src \\( -name a -o -name b \\) -exec cat {} +", expectBlocked: false },
			{ command: "find src \\( -name a -o -name b \\) -exec cat {} \\;", expectBlocked: false },
			{ command: "find src '(' -name a -o -name b ')' -exec cat {} +", expectBlocked: false },
			{ command: "find src \"(\" -name a -o -name b \")\" -exec cat {} +", expectBlocked: false },
			{ command: "find src \\( -name a \\) \\( -name b \\) -print", expectBlocked: false },
			{ command: "find src \\( \\( -name a -o -name b \\) -a -type f \\) -print", expectBlocked: false },
			{ command: "find src \\( -name a \\) -print0 | xargs -0 grep x", expectBlocked: false },
			{ command: "find /etc \\( -name a \\) -print", expectBlocked: true },
			{ command: "find src \\( -name a \\) -exec rm -rf /etc {} +", expectBlocked: true },
			{ command: "find .. \\( -name a \\) -delete", expectBlocked: true },
			{ command: "cd /etc && find . \\( -name a \\) -print", expectBlocked: true },
			{ command: "(cd /etc; find . -name a -delete)", expectBlocked: true },
			{ command: "cd /etc && find \\( -name a \\) -print", expectBlocked: true },
			{ command: "find \\( -name a \\) -print", expectBlocked: false },
			{ command: "echo '('\nshutdown now", expectBlocked: true },
			{ command: "echo '('\ncd\nrm -rf build", expectBlocked: true },
			{ command: "find src \\( -name a \\) ; rm -rf /etc", expectBlocked: true },
		], (command) => checkCommand(command, root));

		console.log("find start path tests passed");
	}
}

main();
