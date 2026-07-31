import { generateKeyPairSync, verify as verifySignature } from "node:crypto";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  createGitHubAppJwt,
  GITHUB_APP_JWT_CLOCK_SKEW_SECONDS,
  GITHUB_APP_JWT_LIFETIME_SECONDS,
  GitHubCredentialError,
  GitHubWebhookVerificationError,
  verifyGitHubWebhookSignature,
} from "../src/github-crypto.ts";

const toPem = (bytes: ArrayBuffer): string => {
  const base64 = Buffer.from(bytes).toString("base64");
  const lines = base64.match(/.{1,64}/gu)?.join("\n") ?? base64;
  return `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----`;
};

const fromBase64Url = (value: string): Buffer =>
  Buffer.from(value.replaceAll("-", "+").replaceAll("_", "/"), "base64");

describe("GitHub cryptography", () => {
  it.effect("creates a GitHub App JWT with bounded claims and a valid signature", () =>
    Effect.gen(function* () {
      const keys = yield* Effect.promise(() =>
        crypto.subtle.generateKey(
          {
            hash: "SHA-256",
            modulusLength: 2048,
            name: "RSASSA-PKCS1-v1_5",
            publicExponent: new Uint8Array([1, 0, 1]),
          },
          true,
          ["sign", "verify"],
        ),
      );
      const keyPair = keys as CryptoKeyPair;
      const privateKey = (yield* Effect.promise(() =>
        crypto.subtle.exportKey("pkcs8", keyPair.privateKey),
      )) as ArrayBuffer;
      const now = 1_785_491_600;
      const jwt = yield* createGitHubAppJwt(toPem(privateKey), now, "4444665");
      const [encodedHeader, encodedPayload, encodedSignature] = jwt.split(".");
      const header = JSON.parse(fromBase64Url(encodedHeader ?? "").toString("utf8"));
      const payload = JSON.parse(fromBase64Url(encodedPayload ?? "").toString("utf8"));
      const valid = yield* Effect.promise(() =>
        crypto.subtle.verify(
          "RSASSA-PKCS1-v1_5",
          keyPair.publicKey,
          fromBase64Url(encodedSignature ?? ""),
          new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`),
        ),
      );

      assert.deepStrictEqual(header, { alg: "RS256", typ: "JWT" });
      assert.deepStrictEqual(payload, {
        exp: now + GITHUB_APP_JWT_LIFETIME_SECONDS,
        iat: now - GITHUB_APP_JWT_CLOCK_SKEW_SECONDS,
        iss: "4444665",
      });
      assert.isTrue(valid);
    }),
  );

  it.effect("accepts GitHub's standard PKCS1 RSA private key", () =>
    Effect.gen(function* () {
      const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
      const privateKey = keys.privateKey.export({ format: "pem", type: "pkcs1" }).toString();
      const jwt = yield* createGitHubAppJwt(privateKey, 1_000, "4444665");
      const [header, payload, signature] = jwt.split(".");

      assert.isTrue(
        verifySignature(
          "RSA-SHA256",
          Buffer.from(`${header}.${payload}`),
          keys.publicKey,
          fromBase64Url(signature ?? ""),
        ),
      );
    }),
  );

  it.effect("rejects a malformed private key", () =>
    Effect.gen(function* () {
      const error = yield* createGitHubAppJwt(
        "-----BEGIN RSA PRIVATE KEY-----\ninvalid\n-----END RSA PRIVATE KEY-----",
        1_000,
      ).pipe(Effect.flip);

      assert.instanceOf(error, GitHubCredentialError);
    }),
  );

  it.effect("verifies the raw webhook body and rejects tampering", () =>
    Effect.gen(function* () {
      const secret = "webhook-secret";
      const body = new TextEncoder().encode('{"action":"created"}');
      const key = yield* Effect.promise(() =>
        crypto.subtle.importKey(
          "raw",
          new TextEncoder().encode(secret),
          { hash: "SHA-256", name: "HMAC" },
          false,
          ["sign"],
        ),
      );
      const signature = yield* Effect.promise(() => crypto.subtle.sign("HMAC", key, body));
      const header = `sha256=${Buffer.from(signature).toString("hex")}`;

      yield* verifyGitHubWebhookSignature(secret, body, header);
      const error = yield* verifyGitHubWebhookSignature(
        secret,
        new TextEncoder().encode('{"action":"deleted"}'),
        header,
      ).pipe(Effect.flip);

      assert.instanceOf(error, GitHubWebhookVerificationError);
      assert.strictEqual(error.message, "Invalid GitHub webhook signature");
    }),
  );
});
