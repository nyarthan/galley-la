import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import RepositorySandbox, {
  type RenovateVersionProcessLogs,
  type RenovateVersionProcessStatus,
} from "./repository-sandbox.ts";
import { isTerminalProcess } from "./sandbox-api.ts";

export const RenovateProbeInput = Schema.Struct({
  repositoryId: Schema.String.check(Schema.isMinLength(1)),
});

export type RenovateProbeInput = typeof RenovateProbeInput.Type;

export const RENOVATE_PROBE_POLL_ATTEMPTS = 10;
export const RENOVATE_PROBE_POLL_INTERVAL = "2 seconds";

export type RenovateProbeResult =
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
      readonly stderr: string;
      readonly stdout: string;
    }
  | {
      readonly outcome: "timeout";
      readonly processId: string;
      readonly repositoryId: string;
      readonly stderr: string;
      readonly stdout: string;
    };

export interface RenovateProcessSandbox<R> {
  readonly renovateVersionLogs: (
    processId: string,
  ) => Effect.Effect<RenovateVersionProcessLogs, unknown, R>;
  readonly renovateVersionStatus: (
    processId: string,
  ) => Effect.Effect<RenovateVersionProcessStatus, unknown, R>;
  readonly startRenovateVersion: () => Effect.Effect<string, unknown, R>;
  readonly terminateRenovateVersion: (processId: string) => Effect.Effect<void, unknown, R>;
}

const taskOptions = {
  retries: { delay: 0, limit: 0 },
  timeout: "15 seconds",
} as const;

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
): RenovateProbeResult => {
  if (process.status === "completed" && process.exitCode === 0) {
    return {
      outcome: "success",
      processId: process.processId,
      renovateVersion: logs.stdout.trim(),
      repositoryId: input.repositoryId,
    };
  }

  return {
    exitCode: process.exitCode,
    outcome: "failure",
    processId: process.processId,
    repositoryId: input.repositoryId,
    status: process.status,
    stderr: logs.stderr,
    stdout: logs.stdout,
  };
};

export const runRenovateProbe = <R>(
  input: RenovateProbeInput,
  getSandbox: (repositoryId: string) => RenovateProcessSandbox<R>,
): Effect.Effect<RenovateProbeResult, never, Cloudflare.Workflows.WorkflowStep | R> =>
  Effect.gen(function* () {
    const sandbox = getSandbox(input.repositoryId);
    const processId = yield* Cloudflare.Workflows.task(
      "start-renovate-version",
      sandbox.startRenovateVersion().pipe(Effect.orDie),
      taskOptions,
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
      outcome: "timeout",
      processId,
      repositoryId: input.repositoryId,
      stderr: logs.stderr,
      stdout: logs.stdout,
    };
  });

export default class RenovateProbeWorkflow extends Cloudflare.Workflow<RenovateProbeWorkflow>()(
  "RenovateProbeWorkflow",
  Effect.gen(function* () {
    const sandboxes = yield* RepositorySandbox;

    return Effect.fn(function* (unknownInput: RenovateProbeInput) {
      const input = yield* Schema.decodeUnknownEffect(RenovateProbeInput)(unknownInput).pipe(
        Effect.orDie,
      );

      return yield* runRenovateProbe(input, (repositoryId) => sandboxes.getByName(repositoryId));
    });
  }),
) {}
