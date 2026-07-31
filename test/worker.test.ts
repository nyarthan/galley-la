import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import {
  handleRequest,
  type CacheProbeWorkflowClient,
  type ProbeWorkflowClient,
  type RepositoryCatalog,
  type RunControl,
  type TimeoutProbeWorkflowClient,
} from "../src/worker";

const send = (
  path: string,
  init?: RequestInit,
  workflow?: ProbeWorkflowClient,
  cacheWorkflow?: CacheProbeWorkflowClient,
  timeoutWorkflow?: TimeoutProbeWorkflowClient,
  repositories?: RepositoryCatalog,
  runs?: RunControl,
) =>
  handleRequest(
    HttpServerRequest.fromWeb(new Request(`https://example.test${path}`, init)),
    workflow,
    cacheWorkflow,
    timeoutWorkflow,
    repositories,
    runs,
  ).pipe(Effect.map(HttpServerResponse.toWeb));

const cacheProbeWorkflow: CacheProbeWorkflowClient = {
  create: () =>
    Effect.succeed({
      id: "cache-probe-instance-1",
      status: () => Effect.succeed({ status: "queued" }),
    }),
  get: (instanceId) =>
    Effect.succeed({
      id: instanceId,
      status: () =>
        Effect.succeed({
          output: { outcome: "success" },
          status: "complete",
        }),
    }),
};

const timeoutProbeWorkflow: TimeoutProbeWorkflowClient = {
  create: () =>
    Effect.succeed({
      id: "timeout-probe-instance-1",
      status: () => Effect.succeed({ status: "queued" }),
    }),
  get: (instanceId) =>
    Effect.succeed({
      id: instanceId,
      status: () =>
        Effect.succeed({
          output: { outcome: "timeout" },
          status: "complete",
        }),
    }),
};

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

  it.effect("lists reconciled repositories", () =>
    Effect.gen(function* () {
      const response = yield* send("/repositories", undefined, undefined, undefined, undefined, {
        list: () =>
          Effect.succeed([
            {
              enabled: 1,
              fullName: "nyarthan/galley-la-testing",
              githubRepositoryId: 1,
            },
          ]),
      });
      const body = yield* Effect.promise(() => response.json());

      assert.strictEqual(response.status, 200);
      assert.deepStrictEqual(body, {
        repositories: [
          {
            enabled: 1,
            fullName: "nyarthan/galley-la-testing",
            githubRepositoryId: 1,
          },
        ],
      });
    }),
  );

  it.effect("starts a repository run", () =>
    Effect.gen(function* () {
      const response = yield* send(
        "/repositories/1318446157/runs",
        { method: "POST" },
        undefined,
        undefined,
        undefined,
        undefined,
        {
          cancel: () => Effect.void,
          get: () => Effect.succeed(undefined),
          list: () => Effect.succeed([]),
          logs: () => Effect.succeed(undefined),
          start: (repositoryId) =>
            Effect.succeed(
              repositoryId === 1318446157
                ? { runId: "run-1", workflowInstanceId: "workflow-1" }
                : undefined,
            ),
        },
      );
      const body = yield* Effect.promise(() => response.json());

      assert.strictEqual(response.status, 202);
      assert.deepStrictEqual(body, {
        runId: "run-1",
        workflowInstanceId: "workflow-1",
      });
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

  it.effect("starts and reports a cache probe", () =>
    Effect.gen(function* () {
      const started = yield* send(
        "/platform/cache-probes",
        {
          body: JSON.stringify({ repositoryId: "github-repository-123" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        },
        undefined,
        cacheProbeWorkflow,
      );
      const startBody = yield* Effect.promise(() => started.json());
      const status = yield* send(
        "/platform/cache-probes/cache-probe-instance-1",
        undefined,
        undefined,
        cacheProbeWorkflow,
      );
      const statusBody = yield* Effect.promise(() => status.json());

      assert.strictEqual(started.status, 202);
      assert.deepStrictEqual(startBody, {
        instanceId: "cache-probe-instance-1",
      });
      assert.strictEqual(status.status, 200);
      assert.deepStrictEqual(statusBody, {
        output: { outcome: "success" },
        status: "complete",
      });
    }),
  );

  it.effect("starts and reports a timeout probe", () =>
    Effect.gen(function* () {
      const started = yield* send(
        "/platform/timeout-probes",
        {
          body: JSON.stringify({ repositoryId: "github-repository-123" }),
          headers: { "content-type": "application/json" },
          method: "POST",
        },
        undefined,
        undefined,
        timeoutProbeWorkflow,
      );
      const startBody = yield* Effect.promise(() => started.json());
      const status = yield* send(
        "/platform/timeout-probes/timeout-probe-instance-1",
        undefined,
        undefined,
        undefined,
        timeoutProbeWorkflow,
      );
      const statusBody = yield* Effect.promise(() => status.json());

      assert.strictEqual(started.status, 202);
      assert.deepStrictEqual(startBody, {
        instanceId: "timeout-probe-instance-1",
      });
      assert.strictEqual(status.status, 200);
      assert.deepStrictEqual(statusBody, {
        output: { outcome: "timeout" },
        status: "complete",
      });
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
