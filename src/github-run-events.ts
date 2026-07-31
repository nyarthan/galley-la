export const GITHUB_RUN_ACCELERATION_DELAY_MS = 5 * 60 * 1_000;
export const DEPENDENCY_DASHBOARD_DISPATCH_DELAY_SECONDS = 60;

export interface DependencyDashboardRunTrigger {
  readonly deliveryId: string;
  readonly repositoryId: number;
}

export interface GitHubRunAcceleration {
  readonly mode: "cron" | "dependency-dashboard";
  readonly repositoryId: number;
}

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const repositoryIdentity = (
  payload: Record<string, unknown>,
): { readonly defaultBranch: string; readonly id: number } | undefined => {
  const repository = record(payload["repository"]);
  if (
    repository === undefined ||
    typeof repository["id"] !== "number" ||
    !Number.isSafeInteger(repository["id"]) ||
    typeof repository["default_branch"] !== "string"
  ) {
    return undefined;
  }
  return {
    defaultBranch: repository["default_branch"],
    id: repository["id"],
  };
};

export const githubRunAcceleration = (
  eventName: string,
  action: string | null,
  payload: unknown,
): GitHubRunAcceleration | undefined => {
  const source = record(payload);
  if (source === undefined) return undefined;
  const repository = repositoryIdentity(source);
  if (repository === undefined) return undefined;

  if (eventName === "push" && source["ref"] === `refs/heads/${repository.defaultBranch}`) {
    return { mode: "cron", repositoryId: repository.id };
  }

  if (eventName === "pull_request" && action === "closed") {
    const pullRequest = record(source["pull_request"]);
    const base = record(pullRequest?.["base"]);
    if (pullRequest?.["merged"] === true && base?.["ref"] === repository.defaultBranch) {
      return { mode: "cron", repositoryId: repository.id };
    }
  }

  if (eventName === "issues" && action === "edited") {
    const issue = record(source["issue"]);
    if (issue?.["title"] === "Dependency Dashboard") {
      return {
        mode: "dependency-dashboard",
        repositoryId: repository.id,
      };
    }
  }

  return undefined;
};
