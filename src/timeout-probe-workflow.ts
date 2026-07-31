import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import RepositorySandbox, {
  type RestrictedProcessLogs,
  type RestrictedProcessStatus,
} from "./repository-sandbox.ts";
import { Storage } from "./resources.ts";
import { isTerminalProcess } from "./sandbox-api.ts";

export const TimeoutProbeInput = Schema.Struct({
  repositoryId: Schema.String.check(Schema.isMinLength(1)),
});

export type TimeoutProbeInput = typeof TimeoutProbeInput.Type;

export const TIMEOUT_PROBE_POLL_ATTEMPTS = 3;
export const TIMEOUT_PROBE_POLL_INTERVAL = "1 second";

export interface TimeoutProbeSandbox<R> {
  readonly destroyRuntime: () => Effect.Effect<void, unknown, R>;
  readonly startTimeoutProbe: () => Effect.Effect<string, unknown, R>;
  readonly terminateTimeoutProbe: (processId: string) => Effect.Effect<void, unknown, R>;
  readonly timeoutProbeLogs: (
    processId: string,
  ) => Effect.Effect<RestrictedProcessLogs, unknown, R>;
  readonly timeoutProbeStatus: (
    processId: string,
  ) => Effect.Effect<RestrictedProcessStatus, unknown, R>;
}

export interface TimeoutProbeLogStore<R> {
  readonly put: (key: string, value: string) => Effect.Effect<unknown, unknown, R>;
}

export interface TimeoutProbeResult {
  readonly cleanup: "destroyed" | "failed";
  readonly exitCode: number | undefined;
  readonly logs:
    | { readonly objectKey: string; readonly outcome: "stored" }
    | { readonly objectKey: string; readonly outcome: "failed" };
  readonly outcome: "timeout" | "unexpected_exit";
  readonly processId: string;
  readonly repositoryId: string;
  readonly status: RestrictedProcessStatus["status"];
}

export const timeoutProbeLogObjectKey = (instanceId: string): string =>
  `timeout-probes/${instanceId}/process.json`;

const taskOptions = {
  retries: { delay: 0, limit: 0 },
  timeout: "30 seconds",
} as const;

export const runTimeoutProbe = <SandboxReq, StoreReq>(
  input: TimeoutProbeInput,
  instanceId: string,
  getSandbox: (repositoryId: string) => TimeoutProbeSandbox<SandboxReq>,
  logStore: TimeoutProbeLogStore<StoreReq>,
): Effect.Effect<
  TimeoutProbeResult,
  never,
  Cloudflare.Workflows.WorkflowStep | SandboxReq | StoreReq
> =>
  Effect.gen(function* () {
    const sandbox = getSandbox(input.repositoryId);
    const processId = yield* Cloudflare.Workflows.task(
      "start-timeout-probe",
      sandbox.startTimeoutProbe().pipe(Effect.orDie),
      {
        ...taskOptions,
        rollback: () => Effect.exit(sandbox.destroyRuntime()).pipe(Effect.asVoid),
      },
    );

    let finalStatus: RestrictedProcessStatus | undefined;
    for (let attempt = 1; attempt <= TIMEOUT_PROBE_POLL_ATTEMPTS; attempt += 1) {
      const status = yield* Cloudflare.Workflows.task(
        `timeout-probe-status-${attempt}`,
        sandbox.timeoutProbeStatus(processId).pipe(Effect.orDie),
        taskOptions,
      );
      if (isTerminalProcess(status.status)) {
        finalStatus = status;
        break;
      }
      if (attempt < TIMEOUT_PROBE_POLL_ATTEMPTS) {
        yield* Cloudflare.Workflows.sleep(
          `wait-for-timeout-probe-${attempt}`,
          TIMEOUT_PROBE_POLL_INTERVAL,
        );
      }
    }

    const timedOut = finalStatus === undefined;
    if (timedOut) {
      yield* Cloudflare.Workflows.task(
        "terminate-timeout-probe",
        sandbox.terminateTimeoutProbe(processId).pipe(Effect.orDie),
        taskOptions,
      );
      finalStatus = yield* Cloudflare.Workflows.task(
        "read-post-termination-status",
        sandbox.timeoutProbeStatus(processId).pipe(Effect.orDie),
        taskOptions,
      );
    }

    if (finalStatus === undefined) {
      return yield* Effect.die("timeout probe completed without a final status");
    }
    const completedStatus = finalStatus;

    const logs = yield* Cloudflare.Workflows.task(
      "read-timeout-probe-logs",
      sandbox.timeoutProbeLogs(processId).pipe(Effect.orDie),
      taskOptions,
    );
    const objectKey = timeoutProbeLogObjectKey(instanceId);
    const logPersistence = yield* Cloudflare.Workflows.task(
      "persist-timeout-probe-logs",
      Effect.exit(
        logStore.put(
          objectKey,
          `${JSON.stringify(
            {
              exitCode: completedStatus.exitCode,
              outcome: timedOut ? "timeout" : "unexpected_exit",
              processId,
              repositoryId: input.repositoryId,
              status: completedStatus.status,
              stderr: logs.stderr,
              stdout: logs.stdout,
            },
            undefined,
            2,
          )}\n`,
        ),
      ).pipe(
        Effect.map((exit) =>
          exit._tag === "Success"
            ? ({ objectKey, outcome: "stored" } as const)
            : ({ objectKey, outcome: "failed" } as const),
        ),
      ),
      taskOptions,
    );
    const cleanup = yield* Cloudflare.Workflows.task(
      "destroy-timeout-probe-runtime",
      Effect.exit(sandbox.destroyRuntime()).pipe(
        Effect.map((exit) =>
          exit._tag === "Success" ? ("destroyed" as const) : ("failed" as const),
        ),
      ),
      taskOptions,
    );

    return {
      cleanup,
      exitCode: completedStatus.exitCode,
      logs: logPersistence,
      outcome: timedOut ? "timeout" : "unexpected_exit",
      processId,
      repositoryId: input.repositoryId,
      status: completedStatus.status,
    };
  });

export default class TimeoutProbeWorkflow extends Cloudflare.Workflow<TimeoutProbeWorkflow>()(
  "TimeoutProbeWorkflow",
  Effect.gen(function* () {
    const sandboxes = yield* RepositorySandbox;
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(Storage);

    return Effect.fn(function* (unknownInput: TimeoutProbeInput) {
      const input = yield* Schema.decodeUnknownEffect(TimeoutProbeInput)(unknownInput).pipe(
        Effect.orDie,
      );
      const event = yield* Cloudflare.Workflows.WorkflowEvent;

      return yield* runTimeoutProbe(
        input,
        event.instanceId,
        (repositoryId) => sandboxes.getByName(repositoryId),
        { put: (key, value) => bucket.put(key, value) },
      );
    });
  }).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding)),
) {}
