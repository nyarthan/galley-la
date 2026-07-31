import * as Cloudflare from "alchemy/Cloudflare";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import { handleGitHubWebhook, type GitHubWebhookMetadata } from "./github-webhook.ts";
import { Database, GitHubWebhookEvents, GitHubWebhookHostname, Storage } from "./resources.ts";

export default class GitHubWebhookIngress extends Cloudflare.Worker<GitHubWebhookIngress>()(
  "GitHubWebhookIngress",
  {
    domain: GitHubWebhookHostname,
    env: {
      GITHUB_WEBHOOK_SECRET: Config.redacted("GITHUB_WEBHOOK_SECRET"),
    },
    main: import.meta.url,
    subdomain: { enabled: false, previewsEnabled: false },
    url: false,
  },
  Effect.gen(function* () {
    const environment = yield* Cloudflare.Workers.WorkerEnvironment;
    const database = yield* Cloudflare.D1.QueryDatabase(Database);
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(Storage);
    const queue = yield* Cloudflare.Queues.WriteQueue(GitHubWebhookEvents);

    const persistDelivery = (metadata: GitHubWebhookMetadata) =>
      database
        .prepare(
          `INSERT INTO github_webhook_deliveries
            (delivery_id, event_name, action, github_installation_id,
             payload_object_key, status)
           VALUES (?, ?, ?, ?, ?, 'queued')
           ON CONFLICT (delivery_id) DO NOTHING`,
        )
        .bind(
          metadata.deliveryId,
          metadata.eventName,
          metadata.action ?? null,
          metadata.githubInstallationId ?? null,
          metadata.payloadObjectKey,
        )
        .run();

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const configuredSecret = environment["GITHUB_WEBHOOK_SECRET"];
        const webhookSecret = Redacted.isRedacted(configuredSecret)
          ? String(Redacted.value(configuredSecret))
          : String(configuredSecret);
        return yield* handleGitHubWebhook(request, webhookSecret, {
          enqueue: (message) => queue.send(message),
          persistDelivery,
          putPayload: (objectKey, body) => bucket.put(objectKey, body),
        });
      }),
    };
  }).pipe(
    Effect.provide([
      Cloudflare.D1.QueryDatabaseBinding,
      Cloudflare.Queues.WriteQueueBinding,
      Cloudflare.R2.ReadWriteBucketBinding,
    ]),
  ),
) {}
