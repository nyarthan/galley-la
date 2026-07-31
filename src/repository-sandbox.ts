import * as Cloudflare from "alchemy/Cloudflare";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { NormalRenovateRuntime } from "./renovate-runtime.ts";
import { Storage } from "./resources.ts";
import {
  makeSandboxApi,
  type CreateArchiveResult,
  type ProcessInfo,
  type ProcessLogs,
  type ProcessStart,
  type ReadFileResult,
  type RestoreArchiveResult,
  type StartProcessOptions,
  type WriteFileResult,
} from "./sandbox-api.ts";

export class RuntimeCommandError extends Data.TaggedError("RuntimeCommandError")<{
  readonly exitCode: number;
  readonly stderr: string;
}> {}

export const RENOVATE_VERSION_COMMAND = "renovate --version";
export const RENOVATE_VERSION_TIMEOUT_MS = 30_000;
export const RENOVATE_RUN_COMMAND = "renovate";
export const RENOVATE_RUN_CONFIG_PATH = "/workspace/renovate-config.cjs";
export const RENOVATE_RUN_TIMEOUT_MS = 45 * 60 * 1000;
export const TIMEOUT_PROBE_COMMAND = "sleep 60";
export const TIMEOUT_PROBE_SUPERVISOR_TIMEOUT_MS = 60_000;

export const CACHE_ROOT = "/workspace/cache";
export const CACHE_PROBE_MARKER = `${CACHE_ROOT}/probe-marker`;
export const CACHE_PROBE_ARCHIVE = "/var/backups/cache-probe.sqsh";
export const CACHE_PROBE_MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
export const CACHE_PROBE_SNAPSHOT_FORMAT_VERSION = 1;
export const CACHE_PROBE_SNAPSHOT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export class InvalidGitHubRepositoryName extends Data.TaggedError("InvalidGitHubRepositoryName")<{
  readonly repository: string;
}> {}

export class CacheSnapshotTooLarge extends Data.TaggedError("CacheSnapshotTooLarge")<{
  readonly maxBytes: number;
  readonly sizeBytes: number;
}> {}

export class CacheSnapshotProtocolError extends Data.TaggedError("CacheSnapshotProtocolError")<{
  readonly message: string;
}> {}

export interface CacheProbeSnapshot {
  readonly archiveBase64: string;
  readonly sizeBytes: number;
}

export interface SandboxCacheApi<E, R> {
  readonly createArchive: (
    dir: string,
    archivePath: string,
  ) => Effect.Effect<CreateArchiveResult, E, R>;
  readonly readFile: (
    path: string,
    encoding: "utf-8" | "base64",
  ) => Effect.Effect<ReadFileResult, E, R>;
  readonly restoreArchive: (
    dir: string,
    archivePath: string,
  ) => Effect.Effect<RestoreArchiveResult, E, R>;
  readonly writeFile: (
    path: string,
    content: string,
    encoding: "utf-8" | "base64",
  ) => Effect.Effect<WriteFileResult, E, R>;
}

export const makeCacheProbe = <E, R>(sandbox: SandboxCacheApi<E, R>) => ({
  createSnapshot: () =>
    Effect.gen(function* () {
      const archive = yield* sandbox.createArchive(CACHE_ROOT, CACHE_PROBE_ARCHIVE);
      if (archive.sizeBytes > CACHE_PROBE_MAX_ARCHIVE_BYTES) {
        return yield* new CacheSnapshotTooLarge({
          maxBytes: CACHE_PROBE_MAX_ARCHIVE_BYTES,
          sizeBytes: archive.sizeBytes,
        });
      }

      const file = yield* sandbox.readFile(CACHE_PROBE_ARCHIVE, "base64");
      if (file.encoding !== "base64") {
        return yield* new CacheSnapshotProtocolError({
          message: "Sandbox returned a cache archive without base64 encoding",
        });
      }

      return {
        archiveBase64: file.content,
        sizeBytes: archive.sizeBytes,
      } satisfies CacheProbeSnapshot;
    }),
  readMarker: () =>
    sandbox.readFile(CACHE_PROBE_MARKER, "utf-8").pipe(Effect.map((file) => file.content)),
  restoreSnapshot: (snapshot: CacheProbeSnapshot) =>
    Effect.gen(function* () {
      if (snapshot.sizeBytes > CACHE_PROBE_MAX_ARCHIVE_BYTES) {
        return yield* new CacheSnapshotTooLarge({
          maxBytes: CACHE_PROBE_MAX_ARCHIVE_BYTES,
          sizeBytes: snapshot.sizeBytes,
        });
      }
      yield* sandbox.writeFile(CACHE_PROBE_ARCHIVE, snapshot.archiveBase64, "base64");
      yield* sandbox.restoreArchive(CACHE_ROOT, CACHE_PROBE_ARCHIVE);
    }),
  writeMarker: (marker: string) =>
    sandbox.writeFile(CACHE_PROBE_MARKER, marker, "utf-8").pipe(Effect.asVoid),
});

