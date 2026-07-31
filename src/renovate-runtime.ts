import * as Cloudflare from "alchemy/Cloudflare";

/**
 * The initial runtime class is intentionally limited to one concurrent
 * instance while the personal-account proof is being validated.
 */
export class NormalRenovateRuntime extends Cloudflare.Container<NormalRenovateRuntime>()(
  "NormalRenovateRuntime",
  {
    context: ".",
    dockerfile: "containers/renovate/Dockerfile",
    instanceType: "standard-3",
    maxInstances: 1,
    observability: {
      logs: { enabled: true },
    },
  },
) {}
