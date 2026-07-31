import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import { isTerminalProcess, makeSandboxApi, type SandboxFetch } from "../src/sandbox-api.ts";

const makeFetch =
  (respond: (request: Parameters<SandboxFetch>[0]) => unknown): SandboxFetch =>
  (request) =>
    Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(respond(request))));

const timestamp = "2026-07-31T00:00:00.000Z";

describe("Sandbox API", () => {
  it.effect("executes a foreground command", () =>
    Effect.gen(function* () {
      const api = makeSandboxApi(
        makeFetch(() => ({
          command: "renovate --version",
          duration: 10,
          exitCode: 0,
          stderr: "",
          stdout: "43.279.0",
          success: true,
          timestamp,
        })),
      );

      const result = yield* api.execute("renovate --version", 30_000);

      assert.strictEqual(result.success, true);
      assert.strictEqual(result.stdout, "43.279.0");
    }),
  );

  it.effect("manages a background process lifecycle", () =>
    Effect.gen(function* () {
      const api = makeSandboxApi(
        makeFetch((request) => {
          const path = new URL(request.url).pathname;

          if (path.endsWith("/logs")) {
            return {
              processId: "process-1",
              stderr: "",
              stdout: "complete",
              success: true,
              timestamp,
            };
          }
          if (request.method === "DELETE") {
            return {
              processId: "process-1",
              success: true,
              timestamp,
            };
          }
          if (path.endsWith("/start")) {
            return {
              command: "sleep 10",
              pid: 42,
              processId: "process-1",
              success: true,
              timestamp,
            };
          }

          return {
            process: {
              command: "sleep 10",
              id: "process-1",
              pid: 42,
              startTime: timestamp,
              status: "running",
            },
            success: true,
            timestamp,
          };
        }),
      );

      const started = yield* api.startProcess("sleep 10", {
        timeoutMs: 30_000,
      });
      const process = yield* api.getProcess(started.processId);
      const logs = yield* api.getProcessLogs(started.processId);
      yield* api.killProcess(started.processId);

      assert.strictEqual(started.processId, "process-1");
      assert.strictEqual(process.process.status, "running");
      assert.strictEqual(logs.stdout, "complete");
    }),
  );

  it("identifies terminal process states", () => {
    assert.strictEqual(isTerminalProcess("starting"), false);
    assert.strictEqual(isTerminalProcess("running"), false);
    assert.strictEqual(isTerminalProcess("completed"), true);
    assert.strictEqual(isTerminalProcess("failed"), true);
    assert.strictEqual(isTerminalProcess("killed"), true);
    assert.strictEqual(isTerminalProcess("error"), true);
  });
});
