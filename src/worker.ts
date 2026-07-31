import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/unstable/http/HttpServerRequest";
import * as HttpServerResponse from "effect/unstable/http/HttpServerResponse";
import RenovateProbeWorkflow from "./renovate-probe-workflow.ts";
import { Database, Storage } from "./resources.ts";

export const handleRequest = (request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const url = new URL(request.url, "https://galley-la.internal");

    if (url.pathname === "/health") {
      if (request.method !== "GET") {
        return HttpServerResponse.empty({
          headers: { allow: "GET" },
          status: 405,
        });
      }

      return yield* HttpServerResponse.json({
        service: "galley-la",
        status: "ok",
      });
    }

    return yield* HttpServerResponse.json({ error: "not_found" }, { status: 404 });
  });

export default class Api extends Cloudflare.Worker<Api>()(
  "Api",
  { main: import.meta.url },
  Effect.gen(function* () {
    yield* RenovateProbeWorkflow;
    yield* Cloudflare.D1.QueryDatabase(Database);
    yield* Cloudflare.R2.ReadWriteBucket(Storage);

    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return yield* handleRequest(request);
      }),
    };
  }).pipe(
    Effect.provide([Cloudflare.D1.QueryDatabaseBinding, Cloudflare.R2.ReadWriteBucketBinding]),
  ),
) {}
