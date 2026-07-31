import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import { handleRequest } from "../src/worker";

const send = (path: string, init?: RequestInit) =>
  handleRequest(HttpServerRequest.fromWeb(new Request(`https://example.test${path}`, init))).pipe(
    Effect.map(HttpServerResponse.toWeb),
  );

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

  it.effect("does not expose unknown routes", () =>
    Effect.gen(function* () {
      const response = yield* send("/unknown");
      const body = yield* Effect.promise(() => response.json());

      assert.strictEqual(response.status, 404);
      assert.deepStrictEqual(body, { error: "not_found" });
    }),
  );
});
