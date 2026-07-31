import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import RepositorySandbox, {
  type RenovateVersionProcessLogs,
  type RenovateVersionProcessStatus,
} from "./repository-sandbox.ts";
import { Storage } from "./resources.ts";
import { isTerminalProcess } from "./sandbox-api.ts";

export const RenovateProbeInput = Schema.Struct({
  repositoryId: Schema.String.check(Schema.isMinLength(1)),
});

export type RenovateProbeInput = typeof RenovateProbeInput.Type;

export const RENOVATE_PROBE_POLL_ATTEMPTS = 10;
export const RENOVATE_PROBE_POLL_INTERVAL = "2 seconds";

export type RenovateProbeOutcome =
  | {
      readonly outcome: "success";
      readonly processId: string;
      readonly renovateVersion: string;
      readonly repositoryId: string;
    }
  | {
      readonly exitCode: number | undefined;
      readonly outcome: "failure";
      readonly processId: string;
      readonly repositoryId: string;
      readonly status: RenovateVersionProcessStatus["status"];
    }
  | {
      readonly outcome: "timeout";
      readonly processId: string;
      readonly repositoryId: string;
    };

export type LogPersistenceResult =
  | {
      readonly objectKey: string;
      readonly outcome: "stored";
    }
  | {
      readonly objectKey: string;
      readonly outcome: "failed";
    };

export type RuntimeCleanupResult =
  | { readonly outcome: "destroyed" }
  | { readonly outcome: "failed" };

export type RenovateProbeResult = RenovateProbeOutcome & {
  readonly cleanup: RuntimeCleanupResult;
  readonly logs: LogPersistenceResult;
};

interface ProbeExecution {
  readonly logs: RenovateVersionProcessLogs;
  readonly outcome: RenovateProbeOutcome;
}

export interface RenovateProcessSandbox<R> {
  readonly destroyRuntime: () => Effect.Effect<void, unknown, R>;
  readonly renovateVersionLogs: (
    processId: string,
  ) => Effect.Effect<RenovateVersionProcessLogs, unknown, R>;
  readonly renovateVersionStatus: (
    processId: string,
  ) => Effect.Effect<RenovateVersionProcessStatus, unknown, R>;
  readonly startRenovateVersion: () => Effect.Effect<string, unknown, R>;
  readonly terminateRenovateVersion: (processId: string) => Effect.Effect<void, unknown, R>;
}

export interface ProbeLogStore<R> {
  readonly put: (key: string, body: string) => Effect.Effect<unknown, unknown, R>;
}

export interface RenovateProbeContext<R> {
  readonly instanceId: string;
  readonly logStore: ProbeLogStore<R>;
}

const taskOptions = {
  retries: { delay: 0, limit: 0 },
  timeout: "15 seconds",
} as const;

const ignoreExit = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.exit(effect).pipe(Effect.asVoid);

const readLogs = <R>(sandbox: RenovateProcessSandbox<R>, processId: string, stepName: string) =>
  Cloudflare.Workflows.task(
    stepName,
    sandbox.renovateVersionLogs(processId).pipe(Effect.orDie),
    taskOptions,
  );

const resultFromTerminalProcess = (
  input: RenovateProbeInput,
  process: RenovateVersionProcessStatus,
  logs: RenovateVersionProcessLogs,
): ProbeExecution => {
  if (process.status === "completed" && process.exitCode === 0) {
    return {
      logs,
      outcome: {
        outcome: "success",
        processId: process.processId,
        renovateVersion: logs.stdout.trim(),
        repositoryId: input.repositoryId,
      },
    };
  }

  return {
    logs,
    outcome: {
      exitCode: process.exitCode,
      outcome: "failure",
      processId: process.processId,
      repositoryId: input.repositoryId,
      status: process.status,
    },
  };
};

