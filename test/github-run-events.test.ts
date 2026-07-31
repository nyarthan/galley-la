import { assert, describe, it } from "@effect/vitest";
import { acceleratedRepositoryId } from "../src/github-run-events.ts";

const repository = {
  default_branch: "main",
  id: 123,
};

describe("GitHub run acceleration events", () => {
  it("accepts pushes to the default branch only", () => {
    assert.strictEqual(
      acceleratedRepositoryId("push", null, {
        ref: "refs/heads/main",
        repository,
      }),
      123,
    );
    assert.strictEqual(
      acceleratedRepositoryId("push", null, {
        ref: "refs/heads/renovate/example",
        repository,
      }),
      undefined,
    );
  });

  it("accepts merged pull requests into the default branch", () => {
    assert.strictEqual(
      acceleratedRepositoryId("pull_request", "closed", {
        pull_request: { base: { ref: "main" }, merged: true },
        repository,
      }),
      123,
    );
    assert.strictEqual(
      acceleratedRepositoryId("pull_request", "closed", {
        pull_request: { base: { ref: "main" }, merged: false },
        repository,
      }),
      undefined,
    );
  });

  it("accepts Dependency Dashboard edits without reacting to arbitrary issues", () => {
    assert.strictEqual(
      acceleratedRepositoryId("issues", "edited", {
        issue: { title: "Dependency Dashboard" },
        repository,
      }),
      123,
    );
    assert.strictEqual(
      acceleratedRepositoryId("issues", "edited", {
        issue: { title: "Unrelated" },
        repository,
      }),
      undefined,
    );
  });
});
