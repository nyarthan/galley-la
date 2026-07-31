import * as Cloudflare from "alchemy/Cloudflare";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
  probeLogObjectKey,
  RENOVATE_PROBE_POLL_ATTEMPTS,
  RenovateProbeInput,
  runRenovateProbe,
  type ProbeLogStore,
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

interface RunOptions {
  readonly logStore?: ProbeLogStore<never>;
  readonly sleeps?: string[];
}

const run = (sandbox: RenovateProcessSandbox<never>, options: RunOptions = {}) =>
  runRenovateProbe({ repositoryId: "github-repository-123" }, () => sandbox, {
    instanceId: "workflow-instance-1",
    logStore:
      options.logStore ?? ({ put: () => Effect.succeed(undefined) } satisfies ProbeLogStore<never>),
  }).pipe(
    Effect.provideService(Cloudflare.Workflows.WorkflowStep, makeWorkflowStep(options.sleeps)),
  );

const successfulSandbox = (destroyed: string[]): RenovateProcessSandbox<never> => {
  let statusCalls = 0;
  return {
    destroyRuntime: () =>
      Effect.sync(() => {
        destroyed.push("destroyed");
      }),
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
  };
};

describe("Renovate probe Workflow", () => {
  it.effect("persists logs and destroys the runtime after success", () =>
    Effect.gen(function* () {
      const destroyed: string[] = [];
      const sleeps: string[] = [];
      const writes: Array<{ body: string; key: string }> = [];
      const result = yield* run(successfulSandbox(destroyed), {
        logStore: {
          put: (key, body) =>
            Effect.sync(() => {
              writes.push({ body, key });
            }),
        },
        sleeps,
      });

      assert.deepStrictEqual(sleeps, ["wait-for-renovate-version-1"]);
      assert.deepStrictEqual(destroyed, ["destroyed"]);
      assert.strictEqual(writes.length, 1);
      assert.strictEqual(writes[0]?.key, probeLogObjectKey("workflow-instance-1"));
      assert.deepStrictEqual(JSON.parse(writes[0]?.body ?? ""), {
        outcome: "success",
        processId: "process-1",
        renovateVersion: "43.279.0",
        repositoryId: "github-repository-123",
        stderr: "",
        stdout: "43.279.0\n",
      });
      assert.deepStrictEqual(result, {
        cleanup: { outcome: "destroyed" },
        logs: {
          objectKey: "probes/workflow-instance-1/renovate-version.json",
          outcome: "stored",
        },
        outcome: "success",
        processId: "process-1",
        renovateVersion: "43.279.0",
        repositoryId: "github-repository-123",
      });
    }),
  );

  it.effect("persists process failure details before cleanup", () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const result = yield* run(
        {
          destroyRuntime: () => Effect.void,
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
          terminateRenovateVersion: () =>
            Effect.die("a failed process must not be terminated again"),
        },
        {
          logStore: {
            put: (_key, body) =>
              Effect.sync(() => {
                writes.push(body);
              }),
          },
        },
      );

      assert.strictEqual(JSON.parse(writes[0] ?? "").stderr, "renovate failed");
      assert.deepStrictEqual(result, {
        cleanup: { outcome: "destroyed" },
        exitCode: 1,
        logs: {
          objectKey: "probes/workflow-instance-1/renovate-version.json",
          outcome: "stored",
        },
        outcome: "failure",
        processId: "process-1",
        repositoryId: "github-repository-123",
        status: "failed",
      });
    }),
  );

  it.effect("terminates a process that exceeds the polling deadline", () =>
    Effect.gen(function* () {
      const sleeps: string[] = [];
      let statusCalls = 0;
      const terminated: string[] = [];
      const destroyed: string[] = [];
      const result = yield* run(
        {
          destroyRuntime: () =>
            Effect.sync(() => {
              destroyed.push("destroyed");
            }),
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
        { sleeps },
      );

      assert.strictEqual(statusCalls, RENOVATE_PROBE_POLL_ATTEMPTS);
      assert.strictEqual(sleeps.length, RENOVATE_PROBE_POLL_ATTEMPTS - 1);
      assert.deepStrictEqual(terminated, ["process-1"]);
      assert.deepStrictEqual(destroyed, ["destroyed"]);
      assert.strictEqual(result.outcome, "timeout");
      assert.deepStrictEqual(result.cleanup, { outcome: "destroyed" });
    }),
  );

  it.effect("reports log and cleanup degradation without losing success", () =>
    Effect.gen(function* () {
      const sandbox = successfulSandbox([]);
      const result = yield* run(
        {
          ...sandbox,
          destroyRuntime: () => Effect.fail("cleanup unavailable"),
        },
        {
          logStore: {
            put: () => Effect.fail("R2 unavailable"),
          },
        },
      );

      assert.strictEqual(result.outcome, "success");
      assert.deepStrictEqual(result.logs, {
        objectKey: "probes/workflow-instance-1/renovate-version.json",
        outcome: "failed",
      });
      assert.deepStrictEqual(result.cleanup, { outcome: "failed" });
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
