import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import GitHubTokenBroker from "./github-token-broker.ts";
import RepositorySandbox, { type RestrictedProcessStatus } from "./repository-sandbox.ts";
import { Database, Storage } from "./resources.ts";
import { isTerminalProcess } from "./sandbox-api.ts";

export const RepositoryRunInput = Schema.Struct({
  runId: Schema.String.check(Schema.isMinLength(1)),
});
export type RepositoryRunInput = typeof RepositoryRunInput.Type;

export const REPOSITORY_RUN_POLL_ATTEMPTS = 180;
export const REPOSITORY_RUN_POLL_INTERVAL = "15 seconds";
export const REPOSITORY_ALLOCATION_RETRIES = 5;

export const isTransientContainerAllocationError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  (error._tag === "NoContainerInstanceError" || error._tag === "ContainerRateLimitedError");

export const retryTransientContainerAllocation = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  effect.pipe(
    Effect.retry({
      schedule: Schedule.jittered(Schedule.exponential("1 second")),
      times: REPOSITORY_ALLOCATION_RETRIES,
      while: isTransientContainerAllocationError,
    }),
  );

interface RunRecord {
  readonly container_class: "heavy" | "normal";
  readonly full_name: string;
  readonly github_installation_id: number;
  readonly github_repository_id: number;
  readonly run_id: string;
}

const taskOptions = {
  retries: { delay: 0, limit: 0 },
  timeout: "30 seconds",
} as const;

export const repositoryRunLogKey = (runId: string, attemptId: string): string =>
  `runs/${runId}/${attemptId}/renovate.json`;

