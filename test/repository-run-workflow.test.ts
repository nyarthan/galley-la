import * as Cloudflare from "alchemy/Cloudflare";
import { assert, describe, it } from "@effect/vitest";
import {
  isTransientContainerAllocationError,
  REPOSITORY_ALLOCATION_RETRIES,
  repositoryRunLogKey,
} from "../src/repository-run-workflow.ts";

describe("Repository Run Workflow", () => {
  it("retries only typed transient container allocation failures", () => {
    assert.isTrue(
      isTransientContainerAllocationError(
        new Cloudflare.Containers.NoContainerInstanceError({
          message: "try later",
        }),
      ),
    );
    assert.isTrue(
      isTransientContainerAllocationError(
        new Cloudflare.Containers.ContainerRateLimitedError({
          message: "rate limited",
        }),
      ),
    );
    assert.isFalse(
      isTransientContainerAllocationError(
        new Cloudflare.Containers.ContainerCrashedError({
          message: "crashed",
        }),
      ),
    );
    assert.isFalse(isTransientContainerAllocationError(new Error("unknown")));
    assert.strictEqual(REPOSITORY_ALLOCATION_RETRIES, 5);
  });

  it("uses deterministic run log keys", () => {
    assert.strictEqual(repositoryRunLogKey("run-1", "run-1:1"), "runs/run-1/run-1:1/renovate.json");
  });
});
