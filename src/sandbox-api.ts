import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";

const ProcessStatus = Schema.Literals([
  "starting",
  "running",
  "completed",
  "failed",
  "killed",
  "error",
]);

const ExecuteResult = Schema.Struct({
  command: Schema.String,
  duration: Schema.Number,
  exitCode: Schema.Number,
  stderr: Schema.String,
  stdout: Schema.String,
  success: Schema.Boolean,
  timestamp: Schema.String,
});

const ProcessStartResult = Schema.Struct({
  command: Schema.String,
  pid: Schema.optional(Schema.Number),
  processId: Schema.String,
  success: Schema.Boolean,
  timestamp: Schema.String,
});

const ProcessInfoResult = Schema.Struct({
  process: Schema.Struct({
    command: Schema.String,
    endTime: Schema.optional(Schema.String),
    exitCode: Schema.optional(Schema.Number),
    id: Schema.String,
    pid: Schema.optional(Schema.Number),
    startTime: Schema.String,
    status: ProcessStatus,
  }),
  success: Schema.Boolean,
  timestamp: Schema.String,
});

const ProcessLogsResult = Schema.Struct({
  processId: Schema.String,
  stderr: Schema.String,
  stdout: Schema.String,
  success: Schema.Boolean,
  timestamp: Schema.String,
});

const ProcessKillResult = Schema.Struct({
  processId: Schema.String,
  signal: Schema.optional(Schema.String),
  success: Schema.Boolean,
  timestamp: Schema.String,
});

const CreateArchiveResult = Schema.Struct({
  archivePath: Schema.String,
  sizeBytes: Schema.Number,
  success: Schema.Boolean,
});

const RestoreArchiveResult = Schema.Struct({
  dir: Schema.String,
  success: Schema.Boolean,
});

const ReadFileResult = Schema.Struct({
  content: Schema.String,
  encoding: Schema.optional(Schema.Literals(["utf-8", "base64"])),
  exitCode: Schema.optional(Schema.Number),
  isBinary: Schema.optional(Schema.Boolean),
  mimeType: Schema.optional(Schema.String),
  path: Schema.String,
  size: Schema.optional(Schema.Number),
  success: Schema.Boolean,
  timestamp: Schema.String,
});

const WriteFileResult = Schema.Struct({
  exitCode: Schema.optional(Schema.Number),
  path: Schema.String,
  success: Schema.Boolean,
  timestamp: Schema.String,
});

export type CreateArchiveResult = typeof CreateArchiveResult.Type;
export type ExecuteResult = typeof ExecuteResult.Type;
export type ProcessInfo = typeof ProcessInfoResult.Type;
export type ProcessLogs = typeof ProcessLogsResult.Type;
export type ProcessStart = typeof ProcessStartResult.Type;
export type ReadFileResult = typeof ReadFileResult.Type;
export type RestoreArchiveResult = typeof RestoreArchiveResult.Type;
export type WriteFileResult = typeof WriteFileResult.Type;

export interface StartProcessOptions {
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
}

export const isTerminalProcess = (status: typeof ProcessStatus.Type): boolean =>
  status === "completed" || status === "failed" || status === "killed" || status === "error";

export type SandboxFetch = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, unknown>;

export const makeSandboxApi = (fetch: SandboxFetch) => {
  const postJson = <A, I, R>(path: string, body: unknown, schema: Schema.Codec<A, I, R>) =>
    fetch(
      HttpClientRequest.post(`http://container${path}`).pipe(
        HttpClientRequest.bodyJsonUnsafe(body),
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
    );

  const createArchive = (dir: string, archivePath: string) =>
    postJson(
      "/api/backup/create",
      {
        archivePath,
        compression: { format: "lz4", threads: 1 },
        dir,
        excludes: [],
        gitignore: false,
      },
      CreateArchiveResult,
    );

  const execute = (command: string, timeoutMs: number) =>
    fetch(
      HttpClientRequest.post("http://container/api/execute").pipe(
        HttpClientRequest.bodyJsonUnsafe({ command, timeoutMs }),
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecuteResult)),
    );

  const startProcess = (command: string, options: StartProcessOptions = {}) =>
    fetch(
      HttpClientRequest.post("http://container/api/process/start").pipe(
        HttpClientRequest.bodyJsonUnsafe({ command, ...options }),
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ProcessStartResult)),
    );

  const getProcess = (processId: string) =>
    fetch(
      HttpClientRequest.get(`http://container/api/process/${encodeURIComponent(processId)}`),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ProcessInfoResult)),
    );

  const getProcessLogs = (processId: string) =>
    fetch(
      HttpClientRequest.get(`http://container/api/process/${encodeURIComponent(processId)}/logs`),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ProcessLogsResult)),
    );

  const killProcess = (processId: string) =>
    fetch(
      HttpClientRequest.make("DELETE")(
        `http://container/api/process/${encodeURIComponent(processId)}`,
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ProcessKillResult)),
    );

  const readFile = (path: string, encoding: "utf-8" | "base64") =>
    postJson("/api/read", { encoding, path }, ReadFileResult);

  const restoreArchive = (dir: string, archivePath: string) =>
    postJson("/api/backup/restore", { archivePath, dir }, RestoreArchiveResult);

  const writeFile = (path: string, content: string, encoding: "utf-8" | "base64") =>
    postJson("/api/write", { content, encoding, path }, WriteFileResult);

  return {
    createArchive,
    execute,
    getProcess,
    getProcessLogs,
    killProcess,
    readFile,
    restoreArchive,
    startProcess,
    writeFile,
  } as const;
};
