import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/unstable/http/FetchHttpClient";
import * as HttpClient from "effect/unstable/http/HttpClient";
import { makeGitHubApi } from "./github-api.ts";
import { makeGitHubApiTransport } from "./github-http.ts";

export default class GitHubTokenBroker extends Cloudflare.DurableObject<GitHubTokenBroker>()(
  "GitHubTokenBroker",
  Effect.gen(function* () {
    const environment = yield* Cloudflare.Workers.WorkerEnvironment;
    const http = yield* HttpClient.HttpClient;
    const configuredPrivateKey = environment["GITHUB_APP_PRIVATE_KEY"];
    const privateKey = Redacted.isRedacted(configuredPrivateKey)
      ? String(Redacted.value(configuredPrivateKey))
      : String(configuredPrivateKey);
    const github = makeGitHubApi(makeGitHubApiTransport(http), privateKey);

    return Effect.succeed({
      repositoryToken: (installationId: number, repositoryId: number) =>
        github.repositoryToken(installationId, repositoryId).pipe(
          Effect.map(({ expiresAt, token }) => ({
            expiresAt,
            token: Redacted.value(token),
          })),
        ),
    });
  }).pipe(Effect.provide(FetchHttpClient.layer)),
) {}
