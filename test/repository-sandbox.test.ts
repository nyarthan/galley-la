import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
  CACHE_PROBE_ARCHIVE,
  CACHE_PROBE_MARKER,
  CACHE_PROBE_MAX_ARCHIVE_BYTES,
  CACHE_PROBE_SNAPSHOT_FORMAT_VERSION,
  CACHE_PROBE_SNAPSHOT_TTL_MS,
  CACHE_ROOT,
  CacheSnapshotTooLarge,
  InvalidGitHubRepositoryName,
  makeCacheProbe,
  makePersistedCacheProbe,
  makeRenovateVersionProcess,
  makeRepositoryRenovateProcess,
  makeTimeoutProbeProcess,
  RENOVATE_RUN_COMMAND,
  RENOVATE_RUN_CONFIG_PATH,
  RENOVATE_RUN_TIMEOUT_MS,
  RENOVATE_VERSION_COMMAND,
  RENOVATE_VERSION_TIMEOUT_MS,
  renovateVersionFrom,
  RuntimeCommandError,
  TIMEOUT_PROBE_COMMAND,
  TIMEOUT_PROBE_SUPERVISOR_TIMEOUT_MS,
  type SandboxCacheApi,
  type SandboxProcessApi,
} from "../src/repository-sandbox.ts";

