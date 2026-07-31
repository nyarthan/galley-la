import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import {
  githubWebhookPayloadObjectKey,
  handleGitHubWebhook,
  type GitHubWebhookIngress,
} from "../src/github-webhook.ts";

const secret = "github-webhook-secret";
const deliveryId = "550e8400-e29b-41d4-a716-446655440000";

const sign = async (body: string): Promise<string> => {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return `sha256=${Buffer.from(signature).toString("hex")}`;
};

const send = (request: Request, ingress: GitHubWebhookIngress<never>) =>
  handleGitHubWebhook(HttpServerRequest.fromWeb(request), secret, ingress).pipe(
    Effect.map(HttpServerResponse.toWeb),
  );

const makeIngress = (operations: string[]): GitHubWebhookIngress<never> => ({
  enqueue: ({ deliveryId: id }) =>
    Effect.sync(() => {
      operations.push(`enqueue:${id}`);
    }),
  persistDelivery: (metadata) =>
    Effect.sync(() => {
      operations.push(
        `persist:${metadata.deliveryId}:${metadata.eventName}:${metadata.action}:${metadata.githubInstallationId}`,
      );
    }),
  putPayload: (key, body) =>
    Effect.sync(() => {
      operations.push(`put:${key}:${body.byteLength}`);
    }),
});

describe("GitHub webhook ingress", () => {
  it.effect("verifies, persists, and enqueues a delivery", () =>
    Effect.gen(function* () {
      const body = JSON.stringify({
        action: "created",
        installation: { id: 12345 },
      });
      const signature = yield* Effect.promise(() => sign(body));
      const operations: string[] = [];
      const response = yield* send(
        new Request("https://galley-la-hooks.morgenstern.space/github", {
          body,
          headers: {
            "content-type": "application/json",
            "x-github-delivery": deliveryId,
            "x-github-event": "installation",
            "x-hub-signature-256": signature,
          },
          method: "POST",
        }),
        makeIngress(operations),
      );
      const result = yield* Effect.promise(() => response.json());

      assert.strictEqual(response.status, 202);
      assert.deepStrictEqual(result, { deliveryId, status: "accepted" });
      assert.deepStrictEqual(operations, [
        `put:${githubWebhookPayloadObjectKey(deliveryId)}:${new TextEncoder().encode(body).byteLength}`,
        `persist:${deliveryId}:installation:created:12345`,
        `enqueue:${deliveryId}`,
      ]);
    }),
  );

  it.effect("rejects a bad signature before persistence", () =>
    Effect.gen(function* () {
      const operations: string[] = [];
      const response = yield* send(
        new Request("https://galley-la-hooks.morgenstern.space/github", {
          body: "{}",
          headers: {
            "x-github-delivery": deliveryId,
            "x-github-event": "ping",
            "x-hub-signature-256": `sha256=${"00".repeat(32)}`,
          },
          method: "POST",
        }),
        makeIngress(operations),
      );

      assert.strictEqual(response.status, 401);
      assert.deepStrictEqual(operations, []);
    }),
  );

  it.effect("does not expose another route on the public ingress", () =>
    Effect.gen(function* () {
      const response = yield* send(
        new Request("https://galley-la-hooks.morgenstern.space/health"),
        makeIngress([]),
      );

      assert.strictEqual(response.status, 404);
    }),
  );
});
