# ADR 0021: Cloud guards block IaC and cloud resource deletion

- Status: accepted
- Date: 2026-12-05
- Author: Giuseppe Trisciuoglio
- Issue: [#71](https://github.com/giuseppe-trisciuoglio/pi-prevent-destructive-commands/issues/71)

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
| `terraform`, `tofu` | `destroy`; `apply -destroy` / `apply --destroy` |
| `pulumi`, `cdk` | `destroy` |
| `serverless`, `sls` | `remove` |
| `wrangler` | `delete` |
| `fly`, `flyctl` | `apps destroy` (two-stage scan) |
| `vercel` | `rm`, `remove` |
| `kubectl` | `delete` |
| `helm` | `uninstall`, `delete`, `un`, `del` |
| `gcloud`, `az` | the word `delete` among the command's own words |

`terraform apply -destroy` is blocked because it is the documented long form
of `terraform destroy`; plain
`terraform apply` is out of scope per the issue, since it only destroys when
the plan says so. `terraform plan -destroy` is only a plan and stays allowed.

`gcloud` and `az` command groups have variable depth (`gcloud compute instances
delete`, `gcloud beta run services delete`, `az storage account delete`), so
a fixed subcommand path is not possible. The rule is: `delete` as any non-flag
word of the command. Flags may appear before it (`gcloud --project p compute
disks delete d`), which a "before the first option" rule would miss.

## Consequences

- Clear block reasons name the CLI, the verb and what is destroyed.
- Residual false positives for `gcloud`/`az`: a resource literally named
  `delete` (`gcloud compute instances describe delete`) and a separated flag
  value `delete` (`gcloud ... list --filter delete`, `az vm list --query
  delete`) are blocked, because a flag's value cannot be told from a positional
  word without per-flag knowledge. `--filter=delete` (attached) is allowed.
  The guard errs on the side of blocking.
- Known limitations (other destructive verbs not in the issue are not
  covered): `pulumi stack rm`, `terraform state rm`, `terraform workspace
  delete`, `fly machine destroy`, `fly volumes destroy`, `kubectl drain`,
  `az ... purge`, `gcloud ... remove-*`. Dry-run flags (`kubectl delete
  --dry-run`, `helm uninstall --dry-run`) are not special-cased and stay blocked.
- A new CLI is added by one row in `CLOUD_RULES`.
