import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import RepositorySandbox, { type CacheProbeSnapshot } from "./repository-sandbox.ts";
import { Storage } from "./resources.ts";

export const CacheProbeInput = Schema.Struct({
  repositoryId: Schema.String.check(Schema.isMinLength(1)),
});

export type CacheProbeInput = typeof CacheProbeInput.Type;

const StoredCacheProbeSnapshot = Schema.Struct({
  archiveBase64: Schema.String,
  marker: Schema.String,
  sizeBytes: Schema.Number,
});

type StoredCacheProbeSnapshot = typeof StoredCacheProbeSnapshot.Type;

export interface CacheProbeSandbox<R> {
  readonly createCacheProbeSnapshot: () => Effect.Effect<CacheProbeSnapshot, unknown, R>;
  readonly destroyRuntime: () => Effect.Effect<void, unknown, R>;
  readonly readCacheProbeMarker: () => Effect.Effect<string, unknown, R>;
  readonly restoreCacheProbeSnapshot: (
    snapshot: CacheProbeSnapshot,
  ) => Effect.Effect<void, unknown, R>;
  readonly writeCacheProbeMarker: (marker: string) => Effect.Effect<void, unknown, R>;
}

export interface CacheProbeStore<R> {
  readonly get: (key: string) => Effect.Effect<Option.Option<string>, unknown, R>;
  readonly put: (key: string, value: string) => Effect.Effect<unknown, unknown, R>;
}

export type OptionalCacheRestoreResult =
  | { readonly outcome: "cold" }
  | { readonly outcome: "restored" };

export interface CacheProbeResult {
  readonly destinationCleanup: "destroyed" | "failed";
  readonly destinationSandboxId: string;
  readonly marker: string;
  readonly outcome: "success";
  readonly restoredMarker: string;
  readonly sizeBytes: number;
  readonly snapshotObjectKey: string;
  readonly sourceCleanup: "destroyed" | "failed";
  readonly sourceSandboxId: string;
}

export const cacheProbeObjectKey = (instanceId: string): string =>
  `cache-probes/${instanceId}/snapshot.json`;

export const decodeStoredCacheProbeSnapshot = (
  value: Option.Option<string>,
): Option.Option<StoredCacheProbeSnapshot> =>
  Option.flatMap(value, (text) => {
    try {
      return Schema.decodeUnknownOption(StoredCacheProbeSnapshot)(JSON.parse(text));
    } catch {
      return Option.none();
    }
  });

export const restoreOptionalCacheSnapshot = <R>(
  snapshot: Option.Option<CacheProbeSnapshot>,
  sandbox: CacheProbeSandbox<R>,
): Effect.Effect<OptionalCacheRestoreResult, unknown, R> =>
  Option.match(snapshot, {
    onNone: () => Effect.succeed({ outcome: "cold" } as const),
    onSome: (value) =>
      sandbox.restoreCacheProbeSnapshot(value).pipe(Effect.as({ outcome: "restored" } as const)),
  });

const taskOptions = {
  retries: { delay: 0, limit: 0 },
  timeout: "30 seconds",
} as const;

const cleanupRuntime = <R>(name: string, sandbox: CacheProbeSandbox<R>) =>
  Cloudflare.Workflows.task(
    name,
    Effect.exit(sandbox.destroyRuntime()).pipe(
      Effect.map((exit) =>
        exit._tag === "Success" ? ("destroyed" as const) : ("failed" as const),
      ),
    ),
    taskOptions,
  );

export const runCacheProbe = <SandboxReq, StoreReq>(
  input: CacheProbeInput,
  instanceId: string,
  getSandbox: (sandboxId: string) => CacheProbeSandbox<SandboxReq>,
  store: CacheProbeStore<StoreReq>,
): Effect.Effect<
  CacheProbeResult,
  never,
  Cloudflare.Workflows.WorkflowStep | SandboxReq | StoreReq
