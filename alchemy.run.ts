import * as Alchemy from "alchemy";
import * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";

export default Alchemy.Stack(
  "GalleyLa",
  {
    providers: Cloudflare.providers(),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const storage = yield* Cloudflare.R2.Bucket("Storage");

    return {
      storageBucketName: storage.bucketName,
    };
  }),
);
