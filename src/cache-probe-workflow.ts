import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import RepositorySandbox from "./repository-sandbox.ts";

export const CacheProbeInput = Schema.Struct({
  repositoryId: Schema.String.check(Schema.isMinLength(1)),
});

export type CacheProbeInput = typeof CacheProbeInput.Type;

export interface CacheProbeSandbox<R> {
  readonly createCacheProbeSnapshot: (objectKey: string) => Effect.Effect<
    | {
        readonly createdAt: number;
        readonly expiresAt: number;
        readonly outcome: "success";
        readonly sizeBytes: number;
      }
    | { readonly message: string; readonly outcome: "failure" },
    unknown,
    R
  >;
  readonly destroyRuntime: () => Effect.Effect<void, unknown, R>;
  readonly readCacheProbeMarker: () => Effect.Effect<string, unknown, R>;
  readonly restoreCacheProbeSnapshot: (
    objectKey: string,
  ) => Effect.Effect<
    | { readonly outcome: "cold" | "restored" }
    | { readonly message: string; readonly outcome: "failure" },
    unknown,
    R
  >;
  readonly writeCacheProbeMarker: (marker: string) => Effect.Effect<void, unknown, R>;
}

export interface CacheProbeResult {
  readonly createdAt: number;
  readonly destinationCleanup: "destroyed" | "failed";
  readonly destinationSandboxId: string;
  readonly expiresAt: number;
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

export const runCacheProbe = <R>(
  input: CacheProbeInput,
  instanceId: string,
  getSandbox: (sandboxId: string) => CacheProbeSandbox<R>,
): Effect.Effect<CacheProbeResult, never, Cloudflare.Workflows.WorkflowStep | R> =>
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
    const snapshotCreation = yield* Cloudflare.Workflows.task(
      "create-and-persist-cache-snapshot",
      source.createCacheProbeSnapshot(snapshotObjectKey).pipe(Effect.orDie),
      taskOptions,
    );
    if (snapshotCreation.outcome === "failure") {
      yield* Effect.logError("Cache probe snapshot creation failed", snapshotCreation.message);
      return yield* Effect.die("cache probe snapshot creation failed");
    }
    const sourceCleanup = yield* cleanupRuntime("destroy-cache-source-runtime", source);

    // Cloudflare releases a Container Application slot asynchronously after
    // destroy() resolves. This bounded pause avoids immediately racing the
    // observed release lag during the one-instance platform spike.
    yield* Cloudflare.Workflows.sleep("wait-for-container-capacity-release", "20 seconds");

    const restoreOutcome = yield* Cloudflare.Workflows.task(
      "load-and-restore-cache-snapshot",
      destination.restoreCacheProbeSnapshot(snapshotObjectKey).pipe(Effect.orDie),
      {
        ...taskOptions,
        rollback: () => Effect.exit(destination.destroyRuntime()).pipe(Effect.asVoid),
      },
    );
    if (restoreOutcome.outcome === "failure") {
      yield* Effect.logError("Cache probe snapshot restore failed", restoreOutcome.message);
      return yield* Effect.die("cache probe snapshot restore failed");
    }
    if (restoreOutcome.outcome === "cold") {
      return yield* Effect.die("persisted cache probe snapshot is unavailable");
    }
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
      createdAt: snapshotCreation.createdAt,
      destinationCleanup,
      destinationSandboxId,
      expiresAt: snapshotCreation.expiresAt,
      marker,
      outcome: "success",
      restoredMarker,
      sizeBytes: snapshotCreation.sizeBytes,
      snapshotObjectKey,
      sourceCleanup,
      sourceSandboxId,
    };
  });

export default class CacheProbeWorkflow extends Cloudflare.Workflow<CacheProbeWorkflow>()(
  "CacheProbeWorkflow",
  Effect.gen(function* () {
    const sandboxes = yield* RepositorySandbox;

    return Effect.fn(function* (unknownInput: CacheProbeInput) {
      const input = yield* Schema.decodeUnknownEffect(CacheProbeInput)(unknownInput).pipe(
        Effect.orDie,
      );
      const event = yield* Cloudflare.Workflows.WorkflowEvent;

      return yield* runCacheProbe(input, event.instanceId, (sandboxId) =>
        sandboxes.getByName(sandboxId),
      );
    });
  }),
) {}