> =>
  Effect.gen(function* () {
    const sourceSandboxId = `${input.repositoryId}:cache-source:${instanceId}`;
    const destinationSandboxId = `${input.repositoryId}:cache-restore:${instanceId}`;
    const marker = `cache-marker:${instanceId}`;
    const snapshotObjectKey = cacheProbeObjectKey(instanceId);
    const source = getSandbox(sourceSandboxId);
    const destination = getSandbox(destinationSandboxId);

    yield* Cloudflare.Workflows.task(
      "write-cache-marker",
      source.writeCacheProbeMarker(marker).pipe(Effect.orDie),
      {
        ...taskOptions,
        rollback: () => Effect.exit(source.destroyRuntime()).pipe(Effect.asVoid),
      },
    );
    const snapshot = yield* Cloudflare.Workflows.task(
      "create-cache-snapshot",
      source.createCacheProbeSnapshot().pipe(Effect.orDie),
      taskOptions,
    );
    yield* Cloudflare.Workflows.task(
      "persist-cache-snapshot",
      store
        .put(
          snapshotObjectKey,
          JSON.stringify({ ...snapshot, marker } satisfies StoredCacheProbeSnapshot),
        )
        .pipe(Effect.orDie),
      taskOptions,
    );
    const sourceCleanup = yield* cleanupRuntime("destroy-cache-source-runtime", source);

    // Cloudflare releases a Container Application slot asynchronously after
    // destroy() resolves. This bounded pause avoids immediately racing the
    // observed release lag during the one-instance platform spike.
    yield* Cloudflare.Workflows.sleep("wait-for-container-capacity-release", "20 seconds");

    const storedSnapshot = yield* Cloudflare.Workflows.task(
      "load-cache-snapshot",
      store.get(snapshotObjectKey).pipe(
        Effect.map(decodeStoredCacheProbeSnapshot),
        Effect.flatMap(
          Option.match({
            onNone: () => Effect.die("persisted cache probe snapshot is unavailable"),
            onSome: Effect.succeed,
          }),
        ),
        Effect.orDie,
      ),
      taskOptions,
    );
    yield* Cloudflare.Workflows.task(
      "restore-cache-snapshot",
      destination.restoreCacheProbeSnapshot(storedSnapshot).pipe(Effect.orDie),
      {
        ...taskOptions,
        rollback: () => Effect.exit(destination.destroyRuntime()).pipe(Effect.asVoid),
      },
    );
    const restoredMarker = yield* Cloudflare.Workflows.task(
      "verify-cache-marker",
      destination.readCacheProbeMarker().pipe(Effect.orDie),
      taskOptions,
    );
    const destinationCleanup = yield* cleanupRuntime(
      "destroy-cache-destination-runtime",
      destination,
    );

    if (restoredMarker !== marker) {
      return yield* Effect.die("restored cache marker did not match");
    }

    return {
      destinationCleanup,
      destinationSandboxId,
      marker,
      outcome: "success",
      restoredMarker,
      sizeBytes: snapshot.sizeBytes,
      snapshotObjectKey,
      sourceCleanup,
      sourceSandboxId,
    };
  });

export default class CacheProbeWorkflow extends Cloudflare.Workflow<CacheProbeWorkflow>()(
  "CacheProbeWorkflow",
  Effect.gen(function* () {
    const sandboxes = yield* RepositorySandbox;
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(Storage);
    const store = {
      get: (key: string) =>
        bucket
          .get(key)
          .pipe(
            Effect.flatMap((object) =>
              object === null
                ? Effect.succeed(Option.none())
                : object.text().pipe(Effect.map(Option.some)),
            ),
          ),
      put: (key: string, value: string) => bucket.put(key, value),
    };

    return Effect.fn(function* (unknownInput: CacheProbeInput) {
      const input = yield* Schema.decodeUnknownEffect(CacheProbeInput)(unknownInput).pipe(
        Effect.orDie,
      );
      const event = yield* Cloudflare.Workflows.WorkflowEvent;

      return yield* runCacheProbe(
        input,
        event.instanceId,
        (sandboxId) => sandboxes.getByName(sandboxId),
        store,
      );
    });
  }).pipe(Effect.provide(Cloudflare.R2.ReadWriteBucketBinding)),
) {}
