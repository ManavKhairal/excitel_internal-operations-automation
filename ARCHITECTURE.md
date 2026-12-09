# Architecture

The repository is a Node.js ES-module modular monolith driven from the command line. A separate GUI copy of this project adds a local dashboard on top of the same task code; this copy has no dashboard.

```text
CLI (src/cli.mjs -> src/task-registry.mjs -> *-cli.mjs wrappers)
       |
runTask (src/task-runner.mjs): config, .env, shared lock, reports
      /              |                  |                     \
ERP staging     Deposit            Workforce staging     Procare subscriber sync
Procare API +   phpMyAdmin         Portal + Workforce    staging Procare
CoreHR          (manual / demo)                          (own CLI entry point)
      \              |                  |                     /
                 private output/<run>/ reports

Zendesk webhook (scripts/zendesk-serve.mjs) -> task CLI as a child process -> report.json -> reply / note
```

`src/task-registry.mjs` maps `--task` to a CLI wrapper. `src/erp-cli.mjs`, `src/deposit-cli.mjs` and `src/workforce-cli.mjs` parse arguments and call `runTask`; `src/subscriber-sync-cli.mjs` runs its workbook/sheet flow directly. Business safeguards stay in the adapters: exact identities, fixed origins, one Save attempt, checkpoints before writes, revalidation and verified logout.

Every run takes `.state/run.lock`. A lock left by a process that no longer exists is cleared automatically on the next start.

The Zendesk trigger (`src/integrations/zendesk-*.mjs`) verifies signed webhooks, keeps a per-ticket ledger in `.state/zendesk/jobs.json`, runs a task in preview mode and posts a reply or internal note only after reading the task's own report.

All tests use Node's test runner with offline Playwright fixtures and stand-in API responses; none contact company systems.
