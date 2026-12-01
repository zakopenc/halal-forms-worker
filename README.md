# halal-forms-worker

Cloudflare Worker that receives form submissions from the Halal Guides sites
(`/api/submit`) and delivers them by email, storing each submission in KV.

## Endpoints

- `POST /api/submit` — place suggestions, corrections, claims. Returns
  `{ok, id, delivered, delivery[]}`.
- `GET /api/claims?key=…` — pending listing claims as JSON. The key is stored in
  KV under `admin:key`.

## Storage

- `sub:<uuid>` — full submission record, 90-day TTL.
- `claim:<uuid>` — listing claims, no expiry (an owner's request is a fact about
  the listing, not a support email).

## Deploy

    node --check worker.js
    npx wrangler deploy
