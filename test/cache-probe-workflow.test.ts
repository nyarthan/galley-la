import * as Cloudflare from "alchemy/Cloudflare";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  cacheProbeObjectKey,
  runCacheProbe,
  type CacheProbeSandbox,
} from "../src/cache-probe-workflow.ts";

const runTasksImmediately = {
  do: <T>(options: Cloudflare.Workflows.WorkflowTaskOptions<T>) => options.effect,
  sleep: () => Effect.void,
  sleepUntil: () => Effect.void,
  waitForEvent: () => Effect.die("not implemented in this test"),
};

describe("Cache probe Workflow", () => {
  it.effect("restores an R2 snapshot into a fresh sandbox", () =>
    Effect.gen(function* () {
      const destroyed: string[] = [];
      let marker = "";
      let snapshotObjectKey = "";
      let restored = false;
      const source: CacheProbeSandbox<never> = {
        createCacheProbeSnapshot: (objectKey) =>
          Effect.sync(() => {
            snapshotObjectKey = objectKey;
            return {
              createdAt: 1_000,
              expiresAt: 2_000,
              outcome: "success" as const,
              sizeBytes: 4096,
            };
          }),
        destroyRuntime: () =>
          Effect.sync(() => {
            destroyed.push("source");
          }),
        readCacheProbeMarker: () =>
          Effect.die("the source marker is not read after snapshot creation"),
        restoreCacheProbeSnapshot: () => Effect.die("the source sandbox is not a restore target"),
        writeCacheProbeMarker: (value) =>
          Effect.sync(() => {
            marker = value;
          }),
      };
      const destination: CacheProbeSandbox<never> = {
        createCacheProbeSnapshot: () => Effect.die("the destination does not create a snapshot"),
        destroyRuntime: () =>
          Effect.sync(() => {
            destroyed.push("destination");
          }),
        readCacheProbeMarker: () =>
          Effect.sync(() => {
            assert.strictEqual(restored, true);
            return marker;
          }),
        restoreCacheProbeSnapshot: (objectKey) =>
          Effect.sync(() => {
            assert.strictEqual(objectKey, snapshotObjectKey);
            restored = true;
            return { outcome: "restored" as const };
          }),
        writeCacheProbeMarker: () => Effect.die("the destination marker comes from the snapshot"),
      };
      const selectedSandboxIds: string[] = [];

      const result = yield* runCacheProbe(
        { repositoryId: "github-repository-123" },
        "workflow-instance-1",
        (sandboxId) => {
          selectedSandboxIds.push(sandboxId);
          return sandboxId.includes(":cache-source:") ? source : destination;
        },
      ).pipe(Effect.provideService(Cloudflare.Workflows.WorkflowStep, runTasksImmediately));

      assert.deepStrictEqual(selectedSandboxIds, [
        "github-repository-123:cache-source:workflow-instance-1",
        "github-repository-123:cache-restore:workflow-instance-1",
      ]);
      assert.deepStrictEqual(destroyed, ["source", "destination"]);
      assert.strictEqual(result.outcome, "success");
      assert.strictEqual(result.createdAt, 1_000);
      assert.strictEqual(result.expiresAt, 2_000);
      assert.strictEqual(result.marker, result.restoredMarker);
      assert.strictEqual(result.snapshotObjectKey, cacheProbeObjectKey("workflow-instance-1"));
      assert.strictEqual(result.sourceCleanup, "destroyed");
      assert.strictEqual(result.destinationCleanup, "destroyed");
    }),
  );
});