const executeProbe = <R>(
  input: RenovateProbeInput,
  sandbox: RenovateProcessSandbox<R>,
): Effect.Effect<ProbeExecution, never, Cloudflare.Workflows.WorkflowStep | R> =>
  Effect.gen(function* () {
    const processId = yield* Cloudflare.Workflows.task(
      "start-renovate-version",
      sandbox.startRenovateVersion().pipe(Effect.orDie),
      {
        ...taskOptions,
        rollback: () => ignoreExit(sandbox.destroyRuntime()),
      },
    );

    for (let attempt = 1; attempt <= RENOVATE_PROBE_POLL_ATTEMPTS; attempt += 1) {
      const process = yield* Cloudflare.Workflows.task(
        `renovate-version-status-${attempt}`,
        sandbox.renovateVersionStatus(processId).pipe(Effect.orDie),
        taskOptions,
      );

      if (isTerminalProcess(process.status)) {
        const logs = yield* readLogs(sandbox, processId, "read-renovate-version-logs");
        return resultFromTerminalProcess(input, process, logs);
      }

      if (attempt < RENOVATE_PROBE_POLL_ATTEMPTS) {
        yield* Cloudflare.Workflows.sleep(
          `wait-for-renovate-version-${attempt}`,
          RENOVATE_PROBE_POLL_INTERVAL,
        );
      }
    }

    yield* Cloudflare.Workflows.task(
      "terminate-renovate-version",
      sandbox.terminateRenovateVersion(processId).pipe(Effect.orDie),
      taskOptions,
    );
    const logs = yield* readLogs(sandbox, processId, "read-timed-out-renovate-version-logs");

    return {
      logs,
      outcome: {
        outcome: "timeout",
        processId,
        repositoryId: input.repositoryId,
      },
    };
  });

export const probeLogObjectKey = (instanceId: string): string =>
  `probes/${instanceId}/renovate-version.json`;

export const probeLogBody = (execution: ProbeExecution): string =>
  `${JSON.stringify(
    {
      ...execution.outcome,
      stderr: execution.logs.stderr,
      stdout: execution.logs.stdout,
    },
    undefined,
    2,
  )}\n`;

const persistLogs = <R>(execution: ProbeExecution, context: RenovateProbeContext<R>) => {
  const objectKey = probeLogObjectKey(context.instanceId);
  return Cloudflare.Workflows.task(
    "persist-renovate-version-logs",
    Effect.exit(context.logStore.put(objectKey, probeLogBody(execution))).pipe(
      Effect.map(
        (exit): LogPersistenceResult =>
          exit._tag === "Success"
            ? { objectKey, outcome: "stored" }
            : { objectKey, outcome: "failed" },
      ),
    ),
    taskOptions,
  );
};

const destroyRuntime = <R>(sandbox: RenovateProcessSandbox<R>) =>
  Cloudflare.Workflows.task(
    "destroy-renovate-runtime",
    Effect.exit(sandbox.destroyRuntime()).pipe(
      Effect.map(
        (exit): RuntimeCleanupResult =>
          exit._tag === "Success" ? { outcome: "destroyed" } : { outcome: "failed" },
      ),
    ),
    taskOptions,
  );

export const runRenovateProbe = <R>(
  input: RenovateProbeInput,
  getSandbox: (repositoryId: string) => RenovateProcessSandbox<R>,
  context: RenovateProbeContext<R>,
): Effect.Effect<RenovateProbeResult, never, Cloudflare.Workflows.WorkflowStep | R> =>
  Effect.gen(function* () {
    const sandbox = getSandbox(input.repositoryId);
    const execution = yield* executeProbe(input, sandbox);
    const logs = yield* persistLogs(execution, context);
    const cleanup = yield* destroyRuntime(sandbox);

    return { ...execution.outcome, cleanup, logs };
  });

export default class RenovateProbeWorkflow extends Cloudflare.Workflow<RenovateProbeWorkflow>()(
  "RenovateProbeWorkflow",
  Effect.gen(function* () {
    const sandboxes = yield* RepositorySandbox;
    const logStore = yield* Cloudflare.R2.ReadWriteBucket(Storage);

    return Effect.fn(function* (unknownInput: RenovateProbeInput) {
      const input = yield* Schema.decodeUnknownEffect(RenovateProbeInput)(unknownInput).pipe(
        Effect.orDie,
      );
      const event = yield* Cloudflare.Workflows.WorkflowEvent;

      return yield* runRenovateProbe(input, (repositoryId) => sandboxes.getByName(repositoryId), {
        instanceId: event.instanceId,
        logStore,
      });
    });
  }).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding)),
) {}
