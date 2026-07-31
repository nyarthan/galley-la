import * as Cloudflare from "alchemy/Cloudflare";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  RENOVATE_PROBE_POLL_ATTEMPTS,
  RenovateProbeInput,
  runRenovateProbe,
  type RenovateProcessSandbox,
} from "../src/renovate-probe-workflow.ts";

const makeWorkflowStep = (sleeps: string[] = []) => ({
  do: <T>(options: Cloudflare.Workflows.WorkflowTaskOptions<T>) => options.effect,
  sleep: (name: string) =>
    Effect.sync(() => {
      sleeps.push(name);
    }),
  sleepUntil: () => Effect.void,
  waitForEvent: () => Effect.die("not implemented in this test"),
});

const processLogs = {
  processId: "process-1",
  stderr: "",
  stdout: "43.279.0\n",
} as const;

const run = (sandbox: RenovateProcessSandbox<never>, sleeps: string[] = []) =>
  runRenovateProbe({ repositoryId: "github-repository-123" }, () => sandbox).pipe(
    Effect.provideService(Cloudflare.Workflows.WorkflowStep, makeWorkflowStep(sleeps)),
  );

describe("Renovate probe Workflow", () => {
  it.effect("polls a background process to successful completion", () =>
    Effect.gen(function* () {
      const sleeps: string[] = [];
      let statusCalls = 0;
      const result = yield* run(
        {
          renovateVersionLogs: () => Effect.succeed(processLogs),
          renovateVersionStatus: () =>
            Effect.sync(() => {
              statusCalls += 1;
              return {
                exitCode: statusCalls === 1 ? undefined : 0,
                processId: "process-1",
                status: statusCalls === 1 ? "running" : "completed",
              } as const;
            }),
          startRenovateVersion: () => Effect.succeed("process-1"),
          terminateRenovateVersion: () => Effect.die("a completed process must not be terminated"),
        },
        sleeps,
      );

      assert.strictEqual(statusCalls, 2);
      assert.deepStrictEqual(sleeps, ["wait-for-renovate-version-1"]);
      assert.deepStrictEqual(result, {
        outcome: "success",
        processId: "process-1",
        renovateVersion: "43.279.0",
        repositoryId: "github-repository-123",
      });
    }),
  );

  it.effect("returns process failure details", () =>
    Effect.gen(function* () {
      const result = yield* run({
        renovateVersionLogs: () =>
          Effect.succeed({
            processId: "process-1",
            stderr: "renovate failed",
            stdout: "",
          }),
        renovateVersionStatus: () =>
          Effect.succeed({
            exitCode: 1,
            processId: "process-1",
            status: "failed",
          }),
        startRenovateVersion: () => Effect.succeed("process-1"),
        terminateRenovateVersion: () => Effect.die("a failed process must not be terminated again"),
      });

      assert.deepStrictEqual(result, {
        exitCode: 1,
        outcome: "failure",
        processId: "process-1",
        repositoryId: "github-repository-123",
        status: "failed",
        stderr: "renovate failed",
        stdout: "",
      });
    }),
  );

  it.effect("terminates a process that exceeds the polling deadline", () =>
    Effect.gen(function* () {
      const sleeps: string[] = [];
      let statusCalls = 0;
      const terminated: string[] = [];
      const result = yield* run(
        {
          renovateVersionLogs: () =>
            Effect.succeed({
              processId: "process-1",
              stderr: "terminated",
              stdout: "partial output",
            }),
          renovateVersionStatus: () =>
            Effect.sync(() => {
              statusCalls += 1;
              return {
                exitCode: undefined,
                processId: "process-1",
                status: "running",
              } as const;
            }),
          startRenovateVersion: () => Effect.succeed("process-1"),
          terminateRenovateVersion: (processId) =>
            Effect.sync(() => {
              terminated.push(processId);
            }),
        },
        sleeps,
      );

      assert.strictEqual(statusCalls, RENOVATE_PROBE_POLL_ATTEMPTS);
      assert.strictEqual(sleeps.length, RENOVATE_PROBE_POLL_ATTEMPTS - 1);
      assert.deepStrictEqual(terminated, ["process-1"]);
      assert.deepStrictEqual(result, {
        outcome: "timeout",
        processId: "process-1",
        repositoryId: "github-repository-123",
        stderr: "terminated",
        stdout: "partial output",
      });
    }),
  );

  it.effect("rejects an empty repository identity", () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(
        Schema.decodeUnknownEffect(RenovateProbeInput)({ repositoryId: "" }),
      );

      assert.strictEqual(result._tag, "Failure");
    }),
  );
});
