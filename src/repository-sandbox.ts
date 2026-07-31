import * as Cloudflare from "alchemy/Cloudflare";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { NormalRenovateRuntime } from "./renovate-runtime.ts";
import { makeSandboxApi } from "./sandbox-api.ts";

export class RuntimeCommandError extends Data.TaggedError("RuntimeCommandError")<{
  readonly exitCode: number;
  readonly stderr: string;
}> {}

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
    const runtime = yield* NormalRenovateRuntime;

    return Effect.gen(function* () {
      const { fetch } = yield* runtime.getTcpPort(3000);
      const sandbox = makeSandboxApi(fetch);

      return {
        renovateVersion: () =>
          sandbox.execute("renovate --version", 30_000).pipe(Effect.flatMap(renovateVersionFrom)),
      };
    });
  }).pipe(
    Effect.provide(
      Cloudflare.Containers.layer(NormalRenovateRuntime, {
        enableInternet: true,
      }),
    ),
  ),
) {}
