import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import GitHubWebhookIngress from "./src/github-webhook-worker.ts";
import {
  ApiHostname,
  Database,
  GitHubRunTriggers,
  GitHubWebhookDeadLetters,
  GitHubWebhookEvents,
  OperatorEmail,
  Storage,
} from "./src/resources.ts";
import Api from "./src/worker.ts";

export default Alchemy.Stack(
  "GalleyLa",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const database = yield* Database;
    const storage = yield* Storage;
    const githubRunTriggers = yield* GitHubRunTriggers;
    const webhookDeadLetters = yield* GitHubWebhookDeadLetters;
    const webhookEvents = yield* GitHubWebhookEvents;
    const operatorPolicy = yield* Cloudflare.Access.Policy("OperatorPolicy", {
      decision: "allow",
      include: [{ email: { email: OperatorEmail } }],
      name: "Galley LA operator",
    });
    const accessApplication = yield* Cloudflare.Access.Application("AccessApplication", {
      domain: ApiHostname,
      name: "Galley LA",
      policies: [operatorPolicy.policyId],
      sessionDuration: "24h",
      type: "self_hosted",
    });
    const api = yield* Api;
    const webhookIngress = yield* GitHubWebhookIngress;

    return {
      accessApplicationId: accessApplication.applicationId,
      apiUrl: api.url,
      databaseName: database.databaseName,
      githubRunTriggerQueueName: githubRunTriggers.queueName,
      storageBucketName: storage.bucketName,
      webhookDeadLetterQueueName: webhookDeadLetters.queueName,
      webhookIngressUrl: webhookIngress.url,
      webhookQueueName: webhookEvents.queueName,
    };
  }),
);
