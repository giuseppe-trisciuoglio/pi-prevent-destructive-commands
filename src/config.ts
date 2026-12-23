/**
 * Configuration for the "prevent-destructive-commands" extension.
 *
 * Faithful port of the Claude hook `prevent-destructive-commands.py`:
 * all blacklists and behavior flags live here, so modifying this single
 * file is enough to tune the protection.
 */

// =============================================================================
// Command Categories
// =============================================================================

/**
 * Commands that receive paths as arguments: their targets are validated
 * against the current working directory.
 */
export const PATH_SENSITIVE_COMMANDS: ReadonlySet<string> = new Set([
	"rm",
	"unlink",
	"rmdir",
	"shred",
	"del",
	"erase",
]);

/**
 * Commands that read file content: used to detect access to sensitive
 * files (e.g., `.env`, SSH keys, credentials).
 */
export const FILE_READING_COMMANDS: ReadonlySet<string> = new Set([
	"cat",
	"less",
	"more",
	"head",
	"tail",
	"grep",
	"egrep",
	"fgrep",
	"awk",
	"sed",
	"cut",
	"sort",
	"uniq",
	"xxd",
	"hexdump",
	"strings",
	"base64",
	"openssl",
	"jq",
	"yq",
	"bat",
	"tac",
	"nl",
	"od",
	"rev",
]);

export const NULL_DEVICE_READ_COMMANDS: ReadonlySet<string> = new Set([
	"grep",
	"egrep",
	"fgrep",
	"cat",
	"diff",
	"cmp",
	"wc",
	"head",
	"tail",
]);

/**
 * File name patterns considered sensitive. Matching is case-insensitive
 * and checks both `includes` and `endsWith`, as in the original Claude plugin.
 */
export const SENSITIVE_FILE_PATTERNS: readonly string[] = [
	// Environment files
	".env",
	".env.local",
	".env.production",
	".env.development",
	".env.test",
	".env.staging",
	".envrc",
	// SSH keys
	"id_rsa",
	"id_dsa",
	"id_ecdsa",
	"id_ed25519",
	"id_rsa.pub",
	"id_dsa.pub",
	"id_ecdsa.pub",
	"id_ed25519.pub",
	"authorized_keys",
	"known_hosts",
	// AWS credentials
	"credentials",
	"config",
	// Database credentials
	".pgpass",
	".my.cnf",
	".netrc",
	// Package registry
	".npmrc",
	".pypirc",
	"pip.conf",
	// Other secrets
	".htpasswd",
	"vault-password",
	"secret",
	"secrets",
	"secret.json",
	"secrets.json",
	"secret.yaml",
	"secrets.yaml",
	"secret.yml",
	"secrets.yml",
	// Private keys
	".key",
	".pem",
	".p12",
	".pfx",
	".pkcs12",
	"private_key",
	"private-key",
];

// =============================================================================
// Non-git Version Control
// =============================================================================

/**
 * Destructive subcommands per non-git VCS CLI, including documented aliases
 * (`svn del`/`remove`/`rm`, `hg clean`, `fossil delete`).
 */
export const VCS_DESTRUCTIVE_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["svn", new Set(["delete", "del", "remove", "rm", "revert"])],
	["hg", new Set(["strip", "purge", "clean", "rollback"])],
	["p4", new Set(["obliterate", "delete"])],
	["fossil", new Set(["rm", "delete", "purge"])],
]);

/** What each destructive subcommand loses, keyed by `<cli> <canonical subcommand>`. */
export const VCS_SUBCOMMAND_EFFECTS: ReadonlyMap<string, string> = new Map([
	["svn delete", "files are deleted from the working copy or repository"],
	["svn revert", "local changes are discarded"],
	["hg strip", "history is removed"],
	["hg purge", "untracked files are deleted"],
	["hg rollback", "the last transaction is undone and history is removed"],
	["p4 obliterate", "files and history are permanently removed from the depot"],
	["p4 delete", "files are deleted from the depot"],
	["fossil rm", "files are removed from the checkout"],
	["fossil purge", "history is permanently removed"],
]);

/** Maps a documented alias to the subcommand name used in {@link VCS_SUBCOMMAND_EFFECTS}. */
export const VCS_SUBCOMMAND_ALIASES: ReadonlyMap<string, string> = new Map([
	["svn del", "svn delete"],
	["svn remove", "svn delete"],
	["svn rm", "svn delete"],
	["hg clean", "hg purge"],
	["fossil delete", "fossil rm"],
]);

// =============================================================================
// Package Registry Removals
// =============================================================================

/**
 * Subcommand path that removes or yanks a published version, per CLI. Each
 * entry is matched stage by stage (`dotnet` needs `nuget` then `delete`).
 */
export const REGISTRY_DESTRUCTIVE_PATHS: ReadonlyMap<string, readonly string[]> = new Map([
	["npm", ["unpublish"]],
	["pnpm", ["unpublish"]],
	["cargo", ["yank"]],
	["gem", ["yank"]],
	["dotnet", ["nuget", "delete"]],
]);