const FiniteNumber = Schema.Number.check(Schema.isFinite());

const StoredCacheProbeSnapshot = Schema.Struct({
  createdAt: FiniteNumber,
  expiresAt: FiniteNumber,
  snapshot: Schema.Struct({
    archiveBase64: Schema.String,
    sizeBytes: FiniteNumber,
  }),
  version: Schema.Literal(CACHE_PROBE_SNAPSHOT_FORMAT_VERSION),
});

export interface CacheProbeOperations<E, R> {
  readonly createSnapshot: () => Effect.Effect<CacheProbeSnapshot, E, R>;
  readonly readMarker: () => Effect.Effect<string, E, R>;
  readonly restoreSnapshot: (snapshot: CacheProbeSnapshot) => Effect.Effect<unknown, E, R>;
  readonly writeMarker: (marker: string) => Effect.Effect<unknown, E, R>;
}

export interface CacheProbeStore<E, R> {
  readonly get: (key: string) => Effect.Effect<Option.Option<string>, E, R>;
  readonly put: (key: string, value: string) => Effect.Effect<unknown, E, R>;
}

export interface CacheProbeSnapshotPolicy<R> {
  readonly nowMillis: () => Effect.Effect<number, never, R>;
  readonly ttlMs: number;
}

export const decodeCacheProbeSnapshot = (
  value: Option.Option<string>,
  nowMillis: number,
): Option.Option<CacheProbeSnapshot> =>
  Option.flatMap(value, (text) => {
    try {
      return Schema.decodeUnknownOption(StoredCacheProbeSnapshot)(JSON.parse(text)).pipe(
        Option.filter(
          ({ createdAt, expiresAt }) => createdAt <= expiresAt && nowMillis < expiresAt,
        ),
        Option.map(({ snapshot }) => snapshot),
      );
    } catch {
      return Option.none();
    }
  });

export const makePersistedCacheProbe = <CacheE, CacheR, StoreE, StoreR, PolicyR>(
  cache: CacheProbeOperations<CacheE, CacheR>,
  store: CacheProbeStore<StoreE, StoreR>,
  policy: CacheProbeSnapshotPolicy<PolicyR>,
) => ({
  createSnapshot: (objectKey: string) =>
    Effect.gen(function* () {
      const snapshot = yield* cache.createSnapshot();
      const createdAt = yield* policy.nowMillis();
      const expiresAt = createdAt + policy.ttlMs;
      yield* store.put(
        objectKey,
        JSON.stringify({
          createdAt,
          expiresAt,
          snapshot,
          version: CACHE_PROBE_SNAPSHOT_FORMAT_VERSION,
        }),
      );
      return { createdAt, expiresAt, sizeBytes: snapshot.sizeBytes };
    }),
  restoreSnapshot: (objectKey: string) =>
    Effect.gen(function* () {
      const stored = yield* store.get(objectKey);
      const nowMillis = yield* policy.nowMillis();
      const snapshot = decodeCacheProbeSnapshot(stored, nowMillis);
      if (Option.isNone(snapshot)) {
        return "cold" as const;
      }
      yield* cache.restoreSnapshot(snapshot.value);
      return "restored" as const;
    }),
});

