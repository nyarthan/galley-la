import * as Cloudflare from "alchemy/Cloudflare";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { NormalRenovateRuntime } from "./renovate-runtime.ts";
import {
  makeSandboxApi,
  type ProcessInfo,
  type ProcessLogs,
  type ProcessStart,
  type StartProcessOptions,
} from "./sandbox-api.ts";

export class RuntimeCommandError extends Data.TaggedError("RuntimeCommandError")<{
  readonly exitCode: number;
  readonly stderr: string;
}> {}

export const RENOVATE_VERSION_COMMAND = "renovate --version";
export const RENOVATE_VERSION_TIMEOUT_MS = 30_000;

export interface RenovateVersionProcessStatus {
  readonly exitCode: number | undefined;
  readonly processId: string;
  readonly status: ProcessInfo["process"]["status"];
}

export interface RenovateVersionProcessLogs {
  readonly processId: string;
  readonly stderr: string;
  readonly stdout: string;
}

export interface SandboxProcessApi<E, R> {
  readonly getProcess: (processId: string) => Effect.Effect<ProcessInfo, E, R>;
  readonly getProcessLogs: (processId: string) => Effect.Effect<ProcessLogs, E, R>;
  readonly killProcess: (processId: string) => Effect.Effect<unknown, E, R>;
  readonly startProcess: (
    command: string,
    options?: StartProcessOptions,
  ) => Effect.Effect<ProcessStart, E, R>;
}

export const makeRenovateVersionProcess = <E, R>(sandbox: SandboxProcessApi<E, R>) => ({
  logs: (processId: string) =>
    sandbox.getProcessLogs(processId).pipe(
      Effect.map(
        (logs): RenovateVersionProcessLogs => ({
          processId: logs.processId,
          stderr: logs.stderr,
          stdout: logs.stdout,
        }),
      ),
    ),
  start: () =>
    sandbox
      .startProcess(RENOVATE_VERSION_COMMAND, {
        timeoutMs: RENOVATE_VERSION_TIMEOUT_MS,
      })
      .pipe(Effect.map((process) => process.processId)),
  status: (processId: string) =>
    sandbox.getProcess(processId).pipe(
      Effect.map(
        ({ process }): RenovateVersionProcessStatus => ({
          exitCode: process.exitCode,
          processId: process.id,
          status: process.status,
        }),
      ),
    ),
  terminate: (processId: string) => sandbox.killProcess(processId).pipe(Effect.asVoid),
});

export const renovateVersionFrom = Effect.fn(function* (result: {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly success: boolean;
}) {
  if (!result.success) {
    return yield* new RuntimeCommandError({
      exitCode: result.exitCode,
      stderr: result.stderr,
    });
  }

  return result.stdout.trim();
});

export default class RepositorySandbox extends Cloudflare.DurableObject<RepositorySandbox>()(
  "RepositorySandbox",
  Effect.gen(function* () {
    const runtime = yield* NormalRenovateRuntime;

    return Effect.gen(function* () {
      const { fetch } = yield* runtime.getTcpPort(3000);
      const sandbox = makeSandboxApi(fetch);
      const versionProcess = makeRenovateVersionProcess(sandbox);

      return {
        destroyRuntime: () => runtime.destroy(),
        renovateVersion: () =>
          sandbox
            .execute(RENOVATE_VERSION_COMMAND, RENOVATE_VERSION_TIMEOUT_MS)
            .pipe(Effect.flatMap(renovateVersionFrom)),
        renovateVersionLogs: versionProcess.logs,
        renovateVersionStatus: versionProcess.status,
        startRenovateVersion: versionProcess.start,
        terminateRenovateVersion: versionProcess.terminate,
      };
    });
  }).pipe(
    Effect.provide(
      Cloudflare.Containers.layer(NormalRenovateRuntime, {
        enableInternet: true,
      }),
    ),
  ),
) {}
