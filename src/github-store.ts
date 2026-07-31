import type * as Cloudflare from "alchemy/Cloudflare";
import * as Effect from "effect/Effect";
import type { GitHubInstallation, GitHubRepository } from "./github-api.ts";

export const makeGitHubReconciliationStore = (database: Cloudflare.D1.QueryDatabaseClient) => ({
  deactivateInstallation: (installationId: number, deletedAt: string) =>
    database
      .batch([
        database
          .prepare(
            `UPDATE github_installations
             SET status = 'deleted', deleted_at = ?, updated_at = ?
             WHERE github_installation_id = ?`,
          )
          .bind(deletedAt, deletedAt, installationId),
        database
          .prepare(
            `UPDATE repositories
             SET enabled = 0, removed_at = ?, updated_at = ?
             WHERE github_installation_id = ?`,
          )
          .bind(deletedAt, deletedAt, installationId),
      ])
      .pipe(Effect.asVoid),

  replaceInstallation: (
    installation: GitHubInstallation,
    repositories: readonly GitHubRepository[],
    reconciledAt: string,
  ) => {
    const active = installation.suspendedAt === null;
    const statements = [
      database
        .prepare(
          `INSERT INTO github_installations
            (github_installation_id, github_account_id, account_login,
             account_type, repository_selection, status, permissions_json,
             events_json, installed_at, suspended_at, last_reconciled_at,
             updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (github_installation_id) DO UPDATE SET
             github_account_id = excluded.github_account_id,
             account_login = excluded.account_login,
             account_type = excluded.account_type,
             repository_selection = excluded.repository_selection,
             status = excluded.status,
             permissions_json = excluded.permissions_json,
             events_json = excluded.events_json,
             suspended_at = excluded.suspended_at,
             deleted_at = NULL,
             last_reconciled_at = excluded.last_reconciled_at,
             updated_at = excluded.updated_at`,
        )
        .bind(
          installation.id,
          installation.accountId,
          installation.accountLogin,
          installation.accountType,
          installation.repositorySelection,
          active ? "active" : "suspended",
          JSON.stringify(installation.permissions),
          JSON.stringify(installation.events),
          installation.createdAt,
          installation.suspendedAt,
          reconciledAt,
          reconciledAt,
        ),
      database
        .prepare(
          `UPDATE repositories
           SET enabled = 0, removed_at = ?, updated_at = ?
           WHERE github_installation_id = ?`,
        )
        .bind(reconciledAt, reconciledAt, installation.id),
      ...repositories.map((repository) =>
        database
          .prepare(
            `INSERT INTO repositories
              (github_repository_id, github_installation_id, owner, name,
               enabled, full_name, default_branch, is_private, is_archived,
               removed_at, next_run_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)
             ON CONFLICT (github_repository_id) DO UPDATE SET
               github_installation_id = excluded.github_installation_id,
               owner = excluded.owner,
               name = excluded.name,
               enabled = excluded.enabled,
               full_name = excluded.full_name,
               default_branch = excluded.default_branch,
               is_private = excluded.is_private,
               is_archived = excluded.is_archived,
               removed_at = NULL,
               updated_at = excluded.updated_at`,
          )
          .bind(
            repository.id,
            installation.id,
            repository.owner,
            repository.name,
            active && !repository.archived ? 1 : 0,
            repository.fullName,
            repository.defaultBranch,
            repository.private ? 1 : 0,
            repository.archived ? 1 : 0,
            new Date(
              Date.parse(reconciledAt) + (1 + (repository.id % 60)) * 60 * 1_000,
            ).toISOString(),
            reconciledAt,
          ),
      ),
    ];

    return database.batch(statements).pipe(Effect.asVoid);
  },
});
