# JOLLY ROGER Monitor

Cloudflare Worker + Durable Object + Cron + Pushover.

## Runtime Secrets

Configure these as Cloudflare **Runtime variables and secrets** (Secret):

- `JOLLY_ID`
- `JOLLY_PASSWORD`
- `PUSHOVER_APP_TOKEN`
- `PUSHOVER_USER_KEY`

Do not place secret values in this repository.

## Monitoring

Cron runs every minute and checks the authenticated JOLLY ROGER Ajax response.

Notifications currently enabled:

- Ruby becomes full (`full_recovery_date` becomes empty)
- Collection becomes available (`gold_collect >= 1`)
- A previously active construction disappears from the active build IDs

Raid state (`raid_monster_flg`) is retained for later live-event verification; automatic raid notification should remain disabled until validated during an active raid event.

## Public endpoint

- `/health` only

Test/debug notification endpoints have been removed for production use.

## Deployment

Production branch: `main`

Cloudflare build/deploy command:

`npx wrangler deploy`


## Raid notifications

Raid notification is enabled using `raid_monster_flg`.

A notification is sent only when the state changes from `false` to `true`.

Message:

`⚔️ レイドモンスターが出現しました`

This prevents duplicate notifications on every Cron run.


## Raid monitoring correction

Two raid signals are monitored separately:

- Raid event active: `data-raid_event_start_flg` from the authenticated main page
- Raid monster present: `raid_monster_flg` from the Ajax response

Notifications are transition-based. On migration from an older saved state,
if the event or monster is already active, one initial notification is sent.


## Temporary diagnostics

Temporary public diagnostic endpoints are enabled in this build:

- `/diagnose`
  - checks Cron heartbeat, Durable Object, stored cookie, Ajax, login retry,
    raid-event page parsing, and presence of Pushover bindings
  - does not expose secret values
  - does not send a notification
- `/diagnose-notification`
  - sends one Pushover test notification

The scheduled handler now stores `cronHeartbeat` in the Durable Object on every run,
including the last error message when monitoring fails.

Remove both diagnostic endpoints after troubleshooting.

## 追加診断: /diagnose-run

`https://jolly-monitor.wakui-keisuke.workers.dev/diagnose-run`

Cron の `scheduled()` と同じ `runScheduledMonitor(env)` を、HTTPアクセスから1回だけ直接実行します。
これにより、監視処理本体が正常か、Cloudflare Cron の発火だけが問題かを切り分けられます。

実行後は `/diagnose` を開き、`cronHeartbeat` が `null` から時刻入りオブジェクトへ変わることを確認してください。
