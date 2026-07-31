import * as Cloudflare from "alchemy/Cloudflare";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  cacheProbeObjectKey,
  decodeStoredCacheProbeSnapshot,
  restoreOptionalCacheSnapshot,
  runCacheProbe,
  type CacheProbeSandbox,
  type CacheProbeStore,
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
      const objects = new Map<string, string>();
      const destroyed: string[] = [];
      let marker = "";
      let restored = false;
      const source: CacheProbeSandbox<never> = {
        createCacheProbeSnapshot: () =>
          Effect.succeed({
            archiveBase64: "c3F1YXNoZnM=",
            sizeBytes: 4096,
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
        restoreCacheProbeSnapshot: (snapshot) =>
          Effect.sync(() => {
            assert.strictEqual(snapshot.archiveBase64, "c3F1YXNoZnM=");
            restored = true;
          }),
        writeCacheProbeMarker: () => Effect.die("the destination marker comes from the snapshot"),
      };
      const selectedSandboxIds: string[] = [];
      const store: CacheProbeStore<never> = {
        get: (key) => Effect.succeed(Option.fromUndefinedOr(objects.get(key))),
        put: (key, value) =>
          Effect.sync(() => {
            objects.set(key, value);
          }),
      };

      const result = yield* runCacheProbe(
        { repositoryId: "github-repository-123" },
        "workflow-instance-1",
        (sandboxId) => {
          selectedSandboxIds.push(sandboxId);
          return sandboxId.includes(":cache-source:") ? source : destination;
        },
        store,
      ).pipe(Effect.provideService(Cloudflare.Workflows.WorkflowStep, runTasksImmediately));

      assert.deepStrictEqual(selectedSandboxIds, [
        "github-repository-123:cache-source:workflow-instance-1",
        "github-repository-123:cache-restore:workflow-instance-1",
      ]);
      assert.deepStrictEqual(destroyed, ["source", "destination"]);
      assert.strictEqual(result.outcome, "success");
      assert.strictEqual(result.marker, result.restoredMarker);
      assert.strictEqual(result.snapshotObjectKey, cacheProbeObjectKey("workflow-instance-1"));
      assert.strictEqual(result.sourceCleanup, "destroyed");
      assert.strictEqual(result.destinationCleanup, "destroyed");
    }),
  );

  it("treats missing and corrupt snapshots as absent", () => {
    assert.strictEqual(Option.isNone(decodeStoredCacheProbeSnapshot(Option.none())), true);
    assert.strictEqual(
      Option.isNone(decodeStoredCacheProbeSnapshot(Option.some("not valid json"))),
      true,
    );
    assert.strictEqual(
      Option.isNone(
        decodeStoredCacheProbeSnapshot(Option.some(JSON.stringify({ archiveBase64: 42 }))),
      ),
      true,
    );
  });

  it.effect("continues cold when no valid snapshot exists", () =>
    Effect.gen(function* () {
      let restored = false;
      const result = yield* restoreOptionalCacheSnapshot(Option.none(), {
        createCacheProbeSnapshot: () => Effect.die("not used"),
        destroyRuntime: () => Effect.die("not used"),
        readCacheProbeMarker: () => Effect.die("not used"),
        restoreCacheProbeSnapshot: () =>
          Effect.sync(() => {
            restored = true;
          }),
        writeCacheProbeMarker: () => Effect.die("not used"),
      });

      assert.deepStrictEqual(result, { outcome: "cold" });
      assert.strictEqual(restored, false);
    }),
  );
});
