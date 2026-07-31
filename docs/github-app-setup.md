# GitHub App setup

Galley-La uses GitHub App `4444665` (`galley-la-shipwright`). Credentials must never be committed or pasted into issues, logs, or chat.

## Webhook ingress

Configure the App with:

- **Webhook URL:** `https://galley-la-hooks.morgenstern.space/github`
- **Webhook active:** enabled
- **Webhook secret:** a new random value with at least 256 bits of entropy
- **Content type:** `application/json`

The deployment command reads the same secret from `GITHUB_WEBHOOK_SECRET` and binds it to the ingress Worker as encrypted secret text. The public hostname exposes no operator routes and accepts a delivery only after verifying `X-Hub-Signature-256` over the unmodified request body.

Generate a suitable secret locally, then configure the same value in GitHub and in the deployment environment:

```sh
openssl rand -hex 32
export GITHUB_WEBHOOK_SECRET='<generated value>'
```

Do not place the value in a tracked file or shell history. `.env`, `.env.*`, and `.secrets/` are ignored as a second line of defense.

## Private key

Generate and download a private key from the App settings. Keep the PEM outside the repository or under ignored `.secrets/`. The Worker will receive it through a Cloudflare secret binding; containers will receive only short-lived repository-scoped installation tokens.

Repository permissions and subscribed events are defined alongside the GitHub reconciliation implementation so deployment tests can enforce that the configured App grants no broader access than the runtime uses.
