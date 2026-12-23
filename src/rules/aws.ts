/** Detects destructive AWS CLI operations (`aws s3 rm`, `aws ec2 terminate-instances`, ...). */

import { AWS_DESTRUCTIVE_SUBCOMMANDS } from "../config";
import { candidateSubcommandParts, collectPositionalParts, matchLongestSubcommand } from "./args";
import { isEscapedOrQuotedOperator } from "../tokenizer";
import { type CheckResult, SAFE, block } from "./types";

const AWS_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"--profile",
	"--region",
	"--output",
	"--endpoint-url",
	"--query",
	"--color",
	"--ca-bundle",
	"--cli-read-timeout",
	"--cli-connect-timeout",
	"--cli-binary-format",
]);

export function checkAws(tokens: string[], i: number): CheckResult {
	let end = i + 1;
	while (end < tokens.length) {
		const token = tokens[end]!;
		if (
			(token === "|" || token === ";" || token === "&&" || token === "||" || token === "&" || token === "(" || token === ")") &&
			!isEscapedOrQuotedOperator(tokens, end)
		) {
			if ((token === "(" || token === ")") && tokens[end - 1] === "$") {
				end++;
				continue;
			}
			if (token === ")" && end > i && tokens[end - 1] !== ")" && tokens.slice(i + 1, end).some((t) => t === "$")) {
				end++;
				continue;
			}
			break;
		}
		end++;
	}
	let legacy = i + 1;
	while (legacy < end && tokens[legacy]!.startsWith("--")) legacy++;
	const legacySub = matchLongestSubcommand(collectPositionalParts(tokens, legacy, 3), AWS_DESTRUCTIVE_SUBCOMMANDS);
	if (legacySub !== null) return block(`destructive AWS CLI operation: aws ${legacySub}`);
	for (const candidate of candidateSubcommandParts(tokens, i + 1, end, 3, AWS_GLOBAL_VALUE_OPTIONS)) {
		const sub = matchLongestSubcommand(candidate.parts, AWS_DESTRUCTIVE_SUBCOMMANDS);
		if (sub !== null) return block(`destructive AWS CLI operation: aws ${sub}`);
	}
	return SAFE;
}
