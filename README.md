# Galley-La

Self-hosted Renovate orchestration on Cloudflare.

## Prerequisites

- [mise](https://mise.jdx.dev/)
- a Cloudflare account for deployment

## Setup

```sh
mise install
pnpm install
pnpm check
```

## Infrastructure

[Alchemy](https://alchemy.run/cloudflare/) is the source of truth for Cloudflare infrastructure. The stack currently declares the API Worker, its D1 control-plane database, its R2 storage bucket, the repository probe Workflow, and the scale-to-zero Renovate Container hosted by a repository Sandbox Durable Object. Cloudflare Access protects the custom Worker hostname and only permits the configured operator identity.

```sh
pnpm plan
pnpm deploy
pnpm destroy
```

The Worker is available only at `https://galley-la.morgenstern.space`; its `workers.dev` and preview URLs are disabled to prevent bypassing Cloudflare Access. After authenticating as the configured operator, the API exposes:

- `GET /health`
- `POST /platform/probes` with `{ "repositoryId": "<stable-id>" }`
- `GET /platform/probes/<workflow-instance-id>`
- `POST /platform/cache-probes` and `GET /platform/cache-probes/<workflow-instance-id>`
- `POST /platform/timeout-probes` and `GET /platform/timeout-probes/<workflow-instance-id>`
- `GET /repositories`
- `POST /repositories/<github-repository-id>/runs`
- `GET /runs/<run-id>`
- `GET /runs/<run-id>/logs`
- `POST /runs/<run-id>/cancel`

The repository and run endpoints are the Access-protected operator API. Installed, non-archived repositories are enabled automatically. A manual run mints a repository-restricted GitHub installation token, executes Renovate, and persists its lifecycle in D1 plus logs and cache data in R2.

The probe endpoints treat `repositoryId` as the stable name of an isolated Sandbox Durable Object. They expose only fixed platform tests for `renovate --version`, bounded cache backup/restore, and timeout termination; they do not accept repository URLs, arbitrary commands, or credentials.

## Renovate runtime

The runtime image keeps the official Renovate distribution intact and adds Cloudflare's Sandbox supervisor. Both upstream images are pinned by version and digest.

With a Docker-compatible daemon running, build the Linux image and exercise the supervisor's health and command APIs locally:

```sh
pnpm runtime:smoke
```

The runtime uses `/workspace/cache` for data that can later be persisted with Sandbox backups. Container worktrees remain disposable.
