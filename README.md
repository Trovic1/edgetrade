# Edge

A trading desk in your pocket: forex news on a departures board, safety-checked new memecoins, your journal stats and a lot-size calculator, with push alerts. Sign in with a passkey, no password.

**Live:** [edgetrade-zeta.vercel.app](https://edgetrade-zeta.vercel.app)

![Vercel](https://img.shields.io/badge/deployed%20on-Vercel-000?logo=vercel)
![Node](https://img.shields.io/badge/node-%3E%3D20-3c873a?logo=node.js&logoColor=white)
![PWA](https://img.shields.io/badge/installable-PWA-d9a441)
![License](https://img.shields.io/badge/license-MIT-blue)

![News board](docs/desktop-news.png)

| Journal | Risk | Phone |
|---|---|---|
| ![Journal](docs/desktop-journal.png) | ![Risk](docs/desktop-risk.png) | ![Phone](docs/phone-news.png) |

## What it does

- **News.** High and medium impact releases for USD, GBP, JPY, AUD and EUR from Forex Factory, tagged with the pairs they move (XAUUSD, GBPUSD, GBPJPY, AUDUSD, EURAUD). The next high-impact release flips onto a split-flap board with a live countdown. Digests go out at 07:00, 13:00 and 21:00, plus a warning 15 minutes before each high-impact release.
- **Coins.** New Solana and Ethereum tokens from DexScreener, filtered on liquidity, age, volume and buys, then checked with RugCheck (Solana) or GoPlus (Ethereum). Honeypots, frozen mints and high taxes are dropped. Each one that passes is pushed the moment it does.
- **Journal.** Syncs a public Notion trading journal every 30 minutes: net PnL, win rate, the cost of FOMO trades and every loss that broke the risk rule, on a running PnL chart.
- **Risk.** Lot size from balance, risk % and stop distance, with the stop and the 1:2 target drawn to scale and a pre-trade checklist.

Everyone has their own account: their pairs, coin filters, alerts and Notion journal. Accounts use passkeys (fingerprint, face or screen lock), so there are no passwords to store or leak. Times follow the device's time zone and the account currency follows its region; both can be changed in the app.

## Stack

Plain HTML, CSS and JavaScript, no build step. One Vercel function (`api/main.js` → `lib/core.js`) serves the API and runs the scheduled tick. Passkeys use SimpleWebAuthn; sessions are signed cookies. State lives in Upstash Redis. Push uses the Web Push protocol (`web-push`).

## Run it locally

```bash
npm install
npm run mock     # sample data, no network needed
npm run dev      # live feeds
```

Open http://localhost:3000.

## Deploy

1. Import the repo on Vercel.
2. Connect an Upstash Redis store (adds `KV_REST_API_URL` and `KV_REST_API_TOKEN`).
3. Set `CRON_SECRET` and `VAPID_SUBJECT` (`mailto:you@example.com`).
4. Point an external scheduler (for example cron-job.org) at `/api/tick?key=<CRON_SECRET>` every minute. The Vercel cron jobs in `vercel.json` only cover the three daily digests on the free plan.

Optional settings: `SESSION_SECRET` (generated and stored if unset), `DIGEST_TIMES`, `CURRENCIES`, `IMPACTS`, `HEADS_UP_MINUTES`, `CHAINS`, `TELEGRAM_BOT_TOKEN`.

## License

MIT
