# JOLLY ROGER Monitor - Production Final

Cloudflare Worker production build.

## Monitoring
- Ruby full recovery
- Construction completion
- Gold collection becomes available
- Raid event starts
- Raid monster appears

## Reliability hardening
- Raid event page parse/fetch failure is non-fatal. Other monitors continue, and the last known raid event state is preserved.
- Pushover notifications use a Durable Object pending outbox. Failed sends remain pending and retry on the next Cron run.
- Cookie jar and monitor state remain persisted in Durable Object storage.
- Cron heartbeat is retained internally for operational diagnostics, but public diagnostic endpoints have been removed.

## Public endpoint
- `/health` only

## Cloudflare secrets
Keep these configured as Runtime Secrets:
- `JOLLY_ID`
- `JOLLY_PASSWORD`
- `PUSHOVER_APP_TOKEN`
- `PUSHOVER_USER_KEY`

## Cron
`wrangler.jsonc` contains `* * * * *` (every minute).

Deploy by replacing the repository files and committing to `main`. Cloudflare Git integration will run `npx wrangler deploy`.
