import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { assert, describe, it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";

const readDockerfile = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  return yield* fileSystem.readFileString(path.resolve("containers", "renovate", "Dockerfile"));
}).pipe(Effect.provide([NodeFileSystem.layer, NodePath.layer]));

describe("Renovate runtime image", () => {
  it.effect("pins upstream images by version and digest", () =>
    Effect.gen(function* () {
      const dockerfile = yield* readDockerfile;

      assert.match(dockerfile, /cloudflare\/sandbox:0\.12\.4@sha256:[a-f0-9]{64}/);
      assert.match(dockerfile, /renovatebot\/renovate:43\.279\.0@sha256:[a-f0-9]{64}/);
    }),
  );

  it.effect("keeps restorable caches under the Sandbox backup root", () =>
    Effect.gen(function* () {
      const dockerfile = yield* readDockerfile;

      assert.match(dockerfile, /RENOVATE_CACHE_DIR=\/workspace\/cache\/renovate/);
      assert.match(dockerfile, /RENOVATE_CONTAINERBASE_DIR=\/workspace\/cache\/containerbase/);
    }),
  );

  it.effect("starts the Sandbox supervisor without starting Renovate", () =>
    Effect.gen(function* () {
      const dockerfile = yield* readDockerfile;

      assert.match(dockerfile, /ENTRYPOINT \["\/sandbox"\]/);
      assert.match(dockerfile, /CMD \["\/bin\/true"\]/);
    }),
  );
});
