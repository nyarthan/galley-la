import { assert, describe, it } from "@effect/vitest";
import { githubRunAcceleration } from "../src/github-run-events.ts";

const repository = { default_branch: "main", id: 123 };

describe("GitHub run acceleration events", () => {
  it("accepts pushes to the default branch only", () => {
    assert.deepStrictEqual(
      githubRunAcceleration("push", null, {
        ref: "refs/heads/main",
        repository,
      }),
      { mode: "cron", repositoryId: 123 },
    );
    assert.strictEqual(
      githubRunAcceleration("push", null, {
        ref: "refs/heads/renovate/example",
        repository,
      }),
      undefined,
    );
  });

  it("accepts merged pull requests into the default branch", () => {
    assert.deepStrictEqual(
      githubRunAcceleration("pull_request", "closed", {
        pull_request: { base: { ref: "main" }, merged: true },
        repository,
      }),
      { mode: "cron", repositoryId: 123 },
    );
    assert.strictEqual(
      githubRunAcceleration("pull_request", "closed", {
        pull_request: { base: { ref: "main" }, merged: false },
        repository,
      }),
      undefined,
    );
  });

  it("dispatches Dependency Dashboard edits separately", () => {
    assert.deepStrictEqual(
      githubRunAcceleration("issues", "edited", {
        issue: { title: "Dependency Dashboard" },
        repository,
      }),
      { mode: "dependency-dashboard", repositoryId: 123 },
    );
    assert.strictEqual(
      githubRunAcceleration("issues", "edited", {
        issue: { title: "Unrelated" },
        repository,
      }),
      undefined,
    );
  });
});