/** CLIs whose yank is reversible with `--undo`, which is therefore allowed. */
export const REGISTRY_UNDO_COMMANDS: ReadonlySet<string> = new Set(["cargo", "gem"]);

// =============================================================================
// Destructive IaC / Cloud CLIs
// =============================================================================

export interface CloudSubcommandPath {
	readonly stages: readonly ReadonlySet<string>[];
	readonly effect: string;
}

export interface CloudRule {
	readonly paths: readonly CloudSubcommandPath[];
	readonly triggerWords?: readonly string[];
	readonly applyDestroyFlag?: boolean;
	readonly effect: string;
}

const DESTROY: ReadonlySet<string> = new Set(["destroy"]);

/** Destructive-verb rules per cloud / IaC CLI, keyed by the command word. */
function terraformLikePaths(stateEffect: string, workspaceEffect: string, destroyEffect: string): readonly CloudSubcommandPath[] {
	return [
		{ stages: [DESTROY], effect: destroyEffect },
		{ stages: [new Set(["state"]), new Set(["rm"])], effect: stateEffect },
		{ stages: [new Set(["workspace"]), new Set(["delete"])], effect: workspaceEffect },
	];
}

const FLY_PATHS: readonly CloudSubcommandPath[] = [
	{ stages: [new Set(["apps", "app"]), new Set(["destroy", "delete", "remove", "rm"])], effect: "destroys the Fly.io app and its machines" },
	{ stages: [new Set(["machine", "machines", "m"]), new Set(["destroy", "remove", "rm"])], effect: "destroys a Fly.io machine" },
	{ stages: [new Set(["volumes", "volume", "vol", "v"]), new Set(["destroy", "delete", "rm"])], effect: "destroys a Fly.io volume and its data" },
];

export const CLOUD_RULES: ReadonlyMap<string, CloudRule> = new Map<string, CloudRule>([
	[
		"terraform",
		{
			paths: terraformLikePaths("removes items from the Terraform state", "deletes the Terraform workspace and its state", "destroys every resource managed by the Terraform state"),
			applyDestroyFlag: true,
			effect: "destroys every resource managed by the Terraform state",
		},
	],
	[
		"tofu",
		{
			paths: terraformLikePaths("removes items from the OpenTofu state", "deletes the OpenTofu workspace and its state", "destroys every resource managed by the OpenTofu state"),
			applyDestroyFlag: true,
			effect: "destroys every resource managed by the OpenTofu state",
		},
	],
	[
		"pulumi",
		{
			paths: [
				{ stages: [DESTROY], effect: "destroys every resource of the Pulumi stack" },
				{ stages: [new Set(["stack"]), new Set(["rm"])], effect: "deletes the Pulumi stack and its state history" },
			],
			effect: "destroys every resource of the Pulumi stack",
		},
	],
	["cdk", { paths: [{ stages: [DESTROY], effect: "destroys the deployed CloudFormation stacks" }], effect: "destroys the deployed CloudFormation stacks" }],
	["serverless", { paths: [{ stages: [new Set(["remove"])], effect: "removes the deployed Serverless service and its resources" }], effect: "removes the deployed Serverless service and its resources" }],
	["sls", { paths: [{ stages: [new Set(["remove"])], effect: "removes the deployed Serverless service and its resources" }], effect: "removes the deployed Serverless service and its resources" }],
	["wrangler", { paths: [{ stages: [new Set(["delete"])], effect: "deletes the deployed Cloudflare Worker" }], effect: "deletes the deployed Cloudflare Worker" }],
	["fly", { paths: FLY_PATHS, effect: "destroys the Fly.io app and its machines" }],
	["flyctl", { paths: FLY_PATHS, effect: "destroys the Fly.io app and its machines" }],
	["vercel", { paths: [{ stages: [new Set(["rm", "remove"])], effect: "removes Vercel projects or deployments" }], effect: "removes Vercel projects or deployments" }],
	["kubectl", { paths: [{ stages: [new Set(["delete"])], effect: "deletes Kubernetes resources from the cluster" }], effect: "deletes Kubernetes resources from the cluster" }],
	["helm", { paths: [{ stages: [new Set(["uninstall", "delete", "un", "del"])], effect: "uninstalls the Helm release and deletes its resources" }], effect: "uninstalls the Helm release and deletes its resources" }],
	["gcloud", { paths: [], triggerWords: ["delete"], effect: "deletes Google Cloud resources" }],
	["az", { paths: [], triggerWords: ["delete", "purge"], effect: "deletes or permanently purges Azure resources" }],
]);

// =============================================================================
// AWS / Docker Destructive Operations
// =============================================================================

/**
 * Destructive AWS CLI subcommands, matched as "<service> <operation>".
 */
