import * as Cloudflare from "alchemy/Cloudflare";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import CacheProbeWorkflow, { CacheProbeInput } from "./cache-probe-workflow.ts";
import { makeGitHubApi } from "./github-api.ts";
import { makeGitHubApiTransport } from "./github-http.ts";
import {
  reconcileGitHubInstallation,
  shouldReconcileGitHubEvent,
} from "./github-reconciliation.ts";
import { makeGitHubReconciliationStore } from "./github-store.ts";
import {
  DEPENDENCY_DASHBOARD_DISPATCH_DELAY_SECONDS,
  type DependencyDashboardRunTrigger,
  GITHUB_RUN_ACCELERATION_DELAY_MS,
  githubRunAcceleration,
} from "./github-run-events.ts";
import type { GitHubWebhookQueueMessage } from "./github-webhook.ts";
import RenovateProbeWorkflow, { RenovateProbeInput } from "./renovate-probe-workflow.ts";
import RepositoryRunWorkflow, { RepositoryRunInput } from "./repository-run-workflow.ts";
import {
  dispatchScheduledRepositoryRuns,
  REPOSITORY_DISPATCH_CRON,
} from "./repository-scheduler.ts";
import {
  ApiHostname,
  Database,
  GitHubRunTriggers,
  GitHubWebhookDeadLetters,
  GitHubWebhookEvents,
  Storage,
} from "./resources.ts";
import TimeoutProbeWorkflow, { TimeoutProbeInput } from "./timeout-probe-workflow.ts";

interface ProbeWorkflowInstance {
  readonly id: string;
  readonly status: () => Effect.Effect<unknown>;
}

interface WorkflowClient<Input> {
  readonly create: (options: {
    readonly params: Input;
    readonly retention: {
      readonly errorRetention: string;
      readonly successRetention: string;
    };
  }) => Effect.Effect<ProbeWorkflowInstance>;
  readonly get: (instanceId: string) => Effect.Effect<ProbeWorkflowInstance>;
}

export type ProbeWorkflowClient = WorkflowClient<RenovateProbeInput>;
export type CacheProbeWorkflowClient = WorkflowClient<CacheProbeInput>;
export type TimeoutProbeWorkflowClient = WorkflowClient<TimeoutProbeInput>;

export type RepositoryRunWorkflowClient = WorkflowClient<RepositoryRunInput>;

export interface RunControl<R = never> {
  readonly cancel: (runId: string) => Effect.Effect<void, never, R>;
  readonly get: (runId: string) => Effect.Effect<unknown, never, R>;
  readonly list: () => Effect.Effect<readonly unknown[], never, R>;
  readonly logs: (runId: string) => Effect.Effect<string | undefined, never, R>;
  readonly start: (
    githubRepositoryId: number,
  ) => Effect.Effect<
    { readonly runId: string; readonly workflowInstanceId: string } | undefined,
    never,
    R
  >;
}

export interface RepositoryCatalog<R = never> {
  readonly list: () => Effect.Effect<readonly unknown[], never, R>;
}

const methodNotAllowed = (allow: string) =>
  HttpServerResponse.empty({
    headers: { allow },
    status: 405,
  });

const startWorkflow = <Input, RD>(
  request: HttpServerRequest.HttpServerRequest,
  workflow: WorkflowClient<Input>,
  schema: Schema.ConstraintDecoder<Input, RD>,
) =>
  HttpServerRequest.schemaBodyJson(schema).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.matchEffect({
      onFailure: () => HttpServerResponse.json({ error: "invalid_request" }, { status: 400 }),
      onSuccess: (params) =>
        workflow
          .create({
            params,
            retention: {
              errorRetention: "7 days",
              successRetention: "1 day",
            },
          })
          .pipe(
            Effect.flatMap((instance) =>
              HttpServerResponse.json({ instanceId: instance.id }, { status: 202 }),
            ),
          ),
    }),
  );

