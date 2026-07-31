import * as Data from "effect/Data";
import * as Effect from "effect/Effect";

export const GITHUB_APP_ID = "4444665";
export const GITHUB_APP_JWT_LIFETIME_SECONDS = 9 * 60;
export const GITHUB_APP_JWT_CLOCK_SKEW_SECONDS = 60;

export class GitHubCredentialError extends Data.TaggedError("GitHubCredentialError")<{
  readonly message: string;
}> {}

export class GitHubWebhookVerificationError extends Data.TaggedError(
  "GitHubWebhookVerificationError",
)<{
  readonly message: string;
}> {}

const textEncoder = new TextEncoder();

const bytesFromBase64 = (value: string): Uint8Array => {
  const binary = atob(value);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
};

const base64Url = (bytes: Uint8Array): string => {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
};

const encodeJson = (value: unknown): string => base64Url(textEncoder.encode(JSON.stringify(value)));

const derLength = (length: number): Uint8Array => {
  if (length < 0x80) return Uint8Array.of(length);
  const bytes: number[] = [];
  for (let value = length; value > 0; value >>>= 8) bytes.unshift(value & 0xff);
  return Uint8Array.of(0x80 | bytes.length, ...bytes);
};

const derValue = (tag: number, content: Uint8Array): Uint8Array =>
  Uint8Array.of(tag, ...derLength(content.length), ...content);

const pkcs1ToPkcs8 = (privateKey: Uint8Array): Uint8Array => {
  const version = Uint8Array.of(0x02, 0x01, 0x00);
  const rsaAlgorithmIdentifier = Uint8Array.of(
    0x30,
    0x0d,
    0x06,
    0x09,
    0x2a,
    0x86,
    0x48,
    0x86,
    0xf7,
    0x0d,
    0x01,
    0x01,
    0x01,
    0x05,
    0x00,
  );
  return derValue(
    0x30,
    Uint8Array.of(...version, ...rsaAlgorithmIdentifier, ...derValue(0x04, privateKey)),
  );
};

const decodePrivateKey = (privateKeyPem: string): Uint8Array => {
  const match = privateKeyPem
    .trim()
    .match(
      /^-----BEGIN (RSA )?PRIVATE KEY-----\s+([A-Za-z0-9+/=\s]+?)\s+-----END (?:RSA )?PRIVATE KEY-----$/u,
    );
  if (!match?.[2]) {
    throw new GitHubCredentialError({
      message: "GitHub App private key must be an unencrypted RSA PEM",
    });
  }

  try {
    const decoded = bytesFromBase64(match[2].replaceAll(/\s/gu, ""));
    return match[1] === "RSA " ? pkcs1ToPkcs8(decoded) : decoded;
  } catch {
    throw new GitHubCredentialError({
      message: "GitHub App private key contains invalid base64",
    });
  }
};

export const createGitHubAppJwt = (
  privateKeyPem: string,
  nowEpochSeconds: number,
  appId = GITHUB_APP_ID,
): Effect.Effect<string, GitHubCredentialError> =>
  Effect.tryPromise({
    try: async () => {
      const issuedAt = Math.floor(nowEpochSeconds) - GITHUB_APP_JWT_CLOCK_SKEW_SECONDS;
      const expiresAt = Math.floor(nowEpochSeconds) + GITHUB_APP_JWT_LIFETIME_SECONDS;
      const header = encodeJson({ alg: "RS256", typ: "JWT" });
      const payload = encodeJson({ exp: expiresAt, iat: issuedAt, iss: appId });
      const signingInput = `${header}.${payload}`;
      const key = await crypto.subtle.importKey(
        "pkcs8",
        decodePrivateKey(privateKeyPem),
        { hash: "SHA-256", name: "RSASSA-PKCS1-v1_5" },
        false,
        ["sign"],
      );
      const signature = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        key,
        textEncoder.encode(signingInput),
      );
      return `${signingInput}.${base64Url(new Uint8Array(signature))}`;
    },
    catch: (cause) =>
      cause instanceof GitHubCredentialError
        ? cause
        : new GitHubCredentialError({
            message: `Could not sign GitHub App JWT: ${String(cause)}`,
          }),
  });

const bytesFromHex = (value: string): Uint8Array | undefined => {
  if (value.length % 2 !== 0 || !/^[0-9a-f]+$/iu.test(value)) return undefined;
  return Uint8Array.from({ length: value.length / 2 }, (_, index) =>
    Number.parseInt(value.slice(index * 2, index * 2 + 2), 16),
  );
};

export const verifyGitHubWebhookSignature = (
  secret: string,
  body: Uint8Array,
  signatureHeader: string | null,
): Effect.Effect<void, GitHubWebhookVerificationError> =>
  Effect.tryPromise({
    try: async () => {
      if (!signatureHeader?.startsWith("sha256=")) {
        throw new GitHubWebhookVerificationError({
          message: "Missing GitHub sha256 signature",
        });
      }
      const signature = bytesFromHex(signatureHeader.slice("sha256=".length));
      if (!signature || signature.length !== 32) {
        throw new GitHubWebhookVerificationError({
          message: "Malformed GitHub sha256 signature",
        });
      }
      const key = await crypto.subtle.importKey(
        "raw",
        textEncoder.encode(secret),
        { hash: "SHA-256", name: "HMAC" },
        false,
        ["verify"],
      );
      const valid = await crypto.subtle.verify("HMAC", key, signature, body);
      if (!valid) {
        throw new GitHubWebhookVerificationError({
          message: "Invalid GitHub webhook signature",
        });
      }
    },
    catch: (cause) =>
      cause instanceof GitHubWebhookVerificationError
        ? cause
        : new GitHubWebhookVerificationError({
            message: `Could not verify GitHub webhook signature: ${String(cause)}`,
          }),
  });
