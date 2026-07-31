import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import { verifyGitHubWebhookSignature } from "./github-crypto.ts";

export const GITHUB_WEBHOOK_PATH = "/github";
export const GITHUB_WEBHOOK_MAX_BODY_BYTES = 25 * 1024 * 1024;

export interface GitHubWebhookQueueMessage {
  readonly deliveryId: string;
}

export interface GitHubWebhookMetadata {
  readonly action: string | undefined;
  readonly deliveryId: string;
  readonly eventName: string;
  readonly githubInstallationId: number | undefined;
  readonly payloadObjectKey: string;
}

export interface GitHubWebhookIngress<R> {
  readonly enqueue: (message: GitHubWebhookQueueMessage) => Effect.Effect<void, unknown, R>;
  readonly persistDelivery: (metadata: GitHubWebhookMetadata) => Effect.Effect<unknown, unknown, R>;
  readonly putPayload: (objectKey: string, body: Uint8Array) => Effect.Effect<unknown, unknown, R>;
}

const validDeliveryId = (value: string): boolean => /^[0-9a-f-]{1,64}$/iu.test(value);
const validEventName = (value: string): boolean => /^[a-z][a-z0-9_]{0,63}$/u.test(value);

export const githubWebhookPayloadObjectKey = (deliveryId: string): string =>
  `github-webhooks/${deliveryId}/payload.json`;

const badRequest = (error: string) => HttpServerResponse.json({ error }, { status: 400 });

export const handleGitHubWebhook = <R>(
  request: HttpServerRequest.HttpServerRequest,
  webhookSecret: string,
  ingress: GitHubWebhookIngress<R>,
) =>
  Effect.gen(function* () {
    const url = new URL(request.url, "https://galley-la-hooks.internal");
    if (url.pathname !== GITHUB_WEBHOOK_PATH) {
      return yield* HttpServerResponse.json({ error: "not_found" }, { status: 404 });
    }
    if (request.method !== "POST") {
      return HttpServerResponse.empty({
        headers: { allow: "POST" },
        status: 405,
      });
    }

    const deliveryId = request.headers["x-github-delivery"];
    const eventName = request.headers["x-github-event"];
    if (
      typeof deliveryId !== "string" ||
      !validDeliveryId(deliveryId) ||
      typeof eventName !== "string" ||
      !validEventName(eventName)
    ) {
      return yield* badRequest("invalid_github_headers");
    }

    const bodyBuffer = yield* request.arrayBuffer.pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (bodyBuffer === undefined) {
      return yield* badRequest("invalid_body");
    }
    if (bodyBuffer.byteLength > GITHUB_WEBHOOK_MAX_BODY_BYTES) {
      return yield* HttpServerResponse.json({ error: "payload_too_large" }, { status: 413 });
    }
    const body = new Uint8Array(bodyBuffer);
    const verification = yield* Effect.exit(
      verifyGitHubWebhookSignature(
        webhookSecret,
        body,
        request.headers["x-hub-signature-256"] ?? null,
      ),
    );
    if (verification._tag === "Failure") {
      return yield* HttpServerResponse.json({ error: "invalid_signature" }, { status: 401 });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return yield* badRequest("invalid_json");
    }
    if (typeof payload !== "object" || payload === null) {
      return yield* badRequest("invalid_json");
    }
    const record = payload as Record<string, unknown>;
    const installation = record["installation"];
    const installationId =
      typeof installation === "object" &&
      installation !== null &&
      typeof (installation as Record<string, unknown>)["id"] === "number"
        ? ((installation as Record<string, unknown>)["id"] as number)
        : undefined;
    const action = typeof record["action"] === "string" ? record["action"] : undefined;
    const payloadObjectKey = githubWebhookPayloadObjectKey(deliveryId);

    yield* ingress.putPayload(payloadObjectKey, body).pipe(Effect.orDie);
    yield* ingress
      .persistDelivery({
        action,
        deliveryId,
        eventName,
        githubInstallationId: installationId,
        payloadObjectKey,
      })
      .pipe(Effect.orDie);
    // Enqueue on every accepted delivery, including a GitHub retry. The
    // consumer owns idempotency and can recover a row left queued by a prior
    // producer failure.
    yield* ingress.enqueue({ deliveryId }).pipe(Effect.orDie);

    return yield* HttpServerResponse.json({ deliveryId, status: "accepted" }, { status: 202 });
  });
