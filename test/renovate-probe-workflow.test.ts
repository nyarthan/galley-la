import * as Cloudflare from "alchemy/Cloudflare";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { RenovateProbeInput, runRenovateProbe } from "../src/renovate-probe-workflow.ts";

const runTasksImmediately = {
  do: <T>(options: Cloudflare.Workflows.WorkflowTaskOptions<T>) => options.effect,
  sleep: () => Effect.void,
  sleepUntil: () => Effect.void,
  waitForEvent: () => Effect.die("not implemented in this test"),
};

describe("Renovate probe Workflow", () => {
  it.effect("runs Renovate in the repository-scoped sandbox", () =>
    Effect.gen(function* () {
      let selectedRepositoryId: string | undefined;

      const result = yield* runRenovateProbe(
        { repositoryId: "github-repository-123" },
        (repositoryId) => {
          selectedRepositoryId = repositoryId;
          return {
            renovateVersion: () => Effect.succeed("43.279.0"),
          };
        },
      ).pipe(Effect.provideService(Cloudflare.Workflows.WorkflowStep, runTasksImmediately));

      assert.strictEqual(selectedRepositoryId, "github-repository-123");
      assert.deepStrictEqual(result, {
        renovateVersion: "43.279.0",
        repositoryId: "github-repository-123",
      });
    }),
  );

  it.effect("rejects an empty repository identity", () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(
        Schema.decodeUnknownEffect(RenovateProbeInput)({ repositoryId: "" }),
      );

      assert.strictEqual(result._tag, "Failure");
    }),
  );
});
