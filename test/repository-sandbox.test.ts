import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  makeRenovateVersionProcess,
  RENOVATE_VERSION_COMMAND,
  RENOVATE_VERSION_TIMEOUT_MS,
  renovateVersionFrom,
  RuntimeCommandError,
  type SandboxProcessApi,
} from "../src/repository-sandbox.ts";

describe("Repository Sandbox", () => {
  it.effect("manages a restricted background Renovate process", () =>
    Effect.gen(function* () {
      const starts: Array<{
        command: string;
        timeoutMs: number | undefined;
      }> = [];
      const terminated: string[] = [];
      const api: SandboxProcessApi<never, never> = {
        getProcess: (processId) =>
          Effect.succeed({
            process: {
              command: RENOVATE_VERSION_COMMAND,
              exitCode: 0,
              id: processId,
              pid: 42,
              startTime: "2026-07-31T00:00:00.000Z",
              status: "completed",
            },
            success: true,
            timestamp: "2026-07-31T00:00:01.000Z",
          }),
        getProcessLogs: (processId) =>
          Effect.succeed({
            processId,
            stderr: "",
            stdout: "43.279.0\n",
            success: true,
            timestamp: "2026-07-31T00:00:01.000Z",
          }),
        killProcess: (processId) =>
          Effect.sync(() => {
            terminated.push(processId);
          }),
        startProcess: (command, options) =>
          Effect.sync(() => {
            starts.push({ command, timeoutMs: options?.timeoutMs });
            return {
              command,
              pid: 42,
              processId: "process-1",
              success: true,
              timestamp: "2026-07-31T00:00:00.000Z",
            };
          }),
      };
      const process = makeRenovateVersionProcess(api);

      const processId = yield* process.start();
      const status = yield* process.status(processId);
      const logs = yield* process.logs(processId);
      yield* process.terminate(processId);

      assert.deepStrictEqual(starts, [
        {
          command: RENOVATE_VERSION_COMMAND,
          timeoutMs: RENOVATE_VERSION_TIMEOUT_MS,
        },
      ]);
      assert.deepStrictEqual(status, {
        exitCode: 0,
        processId: "process-1",
        status: "completed",
      });
      assert.deepStrictEqual(logs, {
        processId: "process-1",
        stderr: "",
        stdout: "43.279.0\n",
      });
      assert.deepStrictEqual(terminated, ["process-1"]);
    }),
  );

  it.effect("extracts a successful Renovate version", () =>
    Effect.gen(function* () {
      const version = yield* renovateVersionFrom({
        exitCode: 0,
        stderr: "",
        stdout: "43.279.0\n",
        success: true,
      });

      assert.strictEqual(version, "43.279.0");
    }),
  );

  it.effect("preserves command failure details", () =>
    Effect.gen(function* () {
      const error = yield* renovateVersionFrom({
        exitCode: 1,
        stderr: "command failed",
        stdout: "",
        success: false,
      }).pipe(Effect.flip);

      assert.instanceOf(error, RuntimeCommandError);
      assert.strictEqual(error.exitCode, 1);
      assert.strictEqual(error.stderr, "command failed");
    }),
  );
});
