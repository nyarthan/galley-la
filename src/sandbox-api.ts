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

export type ExecuteResult = typeof ExecuteResult.Type;
export type ProcessInfo = typeof ProcessInfoResult.Type;
export type ProcessLogs = typeof ProcessLogsResult.Type;
export type ProcessStart = typeof ProcessStartResult.Type;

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

  return {
    execute,
    getProcess,
    getProcessLogs,
    killProcess,
    startProcess,
  } as const;
};