describe("Repository Sandbox", () => {
  it.effect("manages a restricted background Renovate process", () =>
    Effect.gen(function* () {
      const starts: Array<{
        command: string;
        timeoutMs: number | undefined;
      }> = [];
      const terminated: string[] = [];
      const api: SandboxProcessApi<never, never> = {
        getProcess: (processId) =>
          Effect.succeed({
            process: {
              command: RENOVATE_VERSION_COMMAND,
              exitCode: 0,
              id: processId,
              pid: 42,
              startTime: "2026-07-31T00:00:00.000Z",
              status: "completed",
            },
            success: true,
            timestamp: "2026-07-31T00:00:01.000Z",
          }),
        getProcessLogs: (processId) =>
          Effect.succeed({
            processId,
            stderr: "",
            stdout: "43.279.0\n",
            success: true,
            timestamp: "2026-07-31T00:00:01.000Z",
          }),
        killProcess: (processId) =>
          Effect.sync(() => {
            terminated.push(processId);
          }),
        startProcess: (command, options) =>
          Effect.sync(() => {
            starts.push({ command, timeoutMs: options?.timeoutMs });
            return {
              command,
              pid: 42,
              processId: "process-1",
              success: true,
              timestamp: "2026-07-31T00:00:00.000Z",
            };
          }),
      };
      const process = makeRenovateVersionProcess(api);

      const processId = yield* process.start();
      const status = yield* process.status(processId);
      const logs = yield* process.logs(processId);
      yield* process.terminate(processId);

      assert.deepStrictEqual(starts, [
        {
          command: RENOVATE_VERSION_COMMAND,
          timeoutMs: RENOVATE_VERSION_TIMEOUT_MS,
        },
      ]);
      assert.deepStrictEqual(status, {
        exitCode: 0,
        processId: "process-1",
        status: "completed",
      });
      assert.deepStrictEqual(logs, {
        processId: "process-1",
        stderr: "",
        stdout: "43.279.0\n",
      });
      assert.deepStrictEqual(terminated, ["process-1"]);
    }),
  );

  it.effect("starts a repository-scoped Renovate process without embedding its token", () =>
    Effect.gen(function* () {
      const writes: Array<{ content: string; path: string }> = [];
      let started:
        | {
            command: string;
            env: Readonly<Record<string, string>> | undefined;
            timeoutMs: number | undefined;
          }
        | undefined;
      const api: SandboxProcessApi<never, never> &
        Pick<SandboxCacheApi<never, never>, "writeFile"> = {
        getProcess: () => Effect.die("not used"),
        getProcessLogs: () => Effect.die("not used"),
        killProcess: () => Effect.die("not used"),
        startProcess: (command, options) =>
          Effect.sync(() => {
            started = {
              command,
              env: options?.env,
              timeoutMs: options?.timeoutMs,
            };
            return {
              command,
              processId: "renovate-process-1",
              success: true,
              timestamp: "2026-07-31T00:00:00.000Z",
            };
          }),
        writeFile: (path, content) =>
          Effect.sync(() => {
            writes.push({ content, path });
            return {
              path,
              success: true,
              timestamp: "2026-07-31T00:00:00.000Z",
            };
          }),
      };
      const renovate = makeRepositoryRenovateProcess(api);

      const processId = yield* renovate.start({
        repository: "nyarthan/galley-la-testing",
        token: "installation-token",
      });
      const invalid = yield* renovate
        .start({ repository: "owner/repo; env", token: "secret" })
        .pipe(Effect.flip);

      assert.strictEqual(processId, "renovate-process-1");
      assert.instanceOf(invalid, InvalidGitHubRepositoryName);
      assert.strictEqual(writes[0]?.path, RENOVATE_RUN_CONFIG_PATH);
      assert.include(writes[0]?.content ?? "", '"nyarthan/galley-la-testing"');
      assert.notInclude(writes[0]?.content ?? "", "installation-token");
      assert.deepStrictEqual(started, {
        command: RENOVATE_RUN_COMMAND,
        env: {
          RENOVATE_CONFIG_FILE: RENOVATE_RUN_CONFIG_PATH,
          RENOVATE_TOKEN: "installation-token",
        },
        timeoutMs: RENOVATE_RUN_TIMEOUT_MS,
      });
    }),
  );

  it.effect("starts only the fixed timeout probe command", () =>
    Effect.gen(function* () {
      let started: { command: string; timeoutMs: number | undefined } | undefined;
      const api: SandboxProcessApi<never, never> = {
        getProcess: () => Effect.die("not used"),
        getProcessLogs: () => Effect.die("not used"),
        killProcess: () => Effect.die("not used"),
        startProcess: (command, options) =>
          Effect.sync(() => {
            started = { command, timeoutMs: options?.timeoutMs };
            return {
              command,
              processId: "timeout-process-1",
              success: true,
              timestamp: "2026-07-31T00:00:00.000Z",
            };
          }),
      };

      const processId = yield* makeTimeoutProbeProcess(api).start();

      assert.strictEqual(processId, "timeout-process-1");
      assert.deepStrictEqual(started, {
        command: TIMEOUT_PROBE_COMMAND,
        timeoutMs: TIMEOUT_PROBE_SUPERVISOR_TIMEOUT_MS,
      });
    }),
  );

  it.effect("creates and restores a bounded cache probe snapshot", () =>
    Effect.gen(function* () {
      const operations: string[] = [];
      const api: SandboxCacheApi<never, never> = {
        createArchive: (dir, archivePath) =>
          Effect.sync(() => {
            operations.push(`create:${dir}:${archivePath}`);
            return {
              archivePath,
              sizeBytes: 4096,
              success: true,
            };
          }),
        readFile: (path, encoding) =>
          Effect.sync(() => {
            operations.push(`read:${path}:${encoding}`);
            return {
              content: path === CACHE_PROBE_MARKER ? "cache-marker-1" : "c3F1YXNoZnM=",
              encoding,
              path,
              success: true,
              timestamp: "2026-07-31T00:00:00.000Z",
            };
          }),
        restoreArchive: (dir, archivePath) =>
          Effect.sync(() => {
            operations.push(`restore:${dir}:${archivePath}`);
            return { dir, success: true };
          }),
        writeFile: (path, _content, encoding) =>
          Effect.sync(() => {
            operations.push(`write:${path}:${encoding}`);
            return {
              path,
              success: true,
              timestamp: "2026-07-31T00:00:00.000Z",
            };
          }),
      };
      const cache = makeCacheProbe(api);

      yield* cache.writeMarker("cache-marker-1");
      const snapshot = yield* cache.createSnapshot();
      yield* cache.restoreSnapshot(snapshot);
      const marker = yield* cache.readMarker();

      assert.strictEqual(snapshot.sizeBytes, 4096);
      assert.strictEqual(snapshot.archiveBase64, "c3F1YXNoZnM=");
      assert.strictEqual(marker, "cache-marker-1");
      assert.deepStrictEqual(operations, [
        `write:${CACHE_PROBE_MARKER}:utf-8`,
        `create:${CACHE_ROOT}:${CACHE_PROBE_ARCHIVE}`,
        `read:${CACHE_PROBE_ARCHIVE}:base64`,
        `write:${CACHE_PROBE_ARCHIVE}:base64`,
        `restore:${CACHE_ROOT}:${CACHE_PROBE_ARCHIVE}`,
        `read:${CACHE_PROBE_MARKER}:utf-8`,
      ]);
    }),
  );

  it.effect(
    "restores valid snapshots and ignores missing, corrupt, expired, or incompatible objects",
    () =>
      Effect.gen(function* () {
        const objects = new Map<string, string>();
        let nowMillis = 1_000;
        const restored: string[] = [];
        const cache = {
          createSnapshot: () =>
            Effect.succeed({
              archiveBase64: "c3F1YXNoZnM=",
              sizeBytes: 4096,
            }),
          readMarker: () => Effect.succeed("marker"),
          restoreSnapshot: (snapshot: {
            readonly archiveBase64: string;
            readonly sizeBytes: number;
          }) =>
            Effect.sync(() => {
              restored.push(snapshot.archiveBase64);
            }),
          writeMarker: () => Effect.void,
        };
        const persisted = makePersistedCacheProbe(
          cache,
          {
            get: (key) => Effect.succeed(Option.fromUndefinedOr(objects.get(key))),
            put: (key, value) =>
              Effect.sync(() => {
                objects.set(key, value);
              }),
          },
          {
            nowMillis: () => Effect.succeed(nowMillis),
            ttlMs: CACHE_PROBE_SNAPSHOT_TTL_MS,
          },
        );

        const created = yield* persisted.createSnapshot("cache/snapshot.json");
        const stored = JSON.parse(objects.get("cache/snapshot.json") ?? "");
        const restoredOutcome = yield* persisted.restoreSnapshot("cache/snapshot.json");
        nowMillis = created.expiresAt;
        const expiredOutcome = yield* persisted.restoreSnapshot("cache/snapshot.json");
        const missingOutcome = yield* persisted.restoreSnapshot("cache/missing");
        objects.set("cache/corrupt", "not json");
        const corruptOutcome = yield* persisted.restoreSnapshot("cache/corrupt");
        objects.set("cache/incompatible", JSON.stringify({ ...stored, version: 2 }));
        const incompatibleOutcome = yield* persisted.restoreSnapshot("cache/incompatible");

        assert.deepStrictEqual(created, {
          createdAt: 1_000,
          expiresAt: 1_000 + CACHE_PROBE_SNAPSHOT_TTL_MS,
          sizeBytes: 4096,
        });
        assert.deepStrictEqual(stored, {
          createdAt: created.createdAt,
          expiresAt: created.expiresAt,
          snapshot: {
            archiveBase64: "c3F1YXNoZnM=",
            sizeBytes: 4096,
          },
          version: CACHE_PROBE_SNAPSHOT_FORMAT_VERSION,
        });
        assert.strictEqual(restoredOutcome, "restored");
        assert.strictEqual(expiredOutcome, "cold");
        assert.strictEqual(missingOutcome, "cold");
        assert.strictEqual(corruptOutcome, "cold");
        assert.strictEqual(incompatibleOutcome, "cold");
        assert.deepStrictEqual(restored, ["c3F1YXNoZnM="]);
      }),
  );

  it.effect("rejects cache archives that exceed the probe RPC limit", () =>
    Effect.gen(function* () {
      const api: SandboxCacheApi<never, never> = {
        createArchive: (_dir, archivePath) =>
          Effect.succeed({
            archivePath,
            sizeBytes: CACHE_PROBE_MAX_ARCHIVE_BYTES + 1,
            success: true,
          }),
        readFile: () => Effect.die("oversized archives must not be read"),
        restoreArchive: () => Effect.die("oversized archives must not be restored"),
        writeFile: () => Effect.die("oversized archives must not be written"),
      };
      const cache = makeCacheProbe(api);

      const error = yield* cache.createSnapshot().pipe(Effect.flip);

      assert.instanceOf(error, CacheSnapshotTooLarge);
      assert.strictEqual(error.sizeBytes, CACHE_PROBE_MAX_ARCHIVE_BYTES + 1);
    }),
  );

  it.effect("extracts a successful Renovate version", () =>
    Effect.gen(function* () {
      const version = yield* renovateVersionFrom({
        exitCode: 0,
        stderr: "",
        stdout: "43.279.0\n",
        success: true,
      });

      assert.strictEqual(version, "43.279.0");
    }),
  );

  it.effect("preserves command failure details", () =>
    Effect.gen(function* () {
      const error = yield* renovateVersionFrom({
        exitCode: 1,
        stderr: "command failed",
        stdout: "",
        success: false,
      }).pipe(Effect.flip);

      assert.instanceOf(error, RuntimeCommandError);
      assert.strictEqual(error.exitCode, 1);
      assert.strictEqual(error.stderr, "command failed");
    }),
  );
});
