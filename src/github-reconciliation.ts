import * as Effect from "effect/Effect";
import type { GitHubInstallation, GitHubRepository } from "./github-api.ts";

export interface GitHubInstallationApi<E, R> {
  readonly installation: (installationId: number) => Effect.Effect<GitHubInstallation, E, R>;
  readonly repositories: (
    installationId: number,
  ) => Effect.Effect<readonly GitHubRepository[], E, R>;
}

export interface GitHubReconciliationStore<E, R> {
  readonly deactivateInstallation: (
    installationId: number,
    deletedAt: string,
  ) => Effect.Effect<void, E, R>;
  readonly replaceInstallation: (
    installation: GitHubInstallation,
    repositories: readonly GitHubRepository[],
    reconciledAt: string,
  ) => Effect.Effect<void, E, R>;
}

export const reconcileGitHubInstallation = <ApiE, ApiR, StoreE, StoreR>(
  installationId: number,
  api: GitHubInstallationApi<ApiE, ApiR>,
  store: GitHubReconciliationStore<StoreE, StoreR>,
  now: string,
): Effect.Effect<void, ApiE | StoreE, ApiR | StoreR> =>
  Effect.gen(function* () {
    const installation = yield* api.installation(installationId);
    const repositories = yield* api.repositories(installationId);
    yield* store.replaceInstallation(installation, repositories, now);
  });

export const shouldReconcileGitHubEvent = (eventName: string): boolean =>
  eventName === "installation" ||
  eventName === "installation_repositories" ||
  eventName === "installation_target" ||
  eventName === "repository";
