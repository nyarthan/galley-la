import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  reconcileGitHubInstallation,
  shouldReconcileGitHubEvent,
} from "../src/github-reconciliation.ts";

const installation = {
  accountId: 10,
  accountLogin: "example",
  accountType: "Organization" as const,
  createdAt: "2026-07-31T00:00:00Z",
  events: ["installation", "installation_repositories"],
  id: 20,
  permissions: { contents: "write" },
  repositorySelection: "selected" as const,
  suspendedAt: null,
};

const repository = {
  archived: false,
  defaultBranch: "main",
  fullName: "example/repository",
  id: 30,
  name: "repository",
  owner: "example",
  private: true,
};

describe("GitHub installation reconciliation", () => {
  it.effect("replaces installation state from the authoritative API snapshot", () =>
    Effect.gen(function* () {
      const calls: string[] = [];

      yield* reconcileGitHubInstallation(
        20,
        {
          installation: (id) =>
            Effect.sync(() => {
              calls.push(`installation:${id}`);
              return installation;
            }),
          repositories: (id) =>
            Effect.sync(() => {
              calls.push(`repositories:${id}`);
              return [repository];
            }),
        },
        {
          deactivateInstallation: () => Effect.die("not used"),
          replaceInstallation: (actualInstallation, repositories, now) =>
            Effect.sync(() => {
              assert.deepStrictEqual(actualInstallation, installation);
              assert.deepStrictEqual(repositories, [repository]);
              assert.strictEqual(now, "2026-07-31T01:00:00Z");
              calls.push("replace");
            }),
        },
        "2026-07-31T01:00:00Z",
      );

      assert.deepStrictEqual(calls, ["installation:20", "repositories:20", "replace"]);
    }),
  );

  it("selects only repository-lifecycle events", () => {
    assert.isTrue(shouldReconcileGitHubEvent("installation"));
    assert.isTrue(shouldReconcileGitHubEvent("installation_repositories"));
    assert.isTrue(shouldReconcileGitHubEvent("installation_target"));
    assert.isTrue(shouldReconcileGitHubEvent("repository"));
    assert.isFalse(shouldReconcileGitHubEvent("ping"));
    assert.isFalse(shouldReconcileGitHubEvent("pull_request"));
  });
});
