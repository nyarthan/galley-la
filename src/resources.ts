import * as Cloudflare from "alchemy/Cloudflare";

export const ApiHostname = "galley-la.morgenstern.space";
export const GitHubWebhookHostname = "galley-la-hooks.morgenstern.space";
export const OperatorEmail = "jannis.n.morgenstern@gmail.com";

export const Database = Cloudflare.D1.Database("Database", {
  migrationsDir: "./migrations",
});

export const Storage = Cloudflare.R2.Bucket("Storage");

export const GitHubWebhookEvents = Cloudflare.Queues.Queue("GitHubWebhookEvents");
export const GitHubWebhookDeadLetters = Cloudflare.Queues.Queue("GitHubWebhookDeadLetters");
export const GitHubRunTriggers = Cloudflare.Queues.Queue("GitHubRunTriggers");