export const AWS_DESTRUCTIVE_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"s3 rm",
	"s3 mv",
	"s3 rb",
	"s3api delete-object",
	"s3api delete-objects",
	"s3api delete-bucket",
	"ec2 terminate-instances",
	"ec2 delete-security-group",
	"ec2 delete-vpc",
	"ec2 delete-subnet",
	"ec2 delete-volume",
	"ec2 delete-snapshot",
	"ec2 delete-key-pair",
	"rds delete-db-instance",
	"rds delete-db-cluster",
	"rds delete-db-snapshot",
	"rds delete-db-cluster-snapshot",
	"rds delete-db-parameter-group",
	"rds delete-db-subnet-group",
	"rds delete-db-security-group",
	"rds delete-global-cluster",
	"dynamodb delete-table",
	"lambda delete-function",
	"lambda delete-alias",
	"lambda delete-event-source-mapping",
	"lambda delete-layer-version",
	"lambda delete-provisioned-concurrency-config",
	"lambda delete-function-concurrency",
	"lambda delete-function-url-config",
	"lambda delete-code-signing-config",
	"iam delete-user",
	"iam delete-role",
	"iam delete-policy",
	"cloudformation delete-stack",
	"cloudformation delete-stack-instances",
	"cloudformation delete-stack-set",
	"cloudformation delete-change-set",
	"eks delete-cluster",
	"ecs delete-cluster",
	"ecs delete-service",
	"secretsmanager delete-secret",
	"kms schedule-key-deletion",
	"kms disable-key",
	"sns delete-topic",
	"sqs delete-queue",
]);

/** Destructive Docker subcommands in legacy form (`docker rm`). */
export const DOCKER_DESTRUCTIVE_SUBCOMMANDS: ReadonlySet<string> = new Set(["rm", "rmi"]);

/** Destructive Docker subcommands in modern form (`docker container rm`). */
export const DOCKER_DESTRUCTIVE_COMPOUND: ReadonlySet<string> = new Set([
	"container rm",
	"image rm",
	"volume rm",
	"network rm",
	"container prune",
	"image prune",
	"volume prune",
	"network prune",
	"system prune",
	"builder prune",
]);

// =============================================================================
// GitHub CLI Destructive Operations
// =============================================================================

/**
 * HTTP methods that make a GitHub API call destructive (resource deletion).
 * Checked for `gh api` in every flag spelling `gh` accepts (`-X DELETE`,
 * `-XDELETE`, `-X=DELETE`, `--method DELETE`, `--method=DELETE`, any case) and
 * for generic HTTP clients (`HTTP_CLIENT_COMMANDS`) aimed at GitHub API hosts.
 * A method that cannot be resolved statically (variable, substitution) is
 * treated as destructive.
 */
export const GH_DESTRUCTIVE_METHODS: ReadonlySet<string> = new Set(["DELETE"]);

/**
 * Generic HTTP clients checked for destructive requests to GitHub API hosts
 * (`api.github.com`, `uploads.github.com`, `*.githubusercontent.com`).
 */
export const HTTP_CLIENT_COMMANDS: ReadonlySet<string> = new Set([
	"curl",
	"wget",
	"http",
	"https",
	"xh",
	"xhs",
]);

export const NETWORK_GUARD_CLIENTS: ReadonlySet<string> = new Set([
	"curl",
	"wget",
	"http",
	"https",
	"xh",
	"xhs",
	"ssh",
	"scp",
	"sftp",
	"rsync",
]);

export interface CommandStringOptionSpec {
	long: ReadonlySet<string>;
	short: string;
	shortValueLetters: string;
}

export const COMMAND_STRING_OPTIONS: ReadonlyMap<string, CommandStringOptionSpec> = new Map([
	["flock", { long: new Set(["--command"]), short: "c", shortValueLetters: "wE" }],
	["env", { long: new Set(["--split-string"]), short: "S", shortValueLetters: "auCP" }],
]);

/**
 * GraphQL mutation name prefixes treated as destructive when sent to the
 * GitHub GraphQL API (`deleteRef`, `deleteRepository`, `removeOutsideCollaborator`,
 * `archiveRepository`, `transferIssue`, ...). A prefix matches only when the next
 * character is uppercase.
 */
export const GH_GRAPHQL_DESTRUCTIVE_MUTATION_PREFIXES: readonly string[] = [
	"delete",
	"remove",
	"archive",
	"transfer",
];

/**
 * Destructive GraphQL mutations that do not match a prefix above.
 * `updateRefs` can delete refs (all-zero `afterOid`).
 */
export const GH_GRAPHQL_DESTRUCTIVE_MUTATIONS: ReadonlySet<string> = new Set(["updateRefs"]);

/**
 * Destructive `gh` subcommands, matched as "<noun> <verb>".
 */
export const GH_DESTRUCTIVE_SUBCOMMANDS: ReadonlySet<string> = new Set([
	"repo delete",
	"repo rename",
	"release delete",
	"gist delete",
	"secret delete",
	"variable delete",
	"label delete",
	"workflow disable",
	"run delete",
]);

// =============================================================================
// Wrapper / Delegation Commands
// =============================================================================

/**
 * Wrapper commands that delegate to the real command in the next token
 * (e.g., `sudo rm`, `env -i rm`, `timeout 10 rm`). These are skipped during analysis.
 */
