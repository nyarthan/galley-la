# Separate public GitHub webhook ingress

GitHub webhooks enter through `galley-la-hooks.morgenstern.space`, while operator APIs remain on the Cloudflare Access-protected `galley-la.morgenstern.space`. A separate Worker will expose only the HMAC-verified webhook endpoint and hand accepted deliveries to durable internal processing; this avoids either bypassing Access on operator routes or requiring GitHub to support Cloudflare Access credentials.
