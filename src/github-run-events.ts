export const GITHUB_RUN_ACCELERATION_DELAY_MS = 5 * 60 * 1_000;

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

export const acceleratedRepositoryId = (
  eventName: string,
  action: string | null,
  payload: unknown,
): number | undefined => {
  const source = record(payload);
  if (source === undefined) return undefined;
  const repository = repositoryIdentity(source);
  if (repository === undefined) return undefined;

  if (eventName === "push" && source["ref"] === `refs/heads/${repository.defaultBranch}`) {
    return repository.id;
  }

  if (eventName === "pull_request" && action === "closed") {
    const pullRequest = record(source["pull_request"]);
    const base = record(pullRequest?.["base"]);
    if (pullRequest?.["merged"] === true && base?.["ref"] === repository.defaultBranch) {
      return repository.id;
    }
  }

  if (eventName === "issues" && action === "edited") {
    const issue = record(source["issue"]);
    if (issue?.["title"] === "Dependency Dashboard") return repository.id;
  }

  return undefined;
};