export const WRAPPER_COMMANDS: ReadonlySet<string> = new Set([
	"sudo",
	"env",
	"nice",
	"nohup",
	"timeout",
	"ionice",
	"time",
	"stdbuf",
	"setsid",
	"doas",
	"flock",
	"caffeinate",
	"watch",
	"command",
]);

/**
 * Commands that power off or reboot the host. They are ordinary English words,
 * so they are only blocked when they are the command being run, never when
 * they appear as an argument (`grep shutdown src/`).
 */
export const POWER_COMMANDS: ReadonlySet<string> = new Set(["shutdown", "reboot", "poweroff", "halt"]);

export const SYSTEMCTL_POWER_VERBS: ReadonlySet<string> = new Set([
	"reboot",
	"poweroff",
	"halt",
	"kexec",
	"soft-reboot",
	"suspend",
	"hibernate",
	"hybrid-sleep",
	"suspend-then-hibernate",
]);

export const SYSTEMCTL_VALUE_OPTIONS: ReadonlySet<string> = new Set([
	"-H", "--host",
	"-M", "--machine",
	"-C", "--capsule",
	"-t", "--type",
	"--state",
	"-p", "--property",
	"-P",
	"--job-mode",
	"--check-inhibitors",
	"--wait-timeout",
	"--kill-who",
	"--kill-whom",
	"--kill-value",
	"--kill-subgroup",
	"-s", "--signal",
	"--what",
	"--message",
	"--root",
	"--image",
	"--image-policy",
	"--preset-mode",
	"-n", "--lines",
	"-o", "--output",
	"--boot-loader-menu",
	"--boot-loader-entry",
	"--reboot-argument",
	"--kernel-cmdline",
	"--timestamp",
	"--drop-in",
	"--when",
	"--json",
	"--legend",
]);

export const SYSTEMCTL_FLAG_OPTIONS: ReadonlySet<string> = new Set([
	"-a", "--all",
	"-r", "--recursive",
	"--reverse",
	"--after",
	"--before",
	"--with-dependencies",
	"-l", "--full",
	"--value",
	"--show-types",
	"-T", "--show-transaction",
	"--fail",
	"-i",
	"--dry-run",
	"-q", "--quiet",
	"-v", "--verbose",
	"--no-warn",
	"--no-block",
	"--wait",
	"--failed",
	"--no-wall",
	"--global",
	"--no-reload",
	"-f", "--force",
	"--now",
	"--runtime",
	"--vendor",
	"--firmware-setup",
	"--kernel-cmdline-reuse",
	"--plain",
	"--mkdir",
	"--read-only",
	"--stdin",
	"--system",
	"--user",
	"--no-pager",
	"--no-legend",
	"--no-ask-password",
	"-h", "--help",
	"--version",
	"--marked",
	"--irreversible",
	"--ignore-dependencies",
	"--ignore-inhibitors",
]);

export const COMMAND_LAUNCHERS: ReadonlySet<string> = new Set([
	"sudo", "env", "timeout", "nice", "nohup", "ionice", "time", "xargs", "parallel", "command", "exec", "builtin",
	"nsenter", "unshare", "chroot", "runuser", "su", "sg", "pkexec", "doas", "run0", "gosu", "su-exec", "setpriv", "capsh",
	"systemd-run", "systemd-inhibit", "setsid", "stdbuf", "unbuffer", "flock", "lockf", "strace", "ltrace", "valgrind",
	"taskset", "chrt", "numactl", "prlimit", "setarch", "arch", "cgexec", "ip", "ssh", "sshpass", "busybox", "toybox",
	"watch", "caffeinate", "chronic", "script", "xvfb-run", "fakeroot", "firejail", "bwrap", "proot", "tini", "dumb-init", "chpst",
]);

/**
 * Commands that execute the first non-flag positional argument as a command,
 * given as a quoted string to be re-tokenized (e.g., `watch "rm foo"`).
 */
export const QUOTED_COMMAND_WRAPPERS: ReadonlySet<string> = new Set([
	"watch",
	"strace",
	"ltrace",
]);

/** Shell invocations within which to recurse for the `-c` argument. */
export const SHELL_COMMANDS: ReadonlySet<string> = new Set([
	"bash",
	"sh",
	"zsh",
	"fish",
	"dash",
	"ksh",
]);

/** Commands that pipe their arguments as a new command. */
export const DELEGATION_COMMANDS: ReadonlySet<string> = new Set(["xargs", "parallel"]);

/**
 * Commands for which a heredoc on the command line means the body is *executed*
 * (as a shell script, program, editor script, remote command, …) rather than
 * being consumed as plain data. When one of these appears on a command line
 * that carries a heredoc, the body is still analyzed as a command; otherwise
 * the body is treated as data and skipped. Shells and delegation commands are
 * included automatically. Kept deliberately generous: listing a harmless
 * command here only costs some analysis of the body, never a bypass.
 */