export default class RepositoryRunWorkflow extends Cloudflare.Workflow<RepositoryRunWorkflow>()(
  "RepositoryRunWorkflow",
  Effect.gen(function* () {
    const database = yield* Cloudflare.D1.QueryDatabase(Database);
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(Storage);
    const sandboxes = yield* RepositorySandbox;
    const tokenBrokers = yield* GitHubTokenBroker;

    return Effect.fn(function* (unknownInput: RepositoryRunInput) {
      const input = yield* Schema.decodeUnknownEffect(RepositoryRunInput)(unknownInput).pipe(
        Effect.orDie,
      );
      const event = yield* Cloudflare.Workflows.WorkflowEvent;
      const attemptId = `${input.runId}:1`;

      const run = yield* Cloudflare.Workflows.task(
        "claim-repository-run",
        Effect.gen(function* () {
          const record = yield* database
            .prepare(
              `SELECT r.id AS run_id, p.github_repository_id,
                      p.github_installation_id, p.full_name, p.container_class
               FROM runs r JOIN repositories p
                 ON p.github_repository_id = r.github_repository_id
               WHERE r.id = ? AND r.status = 'pending' AND p.enabled = 1
                     AND p.is_archived = 0`,
            )
            .bind(input.runId)
            .first<RunRecord>();
          if (record === null || record.full_name === null) {
            return yield* Effect.die("repository run is not claimable");
          }
          const now = new Date().toISOString();
          yield* database.batch([
            database
              .prepare(`UPDATE runs SET status = 'running', started_at = ? WHERE id = ?`)
              .bind(now, input.runId),
            database
              .prepare(
                `INSERT INTO attempts
                  (id, run_id, attempt_number, container_class, status, started_at)
                 VALUES (?, ?, 1, ?, 'running', ?)`,
              )
              .bind(attemptId, input.runId, record.container_class, now),
            database
              .prepare(
                `INSERT INTO workflow_instances (workflow_instance_id, run_id)
                 VALUES (?, ?) ON CONFLICT (run_id) DO NOTHING`,
              )
              .bind(event.instanceId, input.runId),
          ]);
          return record;
        }).pipe(Effect.orDie),
        taskOptions,
      );

      const sandboxId = `repository:${run.github_repository_id}:attempt:${attemptId}`;
      const sandbox = sandboxes.getByName(sandboxId);
      const cacheKey = `repositories/${run.github_repository_id}/cache.json`;

      const restore = yield* Cloudflare.Workflows.task(
        "restore-repository-cache",
        retryTransientContainerAllocation(sandbox.restoreCacheProbeSnapshot(cacheKey)).pipe(
          Effect.catch((error) =>
            database
              .prepare(
                `UPDATE attempts SET cache_restore_status = 'failed',
                   failure_detail = ? WHERE id = ?`,
              )
              .bind(
                isTransientContainerAllocationError(error)
                  ? "cache restore allocation exhausted"
                  : "cache restore unavailable",
                attemptId,
              )
              .run()
              .pipe(Effect.as({ outcome: "cold" as const })),
          ),
        ),
        {
          ...taskOptions,
          timeout: "2 minutes",
        },
      );

      const processId = yield* Cloudflare.Workflows.task(
        "mint-token-and-start-renovate",
        Effect.gen(function* () {
          const token = yield* tokenBrokers
            .getByName("github-app")
            .repositoryToken(run.github_installation_id, run.github_repository_id);
          return yield* retryTransientContainerAllocation(
            sandbox.startRenovate({
              repository: run.full_name,
              token: token.token,
            }),
          ).pipe(
            Effect.tapError((error) =>
              database
                .prepare(`UPDATE attempts SET failure_detail = ? WHERE id = ?`)
                .bind(
                  isTransientContainerAllocationError(error)
                    ? "container allocation exhausted"
                    : "container start failed",
                  attemptId,
                )
                .run(),
            ),
          );
        }).pipe(Effect.orDie),
        {
          ...taskOptions,
          rollback: () => Effect.exit(sandbox.destroyRuntime()).pipe(Effect.asVoid),
          timeout: "2 minutes",
        },
      );

      // Sandbox can briefly hold the process registry lock while a newly
      // started command attaches its output stream. Avoid racing the first
      // status request with that startup path.
      yield* Cloudflare.Workflows.sleep("wait-before-first-renovate-status", "10 seconds");

      let status: RestrictedProcessStatus | undefined;
      let timedOut = false;
      for (let attempt = 1; attempt <= REPOSITORY_RUN_POLL_ATTEMPTS; attempt += 1) {
        status = yield* Cloudflare.Workflows.task(
          `renovate-status-${attempt}`,
          sandbox.renovateStatus(processId).pipe(Effect.orDie),
          taskOptions,
        );
        if (isTerminalProcess(status.status)) break;
        if (attempt < REPOSITORY_RUN_POLL_ATTEMPTS) {
          yield* Cloudflare.Workflows.sleep(
            `wait-for-renovate-${attempt}`,
            REPOSITORY_RUN_POLL_INTERVAL,
          );
        } else {
          timedOut = true;
          yield* Cloudflare.Workflows.task(
            "terminate-timed-out-renovate",
            sandbox.terminateRenovate(processId).pipe(Effect.orDie),
            taskOptions,
          );
          status = yield* Cloudflare.Workflows.task(
            "read-terminated-renovate-status",
            sandbox.renovateStatus(processId).pipe(Effect.orDie),
            taskOptions,
          );
        }
      }
      if (status === undefined) return yield* Effect.die("Renovate produced no status");

      const logs = yield* Cloudflare.Workflows.task(
        "read-renovate-logs",
        sandbox.renovateLogs(processId).pipe(Effect.orDie),
        taskOptions,
      );
      const logObjectKey = repositoryRunLogKey(input.runId, attemptId);
      const logsStored = yield* Cloudflare.Workflows.task(
        "persist-renovate-logs",
        Effect.exit(
          bucket.put(
            logObjectKey,
            `${JSON.stringify({ ...status, stderr: logs.stderr, stdout: logs.stdout })}\n`,
          ),
        ).pipe(Effect.map((exit) => exit._tag === "Success")),
        taskOptions,
      );
      const cache = yield* Cloudflare.Workflows.task(
        "backup-repository-cache",
        sandbox
          .createCacheProbeSnapshot(cacheKey)
          .pipe(Effect.catch(() => Effect.succeed({ outcome: "failure" as const }))),
        taskOptions,
      );
      const cleanup = yield* Cloudflare.Workflows.task(
        "destroy-repository-runtime",
        Effect.exit(sandbox.destroyRuntime()).pipe(Effect.map((exit) => exit._tag === "Success")),
        taskOptions,
      );

      const succeeded = !timedOut && status.status === "completed" && status.exitCode === 0;
      const finishedAt = new Date().toISOString();
      yield* Cloudflare.Workflows.task(
        "finalize-repository-run",
        database
          .batch([
            database
              .prepare(
                `UPDATE attempts SET status = ?, finished_at = ?, exit_code = ?,
                   failure_category = ?, log_object_key = ?, cache_restore_status = ?,
                   cache_backup_status = ? WHERE id = ?`,
              )
              .bind(
                succeeded ? "succeeded" : "failed",
                finishedAt,
                status.exitCode ?? null,
                succeeded ? null : timedOut ? "timeout" : "process_failure",
                logsStored ? logObjectKey : null,
                restore.outcome === "restored" ? "succeeded" : "failed",
                cache.outcome === "success" ? "succeeded" : "failed",
                attemptId,
              ),
            database
              .prepare(`UPDATE runs SET status = ?, finished_at = ? WHERE id = ?`)
              .bind(succeeded ? "succeeded" : "failed", finishedAt, input.runId),
            database
              .prepare(
                `UPDATE repositories SET cache_snapshot = ?,
                   last_successful_run_at = CASE WHEN ? THEN ? ELSE last_successful_run_at END,
                   updated_at = ? WHERE github_repository_id = ?`,
              )
              .bind(
                cache.outcome === "success" ? cacheKey : null,
                succeeded ? 1 : 0,
                finishedAt,
                finishedAt,
                run.github_repository_id,
              ),
          ])
          .pipe(Effect.asVoid, Effect.orDie),
        taskOptions,
      );

      return {
        attemptId,
        cache: cache.outcome,
        cleanup,
        exitCode: status.exitCode,
        logs: logsStored ? logObjectKey : null,
        outcome: succeeded ? ("succeeded" as const) : ("failed" as const),
        processId,
        runId: input.runId,
      };
    });
  }).pipe(
    Effect.provide([Cloudflare.D1.QueryDatabaseBinding, Cloudflare.R2.ReadWriteBucketBinding]),
  ),
) {}
