import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import RenovateProbeWorkflow, { RenovateProbeInput } from "./renovate-probe-workflow.ts";
import { ApiHostname, Database, Storage } from "./resources.ts";

interface ProbeWorkflowInstance {
  readonly id: string;
  readonly status: () => Effect.Effect<unknown>;
}

export interface ProbeWorkflowClient {
  readonly create: (options: {
    readonly params: RenovateProbeInput;
    readonly retention: {
      readonly errorRetention: string;
      readonly successRetention: string;
    };
  }) => Effect.Effect<ProbeWorkflowInstance>;
  readonly get: (instanceId: string) => Effect.Effect<ProbeWorkflowInstance>;
}

const methodNotAllowed = (allow: string) =>
  HttpServerResponse.empty({
    headers: { allow },
    status: 405,
  });

const startProbe = (request: HttpServerRequest.HttpServerRequest, workflow: ProbeWorkflowClient) =>
  HttpServerRequest.schemaBodyJson(RenovateProbeInput).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.matchEffect({
      onFailure: () => HttpServerResponse.json({ error: "invalid_request" }, { status: 400 }),
      onSuccess: (params) =>
        workflow
          .create({
            params,
            retention: {
              errorRetention: "7 days",
              successRetention: "1 day",
            },
          })
          .pipe(
            Effect.flatMap((instance) =>
              HttpServerResponse.json({ instanceId: instance.id }, { status: 202 }),
            ),
          ),
    }),
  );

export const handleRequest = (
  request: HttpServerRequest.HttpServerRequest,
  workflow?: ProbeWorkflowClient,
) =>
  Effect.gen(function* () {
    const url = new URL(request.url, "https://galley-la.internal");

    if (url.pathname === "/health") {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }

      return yield* HttpServerResponse.json({
        service: "galley-la",
        status: "ok",
      });
    }

    if (url.pathname === "/platform/probes") {
      if (request.method !== "POST") {
        return methodNotAllowed("POST");
      }
      if (!workflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* startProbe(request, workflow);
    }

    const probePrefix = "/platform/probes/";
    if (url.pathname.startsWith(probePrefix)) {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      if (!workflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      const instanceId = url.pathname.slice(probePrefix.length);
      if (instanceId.length === 0 || instanceId.includes("/")) {
        return yield* HttpServerResponse.json({ error: "not_found" }, { status: 404 });
      }

      const instance = yield* workflow.get(instanceId);
      const status = yield* instance.status();
      return yield* HttpServerResponse.json(status);
    }

    return yield* HttpServerResponse.json({ error: "not_found" }, { status: 404 });
  });

export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  {
    domain: ApiHostname,
    main: import.meta.url,
    subdomain: { enabled: false, previewsEnabled: false },
    url: false,
  },
  Effect.gen(function* () {
    const probes = yield* RenovateProbeWorkflow;
    yield* Cloudflare.D1.QueryDatabase(Database);
    yield* Cloudflare.R2.ReadWriteBucket(Storage);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return yield* handleRequest(request, probes);
      }),
    };
  }).pipe(
    Effect.provide([Cloudflare.D1.QueryDatabaseBinding, Cloudflare.R2.ReadWriteBucketBinding]),
  ),
) {}