export const HEREDOC_EXECUTOR_COMMANDS: ReadonlySet<string> = new Set([
	...SHELL_COMMANDS,
	...DELEGATION_COMMANDS,
	".",
	"eval",
	"exec",
	"source",
	"awk",
	"sed",
	"ed",
	"ex",
	"python",
	"python2",
	"python3",
	"node",
	"ruby",
	"perl",
	"php",
	"lua",
	"Rscript",
	"osascript",
	"powershell",
	"pwsh",
	"expect",
	"ssh",
	"crontab",
	"sqlite3",
	"psql",
	"mysql",
	"mariadb",
]);

/** `find` flags that delegate execution. */
export const FIND_EXEC_FLAGS: ReadonlySet<string> = new Set([
	"-exec",
	"-execdir",
	"-ok",
	"-okdir",
]);

export const FIND_NAME_PATH_TESTS: ReadonlySet<string> = new Set([
	"-name",
	"-iname",
	"-path",
	"-ipath",
	"-wholename",
	"-regex",
	"-iregex",
]);

export const STRING_EXECUTOR_COMMANDS: ReadonlySet<string> = new Set([
	...SHELL_COMMANDS,
	...QUOTED_COMMAND_WRAPPERS,
	...DELEGATION_COMMANDS,
	"eval",
	"exec",
	".",
	"source",
	"ssh",
	"su",
	"script",
	"tmux",
	"screen",
	"docker",
	"podman",
	"kubectl",
	"find",
	"npx",
	"npm",
	"pnpm",
	"yarn",
	"bunx",
	"concurrently",
	"hyperfine",
	"entr",
	"nodemon",
	"git",
	"awk",
	"sed",
	"ed",
	"ex",
	"python",
	"python2",
	"python3",
	"node",
	"nodejs",
	"bun",
	"deno",
	"ruby",
	"perl",
	"php",
	"lua",
	"Rscript",
	"osascript",
	"powershell",
	"pwsh",
	"expect",
	"crontab",
]);

/**
 * Shell operators recognized as token separators by the tokenizer.
 * Must stay aligned with `tokenizer.ts`.
 *
 * `{` and `}` are deliberately excluded: forcing them to always split as
 * standalone tokens broke the `find -exec ... {} \;` placeholder, which
 * must survive tokenization as a single `"{}"` token (real shells only
 * treat `{`/`}` specially as whitespace-delimited reserved words starting
 * a compound command, not when glued together like this).
 */
export const SHELL_OPERATORS: ReadonlySet<string> = new Set([
	"|",
	";",
	"&&",
	"||",
	"&",
	"(",
	")",
	">",
	"<",
	">>",
	"<<",
	"2>",
	"2>>",
]);

// =============================================================================
// Behavior Flags
// =============================================================================

/**
 * If `true`, also blocks `git add` and `git commit`.
 * Consistent with projects where the agent should not create commits autonomously.
 */
export const ENABLE_GIT_ADD_COMMIT_BLOCK = true;

/**
 * If `true`, blocks file reading commands (`cat`, `grep`, ...) when they
 * target sensitive files (`.env`, SSH keys, credentials).
 *
 * Disabled by default: the original plugin's substring matching is very noisy
 * in a coding workflow (e.g., "config" matches tsconfig, vite.config, next.config;
 * ".env" matches .environment.ts). Enable only if needed, aware of the false
 * positives, or refine the patterns below (e.g., remove generic "config"/"secret"
 * and keep only forms with extensions).
 */
export const ENABLE_SENSITIVE_FILE_CHECK = false;

/** Maximum nesting depth before considering the command obfuscated. */
export const MAX_NESTING_DEPTH = 5;

// ─── Read-only locations and write redirects ─────────────────────────────────

/**
 * Directory delle skill installate, fuori dalla workdir di qualsiasi progetto.
 * L'agente deve poterle leggere (le skill sono istruzioni che pi carica a
 * runtime), ma non scriverci: sono un canale di persistenza. I path sono
 * relativi alla home dell'utente e vengono risolti in `rules/path-utils.ts`.
 */
export const SKILL_ROOT_RELATIVE_PATHS: readonly string[] = [
	"~/.agents/skills",
	"~/.pi/skills",
];

/**
 * Version control metadata directory names. A path segment equal to one of them
 * (compared case-insensitively) at any depth below the working directory is
 * read-only for the agent (see `rules/path-utils.ts`).
 */
export const VCS_METADATA_DIRECTORIES: readonly string[] = [".git", ".hg", ".svn"];

/**
 * Operatori di redirect che scrivono su file: il token immediatamente
 * successivo è il path di destinazione e va protetto.
 */
export const WRITE_REDIRECT_OPERATORS: ReadonlySet<string> = new Set([
	">",
	">>",
	"2>",
	"2>>",
	"&>",
	"&>>",
]);

// =============================================================================
// Data-store guards (redis-cli, psql, mysql, sqlite3)
// =============================================================================

/** The Redis CLI binary. */
export const REDIS_CLI_COMMAND = "redis-cli";

