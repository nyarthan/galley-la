import { generateKeyPairSync } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { makeGitHubApi, type GitHubApiRequest } from "../src/github-api.ts";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ format: "pem", type: "pkcs1" })
  .toString();

describe("GitHub API", () => {
  it.effect("mints a token restricted to one repository", () =>
    Effect.gen(function* () {
      const requests: GitHubApiRequest[] = [];
      const github = makeGitHubApi(
        (request) =>
          Effect.sync(() => {
            requests.push(request);
            return {
              body: {
                expires_at: "2026-07-31T17:00:00Z",
                token: "repository-token",
              },
              status: 201,
            };
          }),
        privateKey,
      );

      const result = yield* github.repositoryToken(150338782, 1318446157);

      assert.strictEqual(Redacted.value(result.token), "repository-token");
      assert.strictEqual(result.expiresAt, "2026-07-31T17:00:00Z");
      assert.deepStrictEqual(requests[0]?.body, {
        repository_ids: [1318446157],
      });
      assert.strictEqual(requests[0]?.path, "/app/installations/150338782/access_tokens");
      assert.match(requests[0]?.authorization ?? "", /^Bearer [^.]+\.[^.]+\.[^.]+$/u);
    }),
  );
});
