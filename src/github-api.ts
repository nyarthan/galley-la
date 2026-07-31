import * as Clock from "effect/Clock";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { createGitHubAppJwt } from "./github-crypto.ts";

export class GitHubApiError extends Data.TaggedError("GitHubApiError")<{
  readonly message: string;
  readonly status: number | undefined;
}> {}

export interface GitHubApiRequest {
  readonly authorization: string;
  readonly body?: unknown;
  readonly method: "GET" | "POST";
  readonly path: string;
}

export interface GitHubApiResponse {
  readonly body: unknown;
  readonly status: number;
}

export type GitHubApiTransport<E, R> = (
  request: GitHubApiRequest,
) => Effect.Effect<GitHubApiResponse, E, R>;

export interface GitHubInstallation {
  readonly accountId: number;
  readonly accountLogin: string;
  readonly accountType: "Organization" | "User";
  readonly createdAt: string;
  readonly events: readonly string[];
  readonly id: number;
  readonly permissions: Readonly<Record<string, string>>;
  readonly repositorySelection: "all" | "selected";
  readonly suspendedAt: string | null;
}

export interface GitHubInstallationToken {
  readonly expiresAt: string;
  readonly token: Redacted.Redacted<string>;
}

export interface GitHubRepository {
  readonly archived: boolean;
  readonly defaultBranch: string;
  readonly fullName: string;
  readonly id: number;
  readonly name: string;
  readonly owner: string;
  readonly private: boolean;
}

const object = (value: unknown, name: string): Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new GitHubApiError({ message: `Invalid GitHub ${name} response`, status: undefined });
  }
  return value as Record<string, unknown>;
};

const string = (value: unknown, name: string): string => {
  if (typeof value !== "string") {
    throw new GitHubApiError({ message: `Invalid GitHub ${name}`, status: undefined });
  }
  return value;
};

const number = (value: unknown, name: string): number => {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new GitHubApiError({ message: `Invalid GitHub ${name}`, status: undefined });
  }
  return value;
};

const parseInstallation = (value: unknown): GitHubInstallation => {
  const source = object(value, "installation");
  const account = object(source["account"], "installation account");
  const accountType = string(account["type"], "account type");
  const repositorySelection = string(source["repository_selection"], "repository selection");
  if (accountType !== "Organization" && accountType !== "User") {
    throw new GitHubApiError({ message: "Unsupported GitHub account type", status: undefined });
  }
  if (repositorySelection !== "all" && repositorySelection !== "selected") {
    throw new GitHubApiError({
      message: "Unsupported GitHub repository selection",
      status: undefined,
    });
  }
  const permissions = object(source["permissions"], "installation permissions");
  const events = source["events"];
  if (!Array.isArray(events) || !events.every((event) => typeof event === "string")) {
    throw new GitHubApiError({ message: "Invalid GitHub installation events", status: undefined });
  }
  return {
    accountId: number(account["id"], "account id"),
    accountLogin: string(account["login"], "account login"),
    accountType,
    createdAt: string(source["created_at"], "installation creation time"),
    events,
    id: number(source["id"], "installation id"),
    permissions: Object.fromEntries(
      Object.entries(permissions).map(([key, permission]) => [
        key,
        string(permission, `permission ${key}`),
      ]),
    ),
    repositorySelection,
    suspendedAt:
      source["suspended_at"] === null
        ? null
        : string(source["suspended_at"], "installation suspension time"),
  };
};

const parseRepository = (value: unknown): GitHubRepository => {
  const source = object(value, "repository");
  const owner = object(source["owner"], "repository owner");
  if (typeof source["private"] !== "boolean" || typeof source["archived"] !== "boolean") {
    throw new GitHubApiError({ message: "Invalid GitHub repository flags", status: undefined });
  }
  return {
    archived: source["archived"],
    defaultBranch: string(source["default_branch"], "default branch"),
    fullName: string(source["full_name"], "repository full name"),
    id: number(source["id"], "repository id"),
    name: string(source["name"], "repository name"),
    owner: string(owner["login"], "repository owner login"),
    private: source["private"],
  };
};

export const makeGitHubApi = <E, R>(transport: GitHubApiTransport<E, R>, privateKeyPem: string) => {
  const appRequest = (method: "GET" | "POST", path: string, body?: unknown) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const jwt = yield* createGitHubAppJwt(privateKeyPem, now / 1_000);
      const response = yield* transport({
        authorization: `Bearer ${jwt}`,
        body,
        method,
        path,
      });
      if (response.status < 200 || response.status >= 300) {
        return yield* new GitHubApiError({
          message: `GitHub API request failed: ${method} ${path}`,
          status: response.status,
        });
      }
      return response.body;
    });

  const installation = (installationId: number) =>
    appRequest("GET", `/app/installations/${installationId}`).pipe(
      Effect.flatMap((body) => Effect.try(() => parseInstallation(body))),
    );

  const installationToken = (installationId: number, repositoryIds?: readonly number[]) =>
    appRequest(
      "POST",
      `/app/installations/${installationId}/access_tokens`,
      repositoryIds === undefined ? {} : { repository_ids: repositoryIds },
    ).pipe(
      Effect.flatMap((body) =>
        Effect.try(() => {
          const source = object(body, "installation token");
          return {
            expiresAt: string(source["expires_at"], "installation token expiration"),
            token: Redacted.make(string(source["token"], "installation token")),
          } satisfies GitHubInstallationToken;
        }),
      ),
    );

  const repositories = (installationId: number) =>
    Effect.gen(function* () {
      const { token } = yield* installationToken(installationId);
      const result: GitHubRepository[] = [];
      for (let page = 1; ; page += 1) {
        const response = yield* transport({
          authorization: `Bearer ${Redacted.value(token)}`,
          method: "GET",
          path: `/installation/repositories?per_page=100&page=${page}`,
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* new GitHubApiError({
            message: "GitHub installation repository listing failed",
            status: response.status,
          });
        }
        const source = object(response.body, "installation repositories");
        const values = source["repositories"];
        if (!Array.isArray(values)) {
          return yield* new GitHubApiError({
            message: "Invalid GitHub installation repositories response",
            status: response.status,
          });
        }
        result.push(...values.map(parseRepository));
        if (values.length < 100) break;
      }
      return result;
    });

  const repositoryToken = (installationId: number, repositoryId: number) =>
    installationToken(installationId, [repositoryId]);

  return { installation, repositories, repositoryToken } as const;
};
