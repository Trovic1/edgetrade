# Edge

Installable web app (PWA) for forex news, memecoin alerts, journal stats and a risk calculator, with push notifications. Runs on Vercel.

## How it runs
- `public/`: the app (installable, works offline, shows push notifications)
- `api/main.js` → `lib/core.js`: every `/api/*` route
- `/api/tick`: refreshes news (hourly), syncs the Notion journal (every 30 min), scans DexScreener for new Solana/ETH coins, and sends due notifications. It needs to be called **every minute** by an external pinger (cron-job.org), because Vercel's free plan only runs its own cron jobs about once a day. The 3 Vercel crons in `vercel.json` are a fallback for the daily digests.
- State lives in Upstash Redis (Vercel Marketplace, free tier).

## Environment variables
| Name | Notes |
|---|---|
| `APP_PASSCODE` | Required. Asked once on each device. |
| `CRON_SECRET` | Required. The pinger calls `/api/tick?key=<CRON_SECRET>`; Vercel crons send it automatically. |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | Added automatically when Upstash Redis is connected. |
| `VAPID_SUBJECT` | `mailto:` address for push. Push keys are generated once and kept in Redis. |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | Optional Telegram backup for every alert. |
| `TIMEZONE`, `DIGEST_TIMES`, `CURRENCIES`, `IMPACTS`, `HEADS_UP_MINUTES`, `CHAINS` | Defaults: Africa/Lagos, 07:00,13:00,21:00, USD,GBP,JPY,AUD,EUR, High,Medium, 15, solana,ethereum |

## Local
`npm install` then `npm run mock` (fake data) or `npm run dev`.

## Known limits
- Investing.com is not a source (no public API). Forex Factory covers the same events.
- Coins appear once they have a DexScreener page and trading, not at the launch second. Early celebrity launches need the X feed (next phase).
- The Notion sync uses Notion's unofficial public-page API; if it fails, the last good copy stays.