export interface RestrictedProcessStatus {
  readonly exitCode: number | undefined;
  readonly processId: string;
  readonly status: ProcessInfo["process"]["status"];
}

export interface RestrictedProcessLogs {
  readonly processId: string;
  readonly stderr: string;
  readonly stdout: string;
}

export type RenovateVersionProcessStatus = RestrictedProcessStatus;
export type RenovateVersionProcessLogs = RestrictedProcessLogs;

export interface SandboxProcessApi<E, R> {
  readonly getProcess: (processId: string) => Effect.Effect<ProcessInfo, E, R>;
  readonly getProcessLogs: (processId: string) => Effect.Effect<ProcessLogs, E, R>;
  readonly killProcess: (processId: string) => Effect.Effect<unknown, E, R>;
  readonly startProcess: (
    command: string,
    options?: StartProcessOptions,
  ) => Effect.Effect<ProcessStart, E, R>;
}

export const makeRestrictedProcess = <E, R>(
  sandbox: SandboxProcessApi<E, R>,
  command: string,
  timeoutMs: number,
) => ({
  logs: (processId: string) =>
    sandbox.getProcessLogs(processId).pipe(
      Effect.map(
        (logs): RestrictedProcessLogs => ({
          processId: logs.processId,
          stderr: logs.stderr,
          stdout: logs.stdout,
        }),
      ),
    ),
  start: () =>
    sandbox.startProcess(command, { timeoutMs }).pipe(Effect.map((process) => process.processId)),
  status: (processId: string) =>
    sandbox.getProcess(processId).pipe(
      Effect.map(
        ({ process }): RestrictedProcessStatus => ({
          exitCode: process.exitCode,
          processId: process.id,
          status: process.status,
        }),
      ),
    ),
  terminate: (processId: string) => sandbox.killProcess(processId).pipe(Effect.asVoid),
});

export interface RepositoryRenovateInput {
  readonly repository: string;
  readonly token: string;
}

const isGitHubRepositoryName = (repository: string): boolean => {
  const [owner, name, ...rest] = repository.split("/");
  return (
    rest.length === 0 &&
    owner !== undefined &&
    name !== undefined &&
    owner.length >= 1 &&
    owner.length <= 39 &&
    name.length >= 1 &&
    name.length <= 100 &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/u.test(owner) &&
    /^[A-Za-z0-9_.-]+$/u.test(name) &&
    name !== "." &&
    name !== ".."
  );
};

export const makeRepositoryRenovateProcess = <E, R>(
  sandbox: SandboxProcessApi<E, R> & Pick<SandboxCacheApi<E, R>, "writeFile">,
) => {
  const process = makeRestrictedProcess(sandbox, RENOVATE_RUN_COMMAND, RENOVATE_RUN_TIMEOUT_MS);

  return {
    ...process,
    start: (input: RepositoryRenovateInput) =>
      Effect.gen(function* () {
        if (!isGitHubRepositoryName(input.repository)) {
          return yield* new InvalidGitHubRepositoryName({
            repository: input.repository,
          });
        }
        const configuration = `module.exports = ${JSON.stringify(
          {
            autodiscover: false,
            cacheDir: "/workspace/cache/renovate",
            containerbaseDir: "/workspace/cache/containerbase",
            onboarding: true,
            platform: "github",
            repositories: [input.repository],
            repositoryCache: "enabled",
            requireConfig: "required",
          },
          undefined,
          2,
        )};\n`;
        yield* sandbox.writeFile(RENOVATE_RUN_CONFIG_PATH, configuration, "utf-8");
        const started = yield* sandbox.startProcess(RENOVATE_RUN_COMMAND, {
          env: {
            RENOVATE_CONFIG_FILE: RENOVATE_RUN_CONFIG_PATH,
            RENOVATE_TOKEN: input.token,
          },
          timeoutMs: RENOVATE_RUN_TIMEOUT_MS,
        });
        return started.processId;
      }),
  };
};

export const makeRenovateVersionProcess = <E, R>(sandbox: SandboxProcessApi<E, R>) =>
  makeRestrictedProcess(sandbox, RENOVATE_VERSION_COMMAND, RENOVATE_VERSION_TIMEOUT_MS);

