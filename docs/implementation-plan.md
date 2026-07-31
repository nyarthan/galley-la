# Implementation plan

## Goal

Deliver a personal-account proof that runs Renovate against synthetic GitHub repositories in isolated Cloudflare Containers, retains useful caches and logs, and exposes enough status to diagnose failures.

The first milestone is a vertical slice, not the complete scheduler: manually request one dry run for one repository and observe a durable result.

Deployed observations that constrain this plan are recorded in [platform findings](./platform-findings.md).

## Guiding constraints

- One Enabled Repository per Repository Run.
- One disposable container per Run Attempt.
- The GitHub App private key stays in the Worker.
- Mint the installation token immediately before Renovate starts.
- Do not pass Cloudflare, R2, D1, or unrelated repository credentials into the container.
- A Cache Snapshot is optional acceleration, never authoritative state.
- Pin deployable artifacts, including Renovate and the Cloudflare Sandbox supervisor, by immutable version or digest.
- Use [Alchemy](https://alchemy.run/cloudflare/) as the source of truth for Cloudflare infrastructure, bindings, migrations, stages, and deployment. Do not maintain a parallel hand-written Wrangler infrastructure configuration.
- Keep the total run deadline below the GitHub installation token lifetime.

## Milestone 0: prove platform compatibility

This milestone should answer uncertain platform questions with deployed code before the control plane is designed around them.

### 0.1 Scaffold the application and Alchemy stack

- TypeScript Worker and an `alchemy.run.ts` stack.
- Pin `alchemy` and use its `alchemy/Cloudflare` provider.
- Declare the Worker, repository Workflow, D1 database with migrations, R2 bucket, and Sandbox container through Alchemy.
- Declare normal and heavy container resources separately if Cloudflare requires fixed instance types per container application.
- Infer the Worker environment type from the Alchemy resources so bindings cannot drift from runtime types.
- Keep secrets as redacted Alchemy configuration inputs; never place secret values in stack outputs or source.
- Add Alchemy deploy, destroy, and development commands alongside unit-test, type-check, and lint commands.
- Use named Alchemy stages for local/test and personal production, with isolated resource names and state.
- Keep generated Wrangler compatibility files, if Alchemy needs any, out of the authoritative configuration path.

### 0.2 Build the Renovate runtime image

Create a thin custom image that:

1. uses a digest-pinned official `renovatebot/renovate` image as its base;
2. copies in a version-pinned Cloudflare Sandbox standalone supervisor;
3. installs only the supervisor's missing runtime dependencies, if any;
4. preserves Renovate and Containerbase paths and permissions;
5. starts the Sandbox supervisor as the container entrypoint.

Validate in CI or a reproducible local script:

- `renovate --version` through `sandbox.exec()`;
- command output and exit-code collection;
- environment injection without writing credentials to logs;
- writable cache directories;
- clean container termination.

This interprets “official Renovate image, unmodified” as keeping the upstream Renovate distribution intact while adding the Cloudflare control-plane supervisor around it.

### 0.3 Prove cache backup and restore

- Write a marker under the intended cache root.
- Create a Sandbox directory backup in R2.
- destroy or sleep the container;
- restore into a fresh container identity;
- verify the marker;
- verify a missing, expired, or corrupt backup can be ignored.

Record actual backup metadata, storage overhead, and timings. Confirm which Renovate, Containerbase, and package-manager paths fit under a common safe backup root.

### 0.4 Prove long-running process control

- Start a process rather than relying on a single request-duration-bound `exec()` call if required.
- Poll or stream logs incrementally.
- enforce a short test deadline;
- terminate the process and container;
- determine which signals and platform metadata distinguish timeout, process failure, and OOM;
- account for the observed delay between `runtime.destroy()` resolving and Cloudflare making a Container Application instance slot reusable;
- use bounded Effect backoff only for typed transient allocation failures, without retrying Renovate execution.

### Milestone 0 exit criteria

- A fresh Alchemy stage provisions the complete Milestone 0 stack reproducibly.
- A deployed Workflow starts the runtime container and runs `renovate --version`.
- Logs survive in R2 after the container is gone.
- A cache directory survives into a fresh container through backup/restore.
- Timeout behavior is demonstrated.
- Normal and heavy container configurations are known to be selectable by orchestration, or a concrete alternative is documented.
- Any architecture conflict discovered by the spike is resolved before Milestone 1.

## Milestone 1: one-repository dry-run vertical slice

### 1.1 Establish GitHub App authentication

- Generate the App JWT only in the Worker.
- Resolve active installations and reconcile every included, non-archived repository as an Enabled Repository.
- Mint an installation token restricted to that repository and, only when needed, the shared config repository.
- Request the minimum Renovate permissions.
- Redact JWTs, installation tokens, authenticated URLs, and environment values from all logs.
- Verify token scope with a negative test against a second repository.

### 1.2 Add the initial D1 model

Use GitHub numeric IDs as stable identities; repository names are mutable labels.

Initial records:

- `repositories`: GitHub repository and installation identity, enabled state, Container Class, schedule metadata, and current Cache Snapshot reference;
- `runs`: one requested Repository Run, trigger, dry-run mode, status, and timestamps;
- `attempts`: attempt number, Container Class, timestamps, exit data, Failure Category, log object key, cache restore/backup outcome, and predecessor attempt;
- `workflow_instances`: Cloudflare Workflow instance identity for reconciliation and idempotency.

Create migrations and repository-level persistence tests. Define status transitions explicitly and make terminal transitions idempotent.

### 1.3 Implement the repository Workflow

Steps:

1. claim an idempotent pending Repository Run;
2. load the Enabled Repository policy;
3. mint a fresh repository-scoped token;
4. start a uniquely identified sandbox;
5. restore the latest Cache Snapshot, treating failure as a warning;
6. write generated global Renovate configuration without secrets;
7. run Renovate in dry-run mode for exactly one repository;
8. persist logs incrementally or at bounded intervals;
9. classify the result;
10. back up caches when safe, treating failure separately from Renovate success;
11. finalize D1 records;
12. terminate the sandbox in `finally`-style cleanup.

Do not retry yet. Preserve enough evidence to design retries from observed failure modes.

### 1.4 Add a minimal authenticated manual endpoint

- Accept one configured repository ID and `dryRun: true`.
- Authenticate before revealing repository or run information.
- Validate input against D1; never accept an arbitrary clone URL.
- Create a Repository Run idempotently and start its Workflow.
- Return the run ID and Workflow instance ID.
- Add a status endpoint that returns metadata and a short-lived or proxied log response.

For the personal proof, Cloudflare Access protects the custom Worker hostname before requests reach the application. The initial manual policy allows the operator's exact email identity; add a separately managed Access service token when machine-to-machine automation is introduced.

### Milestone 1 exit criteria

- An authenticated request causes one synthetic private repository to complete a Renovate dry run.
- The container receives only its installation token and explicit runtime configuration.
- The token cannot access another synthetic private repository.
- D1 shows the run and attempt lifecycle.
- Complete redacted logs are available after teardown.
- A second run restores and updates the repository's Cache Snapshot.

## Milestone 2: scheduling and repository discovery

- Discover repositories from GitHub App installations using pagination.
- Reconcile installation inclusion directly to enablement: adding a repository enables it, while removal, archival, installation suspension, or App removal disables it.
- Handle repository rename, transfer, archival, deletion, installation suspension, and App removal.
- Add a scheduled dispatcher Workflow that selects due Enabled Repositories.
- Prevent overlapping Repository Runs for the same repository while allowing bounded cross-repository concurrency.
- Add jitter and dispatch limits to avoid a synchronized burst.
- Detect and record a missed schedule through reconciliation rather than assuming cron delivery is perfect.

Exit criterion: all enabled synthetic repositories are dispatched on schedule, and repeated dispatcher invocations do not duplicate active runs.

## Milestone 3: retries and failure policy

Implement policy from Failure Category rather than raw error strings:

| Failure category                   | Default policy                                                     |
| ---------------------------------- | ------------------------------------------------------------------ |
| success                            | no retry                                                           |
| Renovate/configuration failure     | report, no automatic retry                                         |
| authentication failure             | report, no automatic retry until credentials/install state changes |
| transient platform/network failure | retry once with backoff                                            |
| timeout                            | terminate and report; retry only if explicitly configured          |
| OOM on normal                      | retry once using heavy                                             |
| OOM on heavy                       | report runtime incompatibility                                     |
| cache restore failure              | continue cold; invalidate bad snapshot if appropriate              |
| cache backup failure               | keep Renovate result; report degraded cache state                  |

- Ensure a retry creates a new Run Attempt under the same Repository Run.
- Cap every path by attempt count and absolute deadline.
- Verify that the token is reminted for a retry.
- Test workflow replay and duplicate delivery at each side-effect boundary.

## Milestone 4: real Renovate behavior and security controls

- Switch selected synthetic repositories from dry-run to normal mode.
- Store the global Renovate configuration in source control.
- Set `binarySource=install` and validate dynamic tool installation plus warm-cache reuse.
- Add exact, anchored `allowedCommands` entries from concrete repository needs.
- Add `allowedUnsafeExecutions: ["mise"]` only for repositories whose trust policy permits it.
- Exercise `mise lock`, a package-manager lockfile update, and one intentionally rejected command.
- Validate fork behavior, encrypted secrets behavior, host rules, and shared private preset access.
- Ensure repository-controlled output cannot inject or overwrite authoritative run metadata.

Exit criterion: Renovate creates or updates a dependency PR in a synthetic repository, including one approved post-upgrade command, without exposing broader credentials.

## Milestone 5: operations and production hardening

- Structured Worker and Workflow logs keyed by repository, run, and attempt IDs.
- R2 log retention and backup lifecycle policies.
- D1/R2 reconciliation for interrupted workflows and orphaned objects.
- Alerts for failed runs, repeated cold-cache fallback, missed schedules, and approaching runtime/disk limits.
- A safe manual rerun endpoint supporting dry-run and normal modes.
- Run cancellation and emergency global disable.
- D1 backup/recovery procedure and GitHub App key rotation procedure.
- Cost and usage dashboards or queries.
- Load test dispatch concurrency and GitHub rate-limit handling.
- Validate the known heavy repository against 12 GiB RAM, 20 GB disk, and the run deadline before company adoption.

## Test strategy

### Unit tests

- state transitions and idempotency;
- retry policy and Failure Category mapping;
- GitHub permission/scope request construction;
- configuration generation and secret redaction;
- schedule selection and overlap prevention.

### Integration tests

- Alchemy stage deployment, update, and teardown;
- D1 migrations and transactional claims;
- R2 log and Cache Snapshot metadata;
- GitHub App token minting against synthetic repositories;
- Sandbox process lifecycle and backup/restore.

### End-to-end scenarios

1. cold-cache dry run succeeds;
2. warm-cache dry run succeeds;
3. invalid Renovate config fails without retry;
4. missing Cache Snapshot runs cold;
5. process exceeds deadline and is terminated;
6. normal-class OOM retries once on heavy;
7. installation is suspended between dispatch and token minting;
8. Workflow step is replayed after its external side effect;
9. repository is renamed while enabled;
10. two manual requests race for the same repository.

## Decisions still needed

These do not block Milestone 0, but should be resolved before their milestone:

1. Initial schedule and timezone, plus whether repositories can override cadence.
2. Maximum global concurrency and per-installation GitHub API throttling.
3. Log and Cache Snapshot retention periods.
4. Whether the shared private Renovate config repository is required in the personal proof.
5. Notification channel for the personal proof and later company deployment.
6. Exact global `allowedCommands`; derive these from concrete synthetic scenarios rather than broad placeholders.
7. Deployment automation and Cloudflare credential strategy after the initial local Alchemy deployment.

## Recommended first implementation slice

Implement only Milestone 0, then stop for a platform review. The runtime image, process lifecycle, backup semantics, and resource-class selection are the highest-risk assumptions; proving them first avoids building authentication and persistence around an invalid container model.
