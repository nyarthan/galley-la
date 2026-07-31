import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import Api from "./src/worker.ts";
import { Database, Storage } from "./src/resources.ts";

export default Alchemy.Stack(
  "GalleyLa",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const database = yield* Database;
    const storage = yield* Storage;
    const api = yield* Api;

    return {
      apiUrl: api.url,
      databaseName: database.databaseName,
      storageBucketName: storage.bucketName,
    };
  }),
);
