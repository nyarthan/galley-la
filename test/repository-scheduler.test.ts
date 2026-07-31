import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  dispatchScheduledRepositoryRuns,
  REPOSITORY_DISPATCH_LIMIT,
} from "../src/repository-scheduler.ts";

describe("Repository scheduler", () => {
  it.effect("dispatches claimed runs and terminally records start failures", () =>
    Effect.gen(function* () {
      const failed: string[] = [];
      const started: string[] = [];
      const scheduledTime = Date.parse("2026-07-31T12:00:00.000Z");

      yield* dispatchScheduledRepositoryRuns(
        scheduledTime,
        {
          claimDue: (_time, limit) => {
            assert.strictEqual(limit, REPOSITORY_DISPATCH_LIMIT);
            return Effect.succeed([
              { githubRepositoryId: 1, runId: "run-1" },
              { githubRepositoryId: 2, runId: "run-2" },
            ]);
          },
          failDispatch: (runId, finishedAt) =>
            Effect.sync(() => {
              assert.strictEqual(finishedAt, "2026-07-31T12:00:00.000Z");
              failed.push(runId);
            }),
        },
        {
          start: (runId) =>
            Effect.sync(() => {
              started.push(runId);
              if (runId === "run-2") throw new Error("start failed");
            }),
        },
      );

      assert.deepStrictEqual(started, ["run-1", "run-2"]);
      assert.deepStrictEqual(failed, ["run-2"]);
    }),
  );
});
