import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import { handleRequest, type ProbeWorkflowClient } from "../src/worker";

const send = (path: string, init?: RequestInit, workflow?: ProbeWorkflowClient) =>
  handleRequest(
    HttpServerRequest.fromWeb(new Request(`https://example.test${path}`, init)),
    workflow,
  ).pipe(Effect.map(HttpServerResponse.toWeb));

const probeWorkflow: ProbeWorkflowClient = {
  create: () =>
    Effect.succeed({
      id: "probe-instance-1",
      status: () => Effect.succeed({ status: "queued" }),
    }),
  get: (instanceId) =>
    Effect.succeed({
      id: instanceId,
      status: () =>
        Effect.succeed({
          output: {
            cleanup: { outcome: "destroyed" },
            logs: {
              objectKey: "probes/probe-instance-1/renovate-version.json",
              outcome: "stored",
            },
            outcome: "success",
            processId: "process-1",
            renovateVersion: "43.279.0",
            repositoryId: "github-repository-123",
          },
          status: "complete",
        }),
    }),
};

describe("API Worker", () => {
  it.effect("reports liveness", () =>
    Effect.gen(function* () {
      const response = yield* send("/health");
      const body = yield* Effect.promise(() => response.json());

      assert.strictEqual(response.status, 200);
      assert.strictEqual(response.headers.get("content-type"), "application/json");
      assert.deepStrictEqual(body, {
        service: "galley-la",
        status: "ok",
      });
    }),
  );

  it.effect("rejects unsupported health methods", () =>
    Effect.gen(function* () {
      const response = yield* send("/health", { method: "POST" });

      assert.strictEqual(response.status, 405);
      assert.strictEqual(response.headers.get("allow"), "GET");
    }),
  );

  it.effect("starts a repository-scoped probe", () =>
    Effect.gen(function* () {
      const response = yield* send(
        "/platform/probes",
        {
          body: JSON.stringify({ repositoryId: "github-repository-123" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        },
        probeWorkflow,
      );
      const body = yield* Effect.promise(() => response.json());

      assert.strictEqual(response.status, 202);
      assert.deepStrictEqual(body, { instanceId: "probe-instance-1" });
    }),
  );

  it.effect("rejects an invalid probe request", () =>
    Effect.gen(function* () {
      const response = yield* send(
        "/platform/probes",
        {
          body: JSON.stringify({ repositoryId: "" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        },
        probeWorkflow,
      );

      assert.strictEqual(response.status, 400);
    }),
  );

  it.effect("reports probe status", () =>
    Effect.gen(function* () {
      const response = yield* send("/platform/probes/probe-instance-1", undefined, probeWorkflow);
      const body = yield* Effect.promise(() => response.json());

      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(body, {
        output: {
          cleanup: { outcome: "destroyed" },
          logs: {
            objectKey: "probes/probe-instance-1/renovate-version.json",
            outcome: "stored",
          },
          outcome: "success",
          processId: "process-1",
          renovateVersion: "43.279.0",
          repositoryId: "github-repository-123",
        },
        status: "complete",
      });
    }),
  );

  it.effect("does not expose unknown routes", () =>
    Effect.gen(function* () {
      const response = yield* send("/unknown");
      const body = yield* Effect.promise(() => response.json());

      assert.strictEqual(response.status, 404);
      assert.deepStrictEqual(body, { error: "not_found" });
    }),
  );
});