export const makeTimeoutProbeProcess = <E, R>(sandbox: SandboxProcessApi<E, R>) =>
  makeRestrictedProcess(sandbox, TIMEOUT_PROBE_COMMAND, TIMEOUT_PROBE_SUPERVISOR_TIMEOUT_MS);

export const renovateVersionFrom = Effect.fn(function* (result: {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly success: boolean;
}) {
  if (!result.success) {
    return yield* new RuntimeCommandError({
      exitCode: result.exitCode,
      stderr: result.stderr,
    });
  }

  return result.stdout.trim();
});

export default class RepositorySandbox extends Cloudflare.DurableObject<RepositorySandbox>()(
  "RepositorySandbox",
  Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.ReadWriteBucket(Storage);
    const runtime = yield* NormalRenovateRuntime;

    return Effect.gen(function* () {
      const { fetch } = yield* runtime.getTcpPort(3000);
      const sandbox = makeSandboxApi(fetch);
      const cacheProbe = makeCacheProbe(sandbox);
      const persistedCacheProbe = makePersistedCacheProbe(
        cacheProbe,
        {
          get: (key) =>
            bucket
              .get(key)
              .pipe(
                Effect.flatMap((object) =>
                  object === null
                    ? Effect.succeed(Option.none())
                    : object.text().pipe(Effect.map(Option.some)),
                ),
              ),
          put: (key, value) => bucket.put(key, value),
        },
        {
          nowMillis: () => Clock.currentTimeMillis,
          ttlMs: CACHE_PROBE_SNAPSHOT_TTL_MS,
        },
      );
      const renovateProcess = makeRepositoryRenovateProcess(sandbox);
      const timeoutProcess = makeTimeoutProbeProcess(sandbox);
      const versionProcess = makeRenovateVersionProcess(sandbox);

      return {
        createCacheProbeSnapshot: (objectKey: string) =>
          Effect.exit(persistedCacheProbe.createSnapshot(objectKey)).pipe(
            Effect.map((exit) =>
              exit._tag === "Success"
                ? {
                    createdAt: exit.value.createdAt,
                    expiresAt: exit.value.expiresAt,
                    outcome: "success" as const,
                    sizeBytes: exit.value.sizeBytes,
                  }
                : {
                    message: Cause.pretty(exit.cause),
                    outcome: "failure" as const,
                  },
            ),
          ),
        destroyRuntime: () => runtime.destroy(),
        readCacheProbeMarker: cacheProbe.readMarker,
        renovateVersion: () =>
          sandbox
            .execute(RENOVATE_VERSION_COMMAND, RENOVATE_VERSION_TIMEOUT_MS)
            .pipe(Effect.flatMap(renovateVersionFrom)),
        renovateLogs: renovateProcess.logs,
        renovateStatus: renovateProcess.status,
        renovateVersionLogs: versionProcess.logs,
        renovateVersionStatus: versionProcess.status,
        restoreCacheProbeSnapshot: (objectKey: string) =>
          Effect.exit(persistedCacheProbe.restoreSnapshot(objectKey)).pipe(
            Effect.map((exit) =>
              exit._tag === "Success"
                ? { outcome: exit.value }
                : {
                    message: Cause.pretty(exit.cause),
                    outcome: "failure" as const,
                  },
            ),
          ),
        startRenovate: renovateProcess.start,
        startRenovateVersion: versionProcess.start,
        startTimeoutProbe: timeoutProcess.start,
        terminateRenovate: renovateProcess.terminate,
        terminateRenovateVersion: versionProcess.terminate,
        terminateTimeoutProbe: timeoutProcess.terminate,
        timeoutProbeLogs: timeoutProcess.logs,
        timeoutProbeStatus: timeoutProcess.status,
        writeCacheProbeMarker: cacheProbe.writeMarker,
      };
    });
  }).pipe(
    Effect.provide([
      Cloudflare.Containers.layer(NormalRenovateRuntime, {
        enableInternet: true,
      }),
      Cloudflare.R2.ReadWriteBucketBinding,
    ]),
  ),
) {}
