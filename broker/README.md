# OpenJam Broker

Cloudflare Worker + KV service mapping ephemeral 6-digit numeric room codes to `*.trycloudflare.com` tunnel URLs.

## Prerequisites

- [Cloudflare Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/) (`wrangler login`)
- A Cloudflare zone for `bkev.in` (matching `routes` in [wrangler.toml](wrangler.toml))

## Setup & Deploy

1. Install dependencies:

```bash
cd broker
npm install
```

2. Create the production KV namespace:

```bash
npx wrangler kv namespace create ROOMS_KV
```

3. Copy the returned `id` into `broker/wrangler.toml` under `[[kv_namespaces]]`:

```toml
[[kv_namespaces]]
binding = "ROOMS_KV"
id = "<your-kv-namespace-id>"
```

4. Typecheck and deploy:

```bash
npm run typecheck
npx wrangler deploy
```

## Local Development

```bash
npx wrangler dev --port 8787
```

Then point the Host CLI at the local broker:

```bash
openjam start --broker http://127.0.0.1:8787
```
