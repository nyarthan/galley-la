import * as Effect from "effect/Effect";

export const REPOSITORY_DISPATCH_LIMIT = 1;
export const REPOSITORY_DISPATCH_CRON = "*/15 * * * *";

export interface ScheduledRepositoryRun {
  readonly githubRepositoryId: number;
  readonly runId: string;
}

export interface RepositoryScheduleStore<R> {
  readonly claimDue: (
    scheduledTime: number,
    limit: number,
  ) => Effect.Effect<readonly ScheduledRepositoryRun[], unknown, R>;
  readonly failDispatch: (runId: string, finishedAt: string) => Effect.Effect<unknown, unknown, R>;
}

export interface RepositoryRunDispatcher<R> {
  readonly start: (runId: string) => Effect.Effect<unknown, unknown, R>;
}

export const dispatchScheduledRepositoryRuns = <StoreR, DispatcherR>(
  scheduledTime: number,
  store: RepositoryScheduleStore<StoreR>,
  dispatcher: RepositoryRunDispatcher<DispatcherR>,
): Effect.Effect<void, unknown, StoreR | DispatcherR> =>
  Effect.gen(function* () {
    const runs = yield* store.claimDue(scheduledTime, REPOSITORY_DISPATCH_LIMIT);
    yield* Effect.forEach(
      runs,
      (run) =>
        Effect.exit(dispatcher.start(run.runId)).pipe(
          Effect.flatMap((exit) =>
            exit._tag === "Success"
              ? Effect.void
              : store
                  .failDispatch(run.runId, new Date(scheduledTime).toISOString())
                  .pipe(Effect.asVoid),
          ),
        ),
      { discard: true },
    );
  });
