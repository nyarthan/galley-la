import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import RepositorySandbox from "./repository-sandbox.ts";

export const RenovateProbeInput = Schema.Struct({
  repositoryId: Schema.String.check(Schema.isMinLength(1)),
});

export type RenovateProbeInput = typeof RenovateProbeInput.Type;

export interface RenovateProbeResult {
  readonly repositoryId: string;
  readonly renovateVersion: string;
}

export interface RenovateVersionSandbox<R> {
  readonly renovateVersion: () => Effect.Effect<string, unknown, R>;
}

export const runRenovateProbe = <R>(
  input: RenovateProbeInput,
  getSandbox: (repositoryId: string) => RenovateVersionSandbox<R>,
): Effect.Effect<RenovateProbeResult, never, Cloudflare.Workflows.WorkflowStep | R> =>
  Cloudflare.Workflows.task(
    "renovate-version",
    getSandbox(input.repositoryId)
      .renovateVersion()
      .pipe(
        Effect.map((renovateVersion) => ({
          renovateVersion,
          repositoryId: input.repositoryId,
        })),
        Effect.orDie,
      ),
    {
      retries: { delay: 0, limit: 0 },
      timeout: "2 minutes",
    },
  );

export default class RenovateProbeWorkflow extends Cloudflare.Workflow<RenovateProbeWorkflow>()(
  "RenovateProbeWorkflow",
  Effect.gen(function* () {
    const sandboxes = yield* RepositorySandbox;

    return Effect.fn(function* (unknownInput: RenovateProbeInput) {
      const input = yield* Schema.decodeUnknownEffect(RenovateProbeInput)(unknownInput).pipe(
        Effect.orDie,
      );

      return yield* runRenovateProbe(input, (repositoryId) => sandboxes.getByName(repositoryId));
    });
  }),
) {}