/** Redis commands that wipe data; matched case-insensitively as the command word of `redis-cli`. */
export const REDIS_DESTRUCTIVE_COMMANDS: ReadonlySet<string> = new Set(["FLUSHALL", "FLUSHDB"]);

/** How one SQL command-line client receives SQL and which options consume a value. */
export interface SqlClientSpec {
	/** Short option letters whose value is SQL text (`-c`, `-e`). */
	inlineShort: string;
	/** Long option names whose value is SQL text. */
	inlineLong: readonly string[];
	/** Short option letters whose value is a SQL file (`-f`). */
	fileShort: string;
	/** Long option names whose value is a SQL file. */
	fileLong: readonly string[];
	/** Other short option letters that take a value (attached or the next token). */
	valueShort: string;
	/** Short option letters whose value may only be attached (mysql `-p` takes its password attached, never as the next token). */
	attachedOnlyShort: string;
	/** Other long option names that take a separate value. */
	valueLong: ReadonlySet<string>;
	/** Options that only print information: no SQL is read from stdin. */
	infoFlags: ReadonlySet<string>;
	/** `true` when every option is spelled with a single dash and no clusters exist (`sqlite3 -cmd`). */
	singleDashLong: boolean;
	/** `true` when positionals after the first (the database file) are SQL or dot-commands. */
	positionalSql: boolean;
}

const MYSQL_CLIENT_SPEC: SqlClientSpec = {
	inlineShort: "e",
	inlineLong: ["execute", "init-command"],
	fileShort: "",
	fileLong: [],
	valueShort: "uhPDSO",
	attachedOnlyShort: "p",
	valueLong: new Set(["user", "host", "port", "database", "socket", "default-character-set", "protocol"]),
	infoFlags: new Set(["-V", "--version", "-?", "--help", "-I"]),
	singleDashLong: false,
	positionalSql: false,
};

/** SQL clients inspected for destructive statements, keyed by command name. */
export const SQL_CLIENTS: Readonly<Record<string, SqlClientSpec>> = {
	psql: {
		inlineShort: "c",
		inlineLong: ["command"],
		fileShort: "f",
		fileLong: ["file"],
		valueShort: "dFhLopPRTUv",
		attachedOnlyShort: "",
		valueLong: new Set([
			"dbname",
			"host",
			"port",
			"username",
			"output",
			"log-file",
			"field-separator",
			"record-separator",
			"pset",
			"set",
			"variable",
			"table-attr",
		]),
		infoFlags: new Set(["-l", "--list", "-V", "--version", "-?", "--help"]),
		singleDashLong: false,
		positionalSql: false,
	},
	mysql: MYSQL_CLIENT_SPEC,
	mariadb: MYSQL_CLIENT_SPEC,
	sqlite3: {
		inlineShort: "",
		inlineLong: ["cmd"],
		fileShort: "",
		fileLong: ["init"],
		valueShort: "",
		attachedOnlyShort: "",
		valueLong: new Set(["newline", "separator", "nullvalue", "vfs", "mmap", "maxsize", "key", "hexkey", "heap"]),
		infoFlags: new Set(["-version", "--version", "-help", "--help"]),
		singleDashLong: true,
		positionalSql: true,
	},
};

export function isMysqlClient(command: string): boolean {
	return SQL_CLIENTS[command] === MYSQL_CLIENT_SPEC;
}

/** Command names of the SQL clients in `SQL_CLIENTS`. */
export const SQL_CLIENT_COMMANDS: ReadonlySet<string> = new Set(Object.keys(SQL_CLIENTS));

export interface SqlClientLauncher {
	readonly subcommands: readonly string[];
	readonly operands: number;
	readonly valueOptions: ReadonlySet<string>;
	readonly flags: ReadonlySet<string>;
	readonly commandAfterDoubleDash?: boolean;
	readonly operandReplacingOptions?: ReadonlySet<string>;
	readonly assignments?: boolean;
	readonly unknownOptions?: "branch" | "stop";
}

function optionSet(...lists: readonly string[]): ReadonlySet<string> {
	return new Set(lists.join(" ").split(" "));
}

const DOCKER_GLOBAL_VALUES = "-H --host -c --context -l --log-level --config --tlscacert --tlscert --tlskey";
const DOCKER_GLOBAL_FLAGS = "-D --debug --tls --tlsverify";
const PODMAN_GLOBAL_VALUES = "--url --connection --identity --log-level --root --runroot";
const PODMAN_GLOBAL_FLAGS = "--remote";
const COMPOSE_GLOBAL_VALUES = "-f --file -p --project-name --profile --env-file --project-directory --parallel --progress --ansi";
const COMPOSE_GLOBAL_FLAGS = "--compatibility --dry-run --all-resources";
const EXEC_VALUES = "-u --user -e --env -w --workdir --env-file --detach-keys";
const EXEC_FLAGS = "-i --interactive -t --tty -d --detach --privileged";
const RUN_VALUES =
	"-a --attach -c --cpu-shares -e --env -h --hostname -l --label -m --memory --memory-swap --pids-limit --cpuset-cpus --health-interval --dns-search --annotation -p --publish -u --user -v --volume -w --workdir --name --network --net --network-alias --env-file --label-file --entrypoint --mount --tmpfs --platform --pull --restart --cpus --shm-size --ulimit --add-host --dns --ip --expose --link --device --gpus --ipc --pid --uts --userns --cgroupns --group-add --cap-add --cap-drop --security-opt --sysctl --log-driver --log-opt --runtime --isolation --volumes-from --cidfile --stop-signal --stop-timeout --health-cmd --detach-keys";
