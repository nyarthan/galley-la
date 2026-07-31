# Galley-La

Galley-La schedules and isolates self-hosted Renovate work for repositories connected through a GitHub App.

## Language

**Enabled Repository**:
A non-archived GitHub repository included in an active Galley-La GitHub App installation. Adding a repository to the installation enables it automatically; removing it or suspending/removing the installation disables it.
_Avoid_: Project, target

**Repository Run**:
One requested Renovate outcome for one Enabled Repository, including any retries needed to reach that outcome.
_Avoid_: Job, execution

**Run Attempt**:
One isolated container invocation belonging to a Repository Run. A retry is a new Run Attempt, not a new Repository Run.
_Avoid_: Run, job

**Container Class**:
The resource limit assigned to a Run Attempt: normal or heavy.
_Avoid_: Size, tier

**Cache Snapshot**:
A disposable performance aid retained between Run Attempts for one Enabled Repository. Its absence or corruption must not prevent a run.
_Avoid_: State, volume

**Failure Category**:
The operational reason a Run Attempt did not succeed, independent of low-level error details.
_Avoid_: Error code, status
