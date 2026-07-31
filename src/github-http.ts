import * as Effect from "effect/Effect";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import { GitHubApiError, type GitHubApiTransport } from "./github-api.ts";

export const makeGitHubApiTransport = (
  client: HttpClient.HttpClient,
): GitHubApiTransport<GitHubApiError, never> => {
  const execute = Effect.fn(function* (input) {
    let request = HttpClientRequest.make(input.method)(`https://api.github.com${input.path}`).pipe(
      HttpClientRequest.setHeaders({
        accept: "application/vnd.github+json",
        authorization: input.authorization,
        "user-agent": "galley-la-shipwright",
        "x-github-api-version": "2022-11-28",
      }),
    );
    if (input.body !== undefined) {
      request = HttpClientRequest.bodyJsonUnsafe(request, input.body);
    }
    const response = yield* client.execute(request);
    const body = yield* response.json;
    return { body, status: response.status };
  });

  return (input) =>
    execute(input).pipe(
      Effect.mapError(
        () =>
          new GitHubApiError({
            message: "GitHub API transport failed",
            status: undefined,
          }),
      ),
    );
};
