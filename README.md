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

[Alchemy](https://alchemy.run/cloudflare/) is the source of truth for Cloudflare infrastructure. The stack currently declares the API Worker, its D1 control-plane database, and its R2 storage bucket.

```sh
pnpm plan
pnpm deploy
pnpm destroy
```

After deployment, the `apiUrl` stack output exposes the liveness endpoint:

```sh
curl "$API_URL/health"
```
