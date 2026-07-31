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

[Alchemy](https://alchemy.run/cloudflare/) is the source of truth for Cloudflare infrastructure. The initial stack declares the R2 storage bucket only.

```sh
pnpm plan
pnpm deploy
pnpm destroy
```
