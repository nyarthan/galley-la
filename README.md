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

[Alchemy](https://alchemy.run/cloudflare/) is the source of truth for Cloudflare infrastructure. The stack currently declares the API Worker, its D1 control-plane database, its R2 storage bucket, and the scale-to-zero Renovate Container hosted by a repository Sandbox Durable Object.

```sh
pnpm plan
pnpm deploy
pnpm destroy
```

After deployment, the `apiUrl` stack output exposes the liveness endpoint:

```sh
curl "$API_URL/health"
```

## Renovate runtime

The runtime image keeps the official Renovate distribution intact and adds Cloudflare's Sandbox supervisor. Both upstream images are pinned by version and digest.

With a Docker-compatible daemon running, build the Linux image and exercise the supervisor's health and command APIs locally:

```sh
pnpm runtime:smoke
```

The runtime uses `/workspace/cache` for data that can later be persisted with Sandbox backups. Container worktrees remain disposable.
