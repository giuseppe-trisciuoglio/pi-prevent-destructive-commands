import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const output = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
	cwd: repoRoot,
	encoding: "utf8",
});
const [result] = Object.values(
	JSON.parse(output) as Record<string, { files: Array<{ path: string }> }>,
);

assert.ok(result, "npm pack did not return package contents");

const paths = result.files.map((file) => file.path);
const rootFiles = new Set(["package.json", "README.md", "CHANGELOG.md", "LICENSE"]);
const unexpected = paths.filter((filePath) => !rootFiles.has(filePath) && !filePath.startsWith("src/"));

assert.deepEqual(unexpected, [], `Unexpected files in npm package: ${unexpected.join(", ")}`);
assert.ok(paths.includes("src/index.ts"), "src/index.ts is missing from the npm package");

console.log(`PASS  npm package contains ${paths.length} allowed files, including src/index.ts`);
