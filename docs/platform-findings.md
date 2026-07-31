# Platform findings

Empirical findings from the deployed Milestone 0 spike. These are constraints for later orchestration design, not assumptions.

## Container capacity release is asynchronous

Observed on 2026-07-31 with `NormalRenovateRuntime` configured as `standard-3` with `maxInstances: 1`:

1. A repository Workflow completed successfully.
2. Its logs were persisted to R2.
3. `runtime.destroy()` resolved and the container monitor exited.
4. A different repository-scoped Durable Object attempted to start a container roughly one second later.
5. Cloudflare rejected the allocation with `There is no container instance that can be provided to this Durable Object, try again later`.
6. A later fresh repository run succeeded without infrastructure changes.

`destroy()` therefore confirms runtime teardown but does not imply that the Container Application's account-level instance slot is immediately reusable.

### Required orchestration behavior

- Treat Alchemy's `NoContainerInstanceError` and `ContainerRateLimitedError` as transient allocation failures.
- Apply a bounded Effect `Schedule` with backoff and jitter around container allocation only.
- Bound allocation retries by the Run Attempt's absolute deadline.
- Do not interpret capacity backoff as a Renovate retry and do not create another Run Attempt for it.
- Do not broadly retry process execution or arbitrary RPC failures; a lost response after process start may otherwise duplicate execution.
- Preserve the final low-level allocation error for later Failure Category classification.

## Cache backup and restore

The deployed cache probe successfully:

1. wrote a unique marker under `/workspace/cache`;
2. created a 4 KiB squashfs archive through Sandbox supervisor `0.12.4`;
3. persisted the snapshot in R2;
4. destroyed the source runtime;
5. restored the snapshot into a distinct repository-scoped sandbox identity;
6. verified the marker; and
7. destroyed the destination runtime.

The probe stores a base64-encoded archive in a versioned JSON R2 envelope and enforces an 8 MiB archive limit. The envelope records epoch-millisecond `createdAt` and `expiresAt` metadata with a seven-day TTL. Missing, malformed, expired, or incompatible-version objects decode as an absent snapshot and continue cold without attempting a container restore.

Expiration is currently logical: an expired object is ignored but remains physically stored. Production cache storage needs an R2 lifecycle or explicit deletion policy so logical expiration also bounds storage consumption.

This is intentionally bounded platform-proof code, not the production cache transfer design. Real Renovate caches can exceed Worker/RPC payload limits and must use direct streaming or presigned R2 transfers.

With the current Alchemy Container Durable Object integration, the R2 transfer is owned by the repository Durable Object so archive bytes do not cross the Workflow RPC boundary and no R2 credentials enter the container.

## First GitHub repository run

A real run against `nyarthan/galley-la-testing` completed successfully with Renovate `43.279.0`:

- the Worker minted an installation token restricted to GitHub repository ID `1318446157`;
- D1 transitioned the Repository Run and Run Attempt through `pending -> running -> succeeded`;
- Renovate created `renovate/configure` and onboarding Pull Request #1;
- complete logs were persisted under `runs/<run-id>/<attempt-id>/renovate.json`;
- the repository cache snapshot was persisted successfully; and
- the runtime was destroyed after completion.

Cloudflare Workflow status is authoritative for orchestration health. D1 can remain `pending` or `running` if a Workflow fails before its finalization task, so the status endpoint reconciles terminal Workflow failures into D1. Operator polling must inspect the Workflow status rather than waiting only on D1.

Container allocation uses bounded, jittered exponential backoff only for typed `NoContainerInstanceError` and `ContainerRateLimitedError`. Renovate execution and unrelated RPC/API failures are not retried.

A second real run restored the repository Cache Snapshot, completed successfully, updated the snapshot, persisted logs, and destroyed its runtime. This confirms the recurring path uses cache state across distinct Run Attempts rather than only the synthetic cache probe.

## Scheduled dispatch

The API Worker has a Cloudflare Cron Trigger every minute. Each fire atomically claims at most one due Enabled Repository when no global run is active, advances `next_run_at` from the scheduled fire time, and starts a Repository Run Workflow. Schedule advancement is independent of run success, preventing a failing repository from remaining continuously due. D1 also enforces one globally active run to match the Container Application's current single-instance capacity.

Newly discovered repositories receive deterministic minute offsets across the hour instead of sharing one due time. This avoids an installation webhook creating a thundering herd and lets the minute dispatcher drain the queue without exceeding capacity.

The same cron reconciles active runs older than one hour. It terminates a still-running Workflow when present and records `orchestration_timeout`, preventing stale D1 rows from permanently blocking a repository.

Verified GitHub webhook events accelerate repository processing without executing Renovate inside the webhook consumer. Default-branch pushes and merged pull requests move `next_run_at` forward by five minutes; cron retains bounded dispatch and overlap prevention for those events.

Dependency Dashboard edits use a separate delayed Cloudflare Queue. The verified webhook enqueues a repository trigger with a 60-second delivery delay, after which the API Worker atomically checks enablement, archival state, idempotency, and active-run overlap before creating a Repository Run. If a run is already active, the repository is marked due for a follow-up instead. This gives dashboard commands roughly one-minute response without holding a Worker request open or bypassing run safeguards.

## Background process control

The deployed Sandbox supervisor supports the required restricted lifecycle through:

- `POST /api/process/start`
- `GET /api/process/{id}`
- `GET /api/process/{id}/logs`
- `DELETE /api/process/{id}`

The Workflow has demonstrated `queued -> running -> complete`, durable polling, final log collection, deployed timeout termination, and Renovate `43.279.0` execution.

## Timeout and termination signals

A deployed fixed `sleep 60` probe was given a short durable polling deadline and then explicitly terminated. Cloudflare/Sandbox reported:

- process status: `killed`;
- exit code: `143` (SIGTERM convention);
- timeout evidence persisted in R2 under `timeout-probes/<workflow-instance-id>/process.json`; and
- runtime cleanup: `destroyed`.

This distinguishes an orchestrator-enforced timeout from an ordinary non-zero process exit, which reports Sandbox status `failed` with its own exit code. OOM classification remains unproven.

## Workflow deployment propagation

Immediately invoking a newly created Workflow after a successful Worker deployment can briefly fail with `The entrypoint name <Workflow> was not found in this worker`. A new invocation after a short propagation delay succeeds. Deployment verification must therefore wait or retry this specific pre-execution condition; it must not retry a Workflow that may already have started side effects.

## Log durability

Probe logs are written before runtime destruction to:

```text
probes/<workflow-instance-id>/renovate-version.json
```

The Workflow reports log persistence and runtime cleanup independently, so either can be degraded without replacing the Renovate process outcome.

## Sandbox health endpoint

Sandbox supervisor `0.12.4` reports readiness through `GET /api/ping`. It does not expose the previously assumed `/api/health` endpoint.
