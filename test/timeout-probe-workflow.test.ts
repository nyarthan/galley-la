import * as Cloudflare from "alchemy/Cloudflare";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  runTimeoutProbe,
  TIMEOUT_PROBE_POLL_ATTEMPTS,
  timeoutProbeLogObjectKey,
  type TimeoutProbeSandbox,
} from "../src/timeout-probe-workflow.ts";

const makeWorkflowStep = (sleeps: string[]) => ({
  do: <T>(options: Cloudflare.Workflows.WorkflowTaskOptions<T>) => options.effect,
  sleep: (name: string) =>
    Effect.sync(() => {
      sleeps.push(name);
    }),
  sleepUntil: () => Effect.void,
  waitForEvent: () => Effect.die("not implemented in this test"),
});

describe("Timeout probe Workflow", () => {
  it.effect("terminates the fixed process and persists post-kill evidence", () =>
    Effect.gen(function* () {
      const sleeps: string[] = [];
      const terminated: string[] = [];
      const writes: Array<{ key: string; value: string }> = [];
      let statusCalls = 0;
      const sandbox: TimeoutProbeSandbox<never> = {
        destroyRuntime: () => Effect.void,
        startTimeoutProbe: () => Effect.succeed("process-1"),
        terminateTimeoutProbe: (processId) =>
          Effect.sync(() => {
            terminated.push(processId);
          }),
        timeoutProbeLogs: (processId) =>
          Effect.succeed({ processId, stderr: "", stdout: "partial" }),
        timeoutProbeStatus: (processId) =>
          Effect.sync(() => {
            statusCalls += 1;
            return {
              exitCode: statusCalls > TIMEOUT_PROBE_POLL_ATTEMPTS ? 143 : undefined,
              processId,
              status:
                statusCalls > TIMEOUT_PROBE_POLL_ATTEMPTS
                  ? ("killed" as const)
                  : ("running" as const),
            };
          }),
      };

      const result = yield* runTimeoutProbe(
        { repositoryId: "github-repository-123" },
        "workflow-instance-1",
        () => sandbox,
        {
          put: (key, value) =>
            Effect.sync(() => {
              writes.push({ key, value });
            }),
        },
      ).pipe(Effect.provideService(Cloudflare.Workflows.WorkflowStep, makeWorkflowStep(sleeps)));

      assert.strictEqual(statusCalls, TIMEOUT_PROBE_POLL_ATTEMPTS + 1);
      assert.strictEqual(sleeps.length, TIMEOUT_PROBE_POLL_ATTEMPTS - 1);
      assert.deepStrictEqual(terminated, ["process-1"]);
      assert.strictEqual(writes[0]?.key, timeoutProbeLogObjectKey("workflow-instance-1"));
      assert.strictEqual(JSON.parse(writes[0]?.value ?? "").status, "killed");
      assert.deepStrictEqual(result, {
        cleanup: "destroyed",
        exitCode: 143,
        logs: {
          objectKey: "timeout-probes/workflow-instance-1/process.json",
          outcome: "stored",
        },
        outcome: "timeout",
        processId: "process-1",
        repositoryId: "github-repository-123",
        status: "killed",
      });
    }),
  );

  it.effect("distinguishes an ordinary early process exit", () =>
    Effect.gen(function* () {
      const result = yield* runTimeoutProbe(
        { repositoryId: "github-repository-123" },
        "workflow-instance-2",
        () => ({
          destroyRuntime: () => Effect.void,
          startTimeoutProbe: () => Effect.succeed("process-2"),
          terminateTimeoutProbe: () => Effect.die("a completed process must not be killed"),
          timeoutProbeLogs: (processId) =>
            Effect.succeed({ processId, stderr: "failed", stdout: "" }),
          timeoutProbeStatus: (processId) =>
            Effect.succeed({
              exitCode: 1,
              processId,
              status: "failed",
            }),
        }),
        { put: () => Effect.succeed(undefined) },
      ).pipe(Effect.provideService(Cloudflare.Workflows.WorkflowStep, makeWorkflowStep([])));

      assert.strictEqual(result.outcome, "unexpected_exit");
      assert.strictEqual(result.status, "failed");
      assert.strictEqual(result.exitCode, 1);
    }),
  );
});
