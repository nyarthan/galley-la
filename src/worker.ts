import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import CacheProbeWorkflow, { CacheProbeInput } from "./cache-probe-workflow.ts";
import RenovateProbeWorkflow, { RenovateProbeInput } from "./renovate-probe-workflow.ts";
import { ApiHostname, Database, Storage } from "./resources.ts";
import TimeoutProbeWorkflow, { TimeoutProbeInput } from "./timeout-probe-workflow.ts";

interface ProbeWorkflowInstance {
  readonly id: string;
  readonly status: () => Effect.Effect<unknown>;
}

interface WorkflowClient<Input> {
  readonly create: (options: {
    readonly params: Input;
    readonly retention: {
      readonly errorRetention: string;
      readonly successRetention: string;
    };
  }) => Effect.Effect<ProbeWorkflowInstance>;
  readonly get: (instanceId: string) => Effect.Effect<ProbeWorkflowInstance>;
}

export type ProbeWorkflowClient = WorkflowClient<RenovateProbeInput>;
export type CacheProbeWorkflowClient = WorkflowClient<CacheProbeInput>;
export type TimeoutProbeWorkflowClient = WorkflowClient<TimeoutProbeInput>;

const methodNotAllowed = (allow: string) =>
  HttpServerResponse.empty({
    headers: { allow },
    status: 405,
  });

const startWorkflow = <Input, RD>(
  request: HttpServerRequest.HttpServerRequest,
  workflow: WorkflowClient<Input>,
  schema: Schema.ConstraintDecoder<Input, RD>,
) =>
  HttpServerRequest.schemaBodyJson(schema).pipe(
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

const workflowStatus = <Input>(instanceId: string, workflow: WorkflowClient<Input>) =>
  Effect.gen(function* () {
    if (instanceId.length === 0 || instanceId.includes("/")) {
      return yield* HttpServerResponse.json({ error: "not_found" }, { status: 404 });
    }

    const instance = yield* workflow.get(instanceId);
    return yield* HttpServerResponse.json(yield* instance.status());
  });

export const handleRequest = (
  request: HttpServerRequest.HttpServerRequest,
  workflow?: ProbeWorkflowClient,
  cacheWorkflow?: CacheProbeWorkflowClient,
  timeoutWorkflow?: TimeoutProbeWorkflowClient,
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

      return yield* startWorkflow(request, workflow, RenovateProbeInput);
    }

    if (url.pathname === "/platform/cache-probes") {
      if (request.method !== "POST") {
        return methodNotAllowed("POST");
      }
      if (!cacheWorkflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* startWorkflow(request, cacheWorkflow, CacheProbeInput);
    }

    if (url.pathname === "/platform/timeout-probes") {
      if (request.method !== "POST") {
        return methodNotAllowed("POST");
      }
      if (!timeoutWorkflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* startWorkflow(request, timeoutWorkflow, TimeoutProbeInput);
    }

    const probePrefix = "/platform/probes/";
    if (url.pathname.startsWith(probePrefix)) {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      if (!workflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* workflowStatus(url.pathname.slice(probePrefix.length), workflow);
    }

    const cacheProbePrefix = "/platform/cache-probes/";
    if (url.pathname.startsWith(cacheProbePrefix)) {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      if (!cacheWorkflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* workflowStatus(url.pathname.slice(cacheProbePrefix.length), cacheWorkflow);
    }

    const timeoutProbePrefix = "/platform/timeout-probes/";
    if (url.pathname.startsWith(timeoutProbePrefix)) {
      if (request.method !== "GET") {
        return methodNotAllowed("GET");
      }
      if (!timeoutWorkflow) {
        return yield* HttpServerResponse.json({ error: "not_available" }, { status: 503 });
      }

      return yield* workflowStatus(url.pathname.slice(timeoutProbePrefix.length), timeoutWorkflow);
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
    const cacheProbes = yield* CacheProbeWorkflow;
    const probes = yield* RenovateProbeWorkflow;
    const timeoutProbes = yield* TimeoutProbeWorkflow;
    yield* Cloudflare.D1.QueryDatabase(Database);
    yield* Cloudflare.R2.ReadWriteBucket(Storage);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return yield* handleRequest(request, probes, cacheProbes, timeoutProbes);
      }),
    };
  }).pipe(
    Effect.provide([Cloudflare.D1.QueryDatabaseBinding, Cloudflare.R2.ReadWriteBucketBinding]),
  ),
) {}
