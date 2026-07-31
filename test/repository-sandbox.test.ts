import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { renovateVersionFrom, RuntimeCommandError } from "../src/repository-sandbox.ts";

describe("Repository Sandbox", () => {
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