const RUN_FLAGS =
	"-i --interactive -t --tty -d --detach --rm -P --publish-all -q --quiet --init --privileged --read-only --sig-proxy --no-healthcheck --oom-kill-disable";
const COMPOSE_EXEC_VALUES = "-e --env -u --user -w --workdir --index";
const COMPOSE_EXEC_FLAGS = "-i --interactive -t --tty -T --no-TTY -d --detach --privileged";
const COMPOSE_RUN_VALUES =
	"-e --env -l --label -p --publish -u --user -v --volume -w --workdir --name --entrypoint --cap-add --cap-drop --pull";
const COMPOSE_RUN_FLAGS =
	"-i --interactive -t --tty -T --no-TTY -d --detach --rm -P --service-ports -q --quiet-pull --build --no-deps --use-aliases --remove-orphans";

function containerLauncher(
	subcommands: readonly string[],
	values: readonly string[],
	flags: readonly string[],
): SqlClientLauncher {
	return { subcommands, operands: 1, valueOptions: optionSet(...values), flags: optionSet(...flags) };
}

function podmanExecLauncher(subcommands: readonly string[]): SqlClientLauncher {
	return {
		...containerLauncher(
			subcommands,
			[PODMAN_GLOBAL_VALUES, EXEC_VALUES],
			[PODMAN_GLOBAL_FLAGS, EXEC_FLAGS, "-l --latest"],
		),
		operandReplacingOptions: optionSet("-l --latest"),
	};
}

export const SQL_CLIENT_LAUNCHERS: ReadonlyMap<string, readonly SqlClientLauncher[]> = new Map<string, readonly SqlClientLauncher[]>([
	[
		"docker",
		[
			containerLauncher(["exec"], [DOCKER_GLOBAL_VALUES, EXEC_VALUES], [DOCKER_GLOBAL_FLAGS, EXEC_FLAGS]),
			containerLauncher(["container", "exec"], [DOCKER_GLOBAL_VALUES, EXEC_VALUES], [DOCKER_GLOBAL_FLAGS, EXEC_FLAGS]),
			containerLauncher(["run"], [DOCKER_GLOBAL_VALUES, RUN_VALUES], [DOCKER_GLOBAL_FLAGS, RUN_FLAGS]),
			containerLauncher(["container", "run"], [DOCKER_GLOBAL_VALUES, RUN_VALUES], [DOCKER_GLOBAL_FLAGS, RUN_FLAGS]),
			containerLauncher(
				["compose", "exec"],
				[DOCKER_GLOBAL_VALUES, COMPOSE_GLOBAL_VALUES, COMPOSE_EXEC_VALUES],
				[DOCKER_GLOBAL_FLAGS, COMPOSE_GLOBAL_FLAGS, COMPOSE_EXEC_FLAGS],
			),
			containerLauncher(
				["compose", "run"],
				[DOCKER_GLOBAL_VALUES, COMPOSE_GLOBAL_VALUES, COMPOSE_RUN_VALUES],
				[DOCKER_GLOBAL_FLAGS, COMPOSE_GLOBAL_FLAGS, COMPOSE_RUN_FLAGS],
			),
		],
	],
	[
		"docker-compose",
		[
			containerLauncher(
				["exec"],
				[DOCKER_GLOBAL_VALUES, COMPOSE_GLOBAL_VALUES, COMPOSE_EXEC_VALUES],
				[DOCKER_GLOBAL_FLAGS, COMPOSE_GLOBAL_FLAGS, COMPOSE_EXEC_FLAGS],
			),
			containerLauncher(
				["run"],
				[DOCKER_GLOBAL_VALUES, COMPOSE_GLOBAL_VALUES, COMPOSE_RUN_VALUES],
				[DOCKER_GLOBAL_FLAGS, COMPOSE_GLOBAL_FLAGS, COMPOSE_RUN_FLAGS],
			),
		],
	],
	[
		"podman",
		[
			podmanExecLauncher(["exec"]),
			podmanExecLauncher(["container", "exec"]),
			containerLauncher(["run"], [PODMAN_GLOBAL_VALUES, RUN_VALUES, "--pod"], [PODMAN_GLOBAL_FLAGS, RUN_FLAGS]),
			containerLauncher(["container", "run"], [PODMAN_GLOBAL_VALUES, RUN_VALUES, "--pod"], [PODMAN_GLOBAL_FLAGS, RUN_FLAGS]),
		],
	],
	[
		"kubectl",
		[
			{
				subcommands: ["exec"],
				operands: 1,
				valueOptions: optionSet(
					"-n --namespace -c --container -f --filename -s --server -v --context --cluster --user --kubeconfig --token --as --as-group --request-timeout --pod-running-timeout",
				),
				flags: optionSet("-i --stdin -t --tty -q --quiet"),
				commandAfterDoubleDash: true,
			},
		],
	],
	[
		"ssh",
		[
			{
				subcommands: [],
				operands: 1,
				valueOptions: optionSet("-B -b -c -D -E -e -F -I -i -J -L -l -m -O -o -P -p -Q -R -S -W -w"),
				flags: optionSet("-4 -6 -A -a -C -f -G -g -K -k -M -N -n -q -s -T -t -V -v -X -x -Y -y"),
			},
		],
	],
]);

