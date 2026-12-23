/** Detects destructive AWS CLI operations (`aws s3 rm`, `aws ec2 terminate-instances`, ...). */

import { AWS_DESTRUCTIVE_SUBCOMMANDS } from "../config";
import { candidateSubcommandParts, collectPositionalParts, matchLongestSubcommand, subcommandSegmentEnd } from "./args";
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
	const end = subcommandSegmentEnd(tokens, i + 1);
	let legacy = i + 1;
	while (legacy < end && tokens[legacy]!.startsWith("--")) legacy++;
	const legacySub = matchLongestSubcommand(collectPositionalParts(tokens, legacy, 3), AWS_DESTRUCTIVE_SUBCOMMANDS);
	if (legacySub !== null) return block(`destructive AWS CLI operation: aws ${legacySub}`);
	for (const candidate of candidateSubcommandParts(tokens, i + 1, end, 3, AWS_GLOBAL_VALUE_OPTIONS, "", AWS_DESTRUCTIVE_SUBCOMMANDS)) {
		const sub = matchLongestSubcommand(candidate.parts, AWS_DESTRUCTIVE_SUBCOMMANDS);
		if (sub !== null) return block(`destructive AWS CLI operation: aws ${sub}`);
	}
	return SAFE;
}