const workflowStatus = <Input>(instanceId: string, workflow: WorkflowClient<Input>) =>
  Effect.gen(function* () {
    if (instanceId.length === 0 || instanceId.includes("/")) {
      return yield* HttpServerResponse.json({ error: "not_found" }, { status: 404 });
    }

    const instance = yield* workflow.get(instanceId);
    return yield* HttpServerResponse.json(yield* instance.status());
  });

export const handleRequest = <RepositoryR = never>(
  request: HttpServerRequest.HttpServerRequest,
  workflow?: ProbeWorkflowClient,
  cacheWorkflow?: CacheProbeWorkflowClient,
  timeoutWorkflow?: TimeoutProbeWorkflowClient,
  repositories?: RepositoryCatalog<RepositoryR>,
  runs?: RunControl<RepositoryR>,
) =>
  Effect.gen(function* () {
    const url = new URL(request.url, "https://galley-la.internal");

    if (url.pathname === "/health") {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }

      return yield* HttpServerResponse.json({
        service: "galley-la",
        status: "ok",
      });
    }

    if (url.pathname === "/repositories") {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      if (!repositories) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }
      return yield* HttpServerResponse.json({ repositories: yield* repositories.list() });
    }

    if (url.pathname === "/runs") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      if (!runs) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }
      return yield* HttpServerResponse.json({ runs: yield* runs.list() });
    }

    const repositoryRunMatch = url.pathname.match(/^\/repositories\/(\d+)\/runs$/u);
    if (repositoryRunMatch) {
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (!runs) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }
      const started = yield* runs.start(Number(repositoryRunMatch[1]));
      return started === undefined
        ? yield* HttpServerResponse.json({ error: "repository_not_runnable" }, { status: 409 })
        : yield* HttpServerResponse.json(started, { status: 202 });
    }

    const runLogsMatch = url.pathname.match(/^\/runs\/([^/]+)\/logs$/u);
    if (runLogsMatch) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      if (!runs) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }
      const logs = yield* runs.logs(runLogsMatch[1] ?? "");
      return logs === undefined
        ? yield* HttpServerResponse.json({ error: "not_found" }, { status: 404 })
        : HttpServerResponse.text(logs, {
            contentType: "application/json",
          });
    }

    const cancelRunMatch = url.pathname.match(/^\/runs\/([^/]+)\/cancel$/u);
    if (cancelRunMatch) {
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (!runs) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }
      yield* runs.cancel(cancelRunMatch[1] ?? "");
      return yield* HttpServerResponse.json({ status: "cancelled" });
    }

    const runMatch = url.pathname.match(/^\/runs\/([^/]+)$/u);
    if (runMatch) {
      if (request.method !== "GET") return methodNotAllowed("GET");
      if (!runs) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }
      return yield* HttpServerResponse.json(yield* runs.get(runMatch[1] ?? ""));
    }

    if (url.pathname === "/platform/probes") {
      if (request.method !== "POST") {
        return methodNotAllowed("POST");
      }
      if (!workflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* startWorkflow(request, workflow, RenovateProbeInput);
    }

    if (url.pathname === "/platform/cache-probes") {
      if (request.method !== "POST") {
        return methodNotAllowed("POST");
      }
      if (!cacheWorkflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* startWorkflow(request, cacheWorkflow, CacheProbeInput);
    }

    if (url.pathname === "/platform/timeout-probes") {
      if (request.method !== "POST") {
        return methodNotAllowed("POST");
      }
      if (!timeoutWorkflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* startWorkflow(request, timeoutWorkflow, TimeoutProbeInput);
    }

    const probePrefix = "/platform/probes/";
    if (url.pathname.startsWith(probePrefix)) {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      if (!workflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* workflowStatus(url.pathname.slice(probePrefix.length), workflow);
    }

    const cacheProbePrefix = "/platform/cache-probes/";
    if (url.pathname.startsWith(cacheProbePrefix)) {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      if (!cacheWorkflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* workflowStatus(url.pathname.slice(cacheProbePrefix.length), cacheWorkflow);
    }

    const timeoutProbePrefix = "/platform/timeout-probes/";
    if (url.pathname.startsWith(timeoutProbePrefix)) {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      if (!timeoutWorkflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* workflowStatus(url.pathname.slice(timeoutProbePrefix.length), timeoutWorkflow);
    }

    return yield* HttpServerResponse.json({ error: "not_found" }, { status: 404 });
  });

export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  {
    domain: ApiHostname,
    env: {
      GITHUB_APP_PRIVATE_KEY: Config.redacted("GITHUB_APP_PRIVATE_KEY"),
    },
    main: import.meta.url,
    subdomain: { enabled: false, previewsEnabled: false },
    url: false,
  },
  Effect.gen(function* () {
    const cacheProbes = yield* CacheProbeWorkflow;
    const probes = yield* RenovateProbeWorkflow;
    const repositoryRuns = yield* RepositoryRunWorkflow;
    const timeoutProbes = yield* TimeoutProbeWorkflow;
    const environment = yield* Cloudflare.Workers.WorkerEnvironment;
    const database = yield* Cloudflare.D1.QueryDatabase(Database);
    const runTriggerQueue = yield* GitHubRunTriggers;
    const runTriggers = yield* Cloudflare.Queues.WriteQueue(GitHubRunTriggers);
    const webhookDeadLetters = yield* GitHubWebhookDeadLetters;
    const webhookEvents = yield* GitHubWebhookEvents;
    const webhookDeadLetterQueueName = yield* yield* webhookDeadLetters.queueName;
    const http = yield* HttpClient.HttpClient;
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(Storage);

    const configuredPrivateKey = environment["GITHUB_APP_PRIVATE_KEY"];
    const privateKey = Redacted.isRedacted(configuredPrivateKey)
      ? String(Redacted.value(configuredPrivateKey))
      : String(configuredPrivateKey);
    const github = makeGitHubApi(makeGitHubApiTransport(http), privateKey);
    const githubStore = makeGitHubReconciliationStore(database);

    yield* Cloudflare.Workers.cron(REPOSITORY_DISPATCH_CRON, (controller) =>
      Effect.gen(function* () {
        const staleBefore = new Date(controller.scheduledTime - 60 * 60 * 1_000).toISOString();
        const active = yield* database
          .prepare(
            `SELECT r.id, r.status, w.workflow_instance_id
             FROM runs r LEFT JOIN workflow_instances w ON w.run_id = r.id
             WHERE r.status IN ('pending', 'running')
               AND COALESCE(r.started_at, r.requested_at) <= ?
             ORDER BY r.requested_at LIMIT 20`,
          )
          .bind(staleBefore)
          .all<{
            readonly id: string;
            readonly status: string;
            readonly workflow_instance_id: string | null;
          }>();
        yield* Effect.forEach(
          active.results,
          (run) =>
            Effect.gen(function* () {
              if (run.workflow_instance_id !== null) {
                const instance = yield* repositoryRuns.get(run.workflow_instance_id);
                const status = yield* instance.status();
                if (
                  typeof status === "object" &&
                  status !== null &&
                  "status" in status &&
                  (status.status === "running" || status.status === "pending")
                ) {
                  yield* instance.terminate();
                }
              }
              const finishedAt = new Date(controller.scheduledTime).toISOString();
              yield* database.batch([
                database
                  .prepare(
                    `UPDATE runs SET status = 'failed', finished_at = ?
                     WHERE id = ? AND status IN ('pending', 'running')`,
                  )
                  .bind(finishedAt, run.id),
                database
                  .prepare(
                    `UPDATE attempts SET status = 'failed', finished_at = ?,
                       failure_category = 'orchestration_timeout'
                     WHERE run_id = ? AND status IN ('pending', 'running')`,
                  )
                  .bind(finishedAt, run.id),
              ]);
            }),
          { discard: true },
        );

        yield* dispatchScheduledRepositoryRuns(
          controller.scheduledTime,
          {
            claimDue: (scheduledTime, limit) =>
              Effect.gen(function* () {
                const due = yield* database
                  .prepare(
                    `SELECT github_repository_id, schedule_interval_minutes
                   FROM repositories p
                   WHERE enabled = 1 AND is_archived = 0
                     AND next_run_at IS NOT NULL AND next_run_at <= ?
                     AND NOT EXISTS (
                       SELECT 1 FROM runs r
                       WHERE r.status IN ('pending', 'running')
                     )
                   ORDER BY next_run_at, github_repository_id LIMIT ?`,
                  )
                  .bind(new Date(scheduledTime).toISOString(), limit)
                  .all<{
                    readonly github_repository_id: number;
                    readonly schedule_interval_minutes: number;
                  }>();
                return yield* Effect.forEach(due.results, (repository) => {
                  const runId = crypto.randomUUID();
                  const nextRunAt = new Date(
                    scheduledTime + repository.schedule_interval_minutes * 60 * 1_000,
                  ).toISOString();
                  return database
                    .batch([
                      database
                        .prepare(
                          `INSERT INTO runs
                          (id, github_repository_id, trigger, dry_run, status,
                           idempotency_key, requested_at)
                         VALUES (?, ?, 'scheduled', 0, 'pending', ?, ?)`,
                        )
                        .bind(
                          runId,
                          repository.github_repository_id,
                          `scheduled:${repository.github_repository_id}:${scheduledTime}`,
                          new Date(scheduledTime).toISOString(),
                        ),
                      database
                        .prepare(
                          `UPDATE repositories SET next_run_at = ?,
                           last_scheduled_at = ?, updated_at = ?
                         WHERE github_repository_id = ?`,
                        )
                        .bind(
                          nextRunAt,
                          new Date(scheduledTime).toISOString(),
                          new Date(scheduledTime).toISOString(),
                          repository.github_repository_id,
                        ),
                    ])
                    .pipe(
                      Effect.as({
                        githubRepositoryId: repository.github_repository_id,
                        runId,
                      }),
                    );
                });
              }),
            failDispatch: (runId, finishedAt) =>
              database
                .prepare(
                  `UPDATE runs SET status = 'failed', finished_at = ?
                 WHERE id = ? AND status = 'pending'`,
                )
                .bind(finishedAt, runId)
                .run(),
          },
          {
            start: (runId) =>
              repositoryRuns.create({
                params: { runId },
                retention: {
                  errorRetention: "30 days",
                  successRetention: "7 days",
                },
              }),
          },
        );
      }),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<DependencyDashboardRunTrigger>(
      runTriggerQueue,
      {
        batchSize: 1,
        deadLetterQueue: webhookDeadLetterQueueName,
        maxConcurrency: 1,
        maxRetries: 5,
        retryDelay: "30 seconds",
      },
      (messages) =>
        Stream.runForEach(messages, ({ body }) =>
          Effect.gen(function* () {
            const existing = yield* database
              .prepare(`SELECT id FROM runs WHERE idempotency_key = ?`)
              .bind(`dependency-dashboard:${body.deliveryId}`)
              .first();
            if (existing !== null) return;

            const repository = yield* database
              .prepare(
                `SELECT schedule_interval_minutes FROM repositories p
                 WHERE github_repository_id = ? AND enabled = 1
                   AND is_archived = 0`,
              )
              .bind(body.repositoryId)
              .first<{ readonly schedule_interval_minutes: number }>();
            if (repository === null) return;
            const active = yield* database
              .prepare(
                `SELECT id FROM runs
                 WHERE status IN ('pending', 'running') LIMIT 1`,
              )
              .first();
            const nowMillis = yield* Clock.currentTimeMillis;
            const now = new Date(nowMillis).toISOString();
            if (active !== null) {
              yield* database
                .prepare(
                  `UPDATE repositories SET next_run_at = ?, updated_at = ?
                   WHERE github_repository_id = ?`,
                )
                .bind(now, now, body.repositoryId)
                .run();
              return;
            }

            const runId = crypto.randomUUID();
            const nextRunAt = new Date(
              nowMillis + repository.schedule_interval_minutes * 60 * 1_000,
            ).toISOString();
            yield* database.batch([
              database
                .prepare(
                  `INSERT INTO runs
                    (id, github_repository_id, trigger, dry_run, status,
                     idempotency_key, requested_at)
                   VALUES (?, ?, 'scheduled', 0, 'pending', ?, ?)`,
                )
                .bind(runId, body.repositoryId, `dependency-dashboard:${body.deliveryId}`, now),
              database
                .prepare(
                  `UPDATE repositories SET next_run_at = ?, updated_at = ?
                   WHERE github_repository_id = ?`,
                )
                .bind(nextRunAt, now, body.repositoryId),
            ]);
            const started = yield* Effect.exit(
              repositoryRuns.create({
                params: { runId },
                retention: {
                  errorRetention: "30 days",
                  successRetention: "7 days",
                },
              }),
            );
            if (started._tag === "Failure") {
              yield* database
                .prepare(
                  `UPDATE runs SET status = 'failed', finished_at = ?
                   WHERE id = ? AND status = 'pending'`,
                )
                .bind(now, runId)
                .run();
            }
          }),
        ),
    );

    yield* Cloudflare.Queues.consumeQueueMessages<GitHubWebhookQueueMessage>(
      webhookEvents,
      {
        batchSize: 1,
        deadLetterQueue: webhookDeadLetterQueueName,
        maxConcurrency: 1,
        maxRetries: 5,
        retryDelay: "30 seconds",
      },
      (messages) =>
        Stream.runForEach(messages, ({ body }) =>
          Effect.gen(function* () {
            const delivery = yield* database
              .prepare(
                `SELECT delivery_id, event_name, action, github_installation_id,
                        payload_object_key, status
                 FROM github_webhook_deliveries WHERE delivery_id = ?`,
              )
              .bind(body.deliveryId)
              .first<{
                readonly action: string | null;
                readonly delivery_id: string;
                readonly event_name: string;
                readonly github_installation_id: number | null;
                readonly payload_object_key: string;
                readonly status: string;
              }>();
            if (
              delivery === null ||
              delivery.status === "processed" ||
              delivery.status === "ignored"
            ) {
              return;
            }

            yield* database
              .prepare(
                `UPDATE github_webhook_deliveries
                 SET status = 'processing', processing_attempts = processing_attempts + 1,
                     last_error = NULL WHERE delivery_id = ?`,
              )
              .bind(delivery.delivery_id)
              .run();

            const nowMillis = yield* Clock.currentTimeMillis;
            const now = new Date(nowMillis).toISOString();
            const payloadObject = yield* bucket.get(delivery.payload_object_key);
            if (payloadObject === null) {
              return yield* Effect.fail(new Error("GitHub webhook payload is unavailable"));
            }
            const payloadText = yield* payloadObject.text();
            const payload = yield* Effect.try(() => JSON.parse(payloadText));
            const acceleration = githubRunAcceleration(
              delivery.event_name,
              delivery.action,
              payload,
            );
            if (acceleration !== undefined) {
              if (acceleration.mode === "dependency-dashboard") {
                const rawQueue = yield* runTriggers.raw;
                yield* Effect.tryPromise(() =>
                  rawQueue.send(
                    {
                      deliveryId: delivery.delivery_id,
                      repositoryId: acceleration.repositoryId,
                    } satisfies DependencyDashboardRunTrigger,
                    {
                      delaySeconds: DEPENDENCY_DASHBOARD_DISPATCH_DELAY_SECONDS,
                    },
                  ),
                );
              } else {
                const nextRunAt = new Date(
                  nowMillis + GITHUB_RUN_ACCELERATION_DELAY_MS,
                ).toISOString();
                yield* database
                  .prepare(
                    `UPDATE repositories SET
                       next_run_at = CASE
                         WHEN next_run_at IS NULL OR next_run_at > ? THEN ?
                         ELSE next_run_at
                       END,
                       updated_at = ?
                     WHERE github_repository_id = ? AND enabled = 1
                       AND is_archived = 0`,
                  )
                  .bind(nextRunAt, nextRunAt, now, acceleration.repositoryId)
                  .run();
              }
              yield* database
                .prepare(
                  `UPDATE github_webhook_deliveries
                   SET status = 'processed', processed_at = ?
                   WHERE delivery_id = ?`,
                )
                .bind(now, delivery.delivery_id)
                .run();
              return;
            }

            if (
              delivery.github_installation_id === null ||
              !shouldReconcileGitHubEvent(delivery.event_name)
            ) {
              yield* database
                .prepare(
                  `UPDATE github_webhook_deliveries
                   SET status = 'ignored', processed_at = ? WHERE delivery_id = ?`,
                )
                .bind(now, delivery.delivery_id)
                .run();
              return;
            }

            if (delivery.event_name === "installation" && delivery.action === "deleted") {
              yield* githubStore.deactivateInstallation(delivery.github_installation_id, now);
            } else {
              yield* reconcileGitHubInstallation(
                delivery.github_installation_id,
                github,
                githubStore,
                now,
              );
            }
            yield* database
              .prepare(
                `UPDATE github_webhook_deliveries
                 SET status = 'processed', processed_at = ? WHERE delivery_id = ?`,
              )
              .bind(now, delivery.delivery_id)
              .run();
          }).pipe(
            Effect.tapError(() =>
              database
                .prepare(
                  `UPDATE github_webhook_deliveries
                   SET status = 'failed', last_error = ? WHERE delivery_id = ?`,
                )
                .bind("GitHub installation reconciliation failed", body.deliveryId)
                .run(),
            ),
          ),
        ),
    );

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return yield* handleRequest(
          request,
          probes,
          cacheProbes,
          timeoutProbes,
          {
            list: () =>
              database
                .prepare(
                  `SELECT github_repository_id AS githubRepositoryId,
                        github_installation_id AS githubInstallationId,
                        owner, name, full_name AS fullName,
                        default_branch AS defaultBranch,
                        enabled, is_private AS isPrivate,
                        is_archived AS isArchived,
                        schedule_interval_minutes AS scheduleIntervalMinutes,
                        next_run_at AS nextRunAt,
                        last_scheduled_at AS lastScheduledAt,
                        updated_at AS updatedAt
                 FROM repositories ORDER BY owner, name`,
                )
                .all()
                .pipe(Effect.map((result) => result.results)),
          },
          {
            cancel: (runId) => {
              const now = new Date().toISOString();
              return database
                .batch([
                  database
                    .prepare(
                      `UPDATE runs SET status = 'cancelled', finished_at = ?
                       WHERE id = ? AND status IN ('pending', 'running')`,
                    )
                    .bind(now, runId),
                  database
                    .prepare(
                      `UPDATE attempts SET status = 'cancelled', finished_at = ?
                       WHERE run_id = ? AND status IN ('pending', 'running')`,
                    )
                    .bind(now, runId),
                ])
                .pipe(Effect.asVoid);
            },
            get: (runId) =>
              Effect.gen(function* () {
                const run = yield* database
                  .prepare(
                    `SELECT r.*, a.id AS attempt_id, a.status AS attempt_status,
                          a.exit_code, a.failure_category, a.failure_detail,
                          a.log_object_key, a.cache_restore_status,
                          a.cache_backup_status
                   FROM runs r LEFT JOIN attempts a ON a.run_id = r.id
                   WHERE r.id = ? ORDER BY a.attempt_number DESC LIMIT 1`,
                  )
                  .bind(runId)
                  .first();
                const workflow = yield* database
                  .prepare(
                    `SELECT workflow_instance_id FROM workflow_instances
                     WHERE run_id = ?`,
                  )
                  .bind(runId)
                  .first<{ readonly workflow_instance_id: string }>();
                if (workflow === null) return { run, workflow: null };
                const instance = yield* repositoryRuns.get(workflow.workflow_instance_id);
                const workflowStatus = yield* instance.status();
                if (
                  typeof workflowStatus === "object" &&
                  workflowStatus !== null &&
                  "status" in workflowStatus &&
                  (workflowStatus.status === "errored" || workflowStatus.status === "terminated")
                ) {
                  const now = new Date().toISOString();
                  yield* database.batch([
                    database
                      .prepare(
                        `UPDATE runs SET status = 'failed', finished_at = ?
                         WHERE id = ? AND status IN ('pending', 'running')`,
                      )
                      .bind(now, runId),
                    database
                      .prepare(
                        `UPDATE attempts SET status = 'failed', finished_at = ?,
                           failure_category = 'orchestration_failure'
                         WHERE run_id = ? AND status IN ('pending', 'running')`,
                      )
                      .bind(now, runId),
                  ]);
                }
                return { run, workflow: workflowStatus };
              }),
            list: () =>
              database
                .prepare(
                  `SELECT r.id, r.github_repository_id AS githubRepositoryId,
                          p.full_name AS repository, r.trigger, r.status,
                          r.requested_at AS requestedAt,
                          r.started_at AS startedAt,
                          r.finished_at AS finishedAt,
                          a.status AS attemptStatus, a.exit_code AS exitCode,
                          a.failure_category AS failureCategory,
                          a.cache_restore_status AS cacheRestoreStatus,
                          a.cache_backup_status AS cacheBackupStatus
                   FROM runs r JOIN repositories p
                     ON p.github_repository_id = r.github_repository_id
                   LEFT JOIN attempts a ON a.run_id = r.id
                   ORDER BY r.requested_at DESC, a.attempt_number DESC
                   LIMIT 100`,
                )
                .all()
                .pipe(Effect.map((result) => result.results)),
            logs: (runId) =>
              Effect.gen(function* () {
                const attempt = yield* database
                  .prepare(
                    `SELECT log_object_key FROM attempts
                     WHERE run_id = ? AND log_object_key IS NOT NULL
                     ORDER BY attempt_number DESC LIMIT 1`,
                  )
                  .bind(runId)
                  .first<{ readonly log_object_key: string }>();
                if (attempt === null) return undefined;
                const object = yield* bucket.get(attempt.log_object_key);
                return object === null ? undefined : yield* object.text();
              }).pipe(
                Effect.catch((error) =>
                  Effect.succeed(
                    JSON.stringify({
                      error: "log_storage_failure",
                      message: String(error),
                    }),
                  ),
                ),
              ),
            start: (githubRepositoryId) =>
              Effect.gen(function* () {
                const repository = yield* database
                  .prepare(
                    `SELECT github_repository_id FROM repositories
                   WHERE github_repository_id = ? AND enabled = 1 AND is_archived = 0`,
                  )
                  .bind(githubRepositoryId)
                  .first();
                const active = yield* database
                  .prepare(
                    `SELECT id FROM runs
                     WHERE status IN ('pending', 'running') LIMIT 1`,
                  )
                  .first();
                if (repository === null || active !== null) return undefined;
                const runId = crypto.randomUUID();
                yield* database
                  .prepare(
                    `INSERT INTO runs
                    (id, github_repository_id, trigger, dry_run, status)
                   VALUES (?, ?, 'manual', 0, 'pending')`,
                  )
                  .bind(runId, githubRepositoryId)
                  .run();
                const instance = yield* repositoryRuns.create({
                  params: { runId },
                  retention: {
                    errorRetention: "30 days",
                    successRetention: "7 days",
                  },
                });
                return { runId, workflowInstanceId: instance.id };
              }),
          },
        );
      }),
    };
  }).pipe(
    Effect.provide([
      Cloudflare.D1.QueryDatabaseBinding,
      Cloudflare.Queues.EventSourceLive,
      Cloudflare.Queues.WriteQueueBinding,
      Cloudflare.Workers.CronEventSourceLive,
      Cloudflare.R2.ReadWriteBucketBinding,
      FetchHttpClient.layer,
    ]),
  ),
) {}