export const ARGUMENT_ONLY_COMMANDS: ReadonlySet<string> = optionSet(
	"cat ls head tail wc stat file diff mkdir cd cp mv touch grep egrep fgrep which systemctl service",
);

export const OUTPUT_DATA_COMMANDS: ReadonlySet<string> = optionSet("cat grep egrep fgrep head tail wc");

export const ARGUMENT_ONLY_SUBCOMMANDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
	["npm", optionSet("install i add uninstall remove view info ls")],
	["pnpm", optionSet("install i add uninstall remove view info ls")],
	["yarn", optionSet("add remove info")],
	["pip", optionSet("install uninstall show")],
	["pip3", optionSet("install uninstall show")],
	["apt", optionSet("install remove purge show")],
	["apt-get", optionSet("install remove purge")],
	["brew", optionSet("install uninstall reinstall upgrade info services")],
]);

export interface ContainerCli {
	readonly globals: SqlClientLauncher;
	readonly idle: ReadonlySet<string>;
	readonly groups: ReadonlyMap<string, ContainerCli>;
}

function containerCli(
	values: readonly string[],
	flags: readonly string[],
	idle: string,
	groups: readonly [string, ContainerCli][] = [],
): ContainerCli {
	return {
		globals: {
			subcommands: [],
			operands: 0,
			valueOptions: optionSet(...values),
			flags: optionSet(...flags),
			unknownOptions: "stop",
		},
		idle: optionSet(idle),
		groups: new Map(groups),
	};
}

const COMPOSE_IDLE = "up down restart logs stop start ps pull build rm kill top pause unpause port config images";
const CONTAINER_IDLE = "logs inspect stop start restart rm pull ps kill cp top stats rmi port wait pause unpause images";
const COMPOSE_CLI = containerCli(
	[DOCKER_GLOBAL_VALUES, COMPOSE_GLOBAL_VALUES],
	[DOCKER_GLOBAL_FLAGS, COMPOSE_GLOBAL_FLAGS],
	COMPOSE_IDLE,
);

export const CONTAINER_CLIS: ReadonlyMap<string, ContainerCli> = new Map([
	[
		"docker",
		containerCli([DOCKER_GLOBAL_VALUES], [DOCKER_GLOBAL_FLAGS], CONTAINER_IDLE, [
			["compose", COMPOSE_CLI],
			["container", containerCli([DOCKER_GLOBAL_VALUES], [DOCKER_GLOBAL_FLAGS], CONTAINER_IDLE)],
		]),
	],
	["docker-compose", COMPOSE_CLI],
	["podman", containerCli([PODMAN_GLOBAL_VALUES], [PODMAN_GLOBAL_FLAGS], CONTAINER_IDLE)],
	[
		"kubectl",
		containerCli(
			["-n --namespace --context --cluster --user --kubeconfig -s --server"],
			["--insecure-skip-tls-verify"],
			"logs get describe delete port-forward cp rollout scale top",
		),
	],
]);

/** A class of destructive SQL statement recognised by keyword (see `rules/data-store.ts`). */
export interface SqlStatementClass {
	label: string;
	/** Matches the neutralised statement text (comments, strings and quoted identifiers removed). */
	pattern: RegExp;
	/** When it matches the same statement, the statement is restricted and allowed. */
	allowedWhen?: RegExp;
}

/**
 * Destructive statement classes: `DROP` anywhere, `TRUNCATE` as a keyword (not the
 * `TRUNCATE(x, n)` function) and `DELETE` without a `WHERE` clause. `DELETE` counts
 * only when it starts a statement or is followed by `FROM`, so `ON DELETE CASCADE`
 * and `GRANT DELETE` stay allowed.
 */
export const SQL_STATEMENT_CLASSES: readonly SqlStatementClass[] = [
	{ label: "DROP statement", pattern: /\bDROP\b/i },
	{ label: "TRUNCATE statement", pattern: /\bTRUNCATE\b(?!\s*\()/i },
	{
		label: "unrestricted DELETE (no WHERE clause)",
		pattern: /^[\s(]*DELETE\b|\bDELETE\s+FROM\b/i,
		allowedWhen: /\bWHERE\b/i,
	},
];
