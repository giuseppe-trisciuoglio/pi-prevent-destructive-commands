# ADR 0021: Cloud guards block IaC and cloud resource deletion

- Status: accepted
- Date: 2026-12-05
- Author: Giuseppe Trisciuoglio
- Issue: [#71](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/71), [#103](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/103), [#171](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/171), [#172](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/172)

## Context

The extension blocked destructive AWS CLI subcommands, but the "destroy
everything" verbs of other Infrastructure-as-Code and cloud tools passed
unblocked. They are the highest-impact commands an agent can run: a single
`terraform destroy` or `kubectl delete ns prod` wipes deployed resources.

## Decision

A new handler `src/rules/cloud.ts` is driven by the `CLOUD_RULES` table in
`src/config.ts` and wired into `checkTokens` with one dispatch branch keyed on
the table (the shape of the registry handler). Subcommand
verbs are found with the shared `findSubcommandIndex`, so global options before
the verb (`terraform -chdir infra destroy`, `kubectl -n prod delete`) do not
hide it. Only the command's own arguments count: scanning stops at the first
shell operator. Wrappers (`sudo`, `env`, `bash -c`, `xargs`, `find -exec`)
are already traversed by the checker.

| CLI | Blocked |
|---|---|
| `terraform`, `tofu` | `destroy`; `apply -destroy` / `apply --destroy`; `state rm`; `workspace delete` |
| `pulumi` | `destroy`; `stack rm` |
| `cdk` | `destroy` |
| `serverless`, `sls` | `remove` |
| `wrangler` | `delete` |
| `fly`, `flyctl` | `apps destroy` (also `app`, and `delete`/`remove`/`rm` for the verb), `machine destroy` (also `machines`, `m`, and `remove`/`rm`) and `volumes destroy` (also `volume`, `vol`, `v`, and `delete`/`rm`) (two-stage scan) |
| `vercel` | `rm`, `remove` |
| `kubectl` | `delete` |
| `helm` | `uninstall`, `delete`, `un`, `del` |
| `gcloud` | the word `delete` among the command's own words |
| `az` | the word `delete` or `purge` among the command's own words |

`terraform apply -destroy` is blocked because it is the documented long form
of `terraform destroy`; plain
`terraform apply` is out of scope per the issue, since it only destroys when
the plan says so. `terraform plan -destroy` is only a plan and stays allowed.

`gcloud` and `az` command groups have variable depth (`gcloud compute instances
delete`, `gcloud beta run services delete`, `az storage account delete`), so
a fixed subcommand path is not possible. The rule is: `delete` (and, for `az`,
`purge`) as any non-flag word of the command. Flags may appear before it
(`gcloud --project p compute disks delete d`), which a "before the first option"
rule would miss.

A `CloudRule` holds several subcommand paths, each with its own effect, plus
optional trigger words. The handler checks trigger words first, then the
`apply -destroy` form, then each path in order, and names the matched path and
effect in the block reason. Global options before the first stage
(`pulumi --cwd infra stack rm`, `terraform -chdir=infra state rm`) and between
stages (`terraform state -lock=false rm`, `fly --app my-app machine destroy`)
do not hide the verb, because each stage is found with the shared
option-aware scan. Each stage tries every candidate match before rejecting
the path, so an option value equal to a group name does not hide the real
stage (`pulumi --cwd stack stack rm prod`, `pulumi --stack stack stack rm`,
`fly -a machine machine destroy abc`, `fly --app volumes volumes destroy v`,
`fly --app apps apps destroy x`). Read-only verbs of the same groups stay
allowed (`pulumi stack ls`/`select`, `pulumi --cwd stack stack ls`,
`terraform state list`/`show`, `terraform workspace list`/`select`,
`terraform workspace select delete`, `fly machine list`,
`fly -a machine machine list`, `fly volumes list`, `az keyvault list`/`show`). Fly group
and verb names come from the flyctl source (`cmd.Aliases` in `internal/command`):
`apps` = `app`, its verb `destroy` = `delete`/`remove`/`rm`; `machine` =
`machines`/`m`, its verb `destroy` = `remove`/`rm`; `volumes` =
`volume`/`vol`/`v`, its verb `destroy` = `delete`/`rm`. The block reason names
the matched path with the alternatives of each stage joined by `/` (for example
`fly machine/machines/m destroy/remove/rm`), which stays readable with several
names per stage.

## Consequences

- Clear block reasons name the CLI, the verb and what is destroyed.
- Residual false positives for `gcloud`/`az`: a resource literally named
  `delete` (`gcloud compute instances describe delete`) and a separated flag
  value `delete` (`gcloud ... list --filter delete`, `az vm list --query
  delete`) are blocked, because a flag's value cannot be told from a positional
  word without per-flag knowledge. `--filter=delete` (attached) is allowed.
  The guard errs on the side of blocking.
- Known limitations (other destructive verbs not in the issue are not
  covered): `kubectl drain`, `kubectl cordon`, `kubectl scale --replicas=0`,
  `gcloud ... remove-*`. Dry-run flags (`kubectl delete --dry-run`,
  `helm uninstall --dry-run`) are not special-cased and stay blocked.
- Residual false-positive class extended to `az ... purge`: a resource or a
  separated flag value literally named `purge` is blocked, for the same
  reason as `delete` above. `az keyvault show -n purge-test` stays allowed.
- The stage scan treats every token that names a cloud CLI as that CLI's
  command, so a harmless text command that mentions a blocked form is blocked:
  `echo fly machines destroy abc`, like `echo fly machine destroy abc` before.
  Mentioning allowed forms (`echo fly machines list`) stays allowed.
- A new CLI is added by one row in `CLOUD_RULES`.
