import * as Cloudflare from "alchemy/Cloudflare";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import * as HttpClientResponse from "effect/unstable/http/HttpClientResponse";
import { NormalRenovateRuntime } from "./renovate-runtime";

const ExecuteResult = Schema.Struct({
  exitCode: Schema.Number,
  stderr: Schema.String,
  stdout: Schema.String,
  success: Schema.Boolean,
});

export class RuntimeCommandError extends Data.TaggedError("RuntimeCommandError")<{
  readonly exitCode: number;
  readonly stderr: string;
}> {}

export const renovateVersionFrom = Effect.fn(function* (result: typeof ExecuteResult.Type) {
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
    const runtime = yield* NormalRenovateRuntime;

    return Effect.succeed({
      renovateVersion: () =>
        Effect.gen(function* () {
          const { fetch } = yield* runtime.getTcpPort(3000);
          const request = HttpClientRequest.post("http://container/api/execute").pipe(
            HttpClientRequest.bodyJsonUnsafe({
              command: "renovate --version",
              timeoutMs: 30_000,
            }),
          );
          const response = yield* fetch(request);
          const result = yield* response.pipe(HttpClientResponse.schemaBodyJson(ExecuteResult));

          return yield* renovateVersionFrom(result);
        }),
    });
  }).pipe(
    Effect.provide(
      Cloudflare.Containers.layer(NormalRenovateRuntime, {
        enableInternet: true,
      }),
    ),
  ),
) {}
