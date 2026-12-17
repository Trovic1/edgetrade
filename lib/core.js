// Edge — core logic, shared by the Vercel function (api/main.js) and local dev (dev.js).
// Everything is stateless per request; state lives in Redis (Upstash) or, locally, a JSON file.
'use strict';
const fs = require('fs');
const path = require('path');
const webpush = require('web-push');

// ------------------------------------------------------------- config
const env = (k, d) => process.env[k] ?? d;
const list = (k, d) => env(k, d).split(',').map(s => s.trim()).filter(Boolean);

const CFG = {
  passcode: env('APP_PASSCODE', ''),
  cronSecret: env('CRON_SECRET', ''),
  tz: env('TIMEZONE', 'Africa/Lagos'),
  digestTimes: list('DIGEST_TIMES', '07:00,13:00,21:00'),   // last one = tomorrow preview
  currencies: list('CURRENCIES', 'USD,GBP,JPY,AUD,EUR'),
  impacts: list('IMPACTS', 'High,Medium'),
  headsUpMin: +env('HEADS_UP_MINUTES', 15),
  chains: list('CHAINS', 'solana,ethereum'),
  tgToken: env('TELEGRAM_BOT_TOKEN', ''),
  tgChats: list('TELEGRAM_CHAT_ID', ''),
  mock: env('MOCK', '') === '1',
  notion: {
    site: env('NOTION_SITE', 'https://wirehaired-scapula-016.notion.site'),
    collection: env('NOTION_COLLECTION_ID', '1ff15049-17d9-814d-af7a-000bd36b39f2'),
    view: env('NOTION_VIEW_ID', '1ff15049-17d9-81b2-9d18-000c2d13651c'),
  },
};
const ROOT = path.join(__dirname, '..');
const PAIRS = {
  USD: ['XAUUSD', 'GBPUSD', 'AUDUSD'], GBP: ['GBPUSD', 'GBPJPY'], JPY: ['GBPJPY'],
  AUD: ['AUDUSD', 'EURAUD'], EUR: ['EURAUD'],
};
const DEFAULT_STATE = () => ({
  subs: [], sent: [], coins: [], scanLog: [], seen: {}, journal: null, vapid: null,
  news: { at: 0, events: [], error: null },
  coinStatus: { at: 0, checked: 0, error: null },
  filters: { minLiquidity: 10000, maxAgeHours: 24, minVolumeH1: 5000, minBuysH1: 30, maxTaxPct: 10, allowRisk: 'medium' },
});

// ------------------------------------------------------------- storage: Upstash Redis REST, or a local file
const REDIS_URL = env('KV_REST_API_URL', env('UPSTASH_REDIS_REST_URL', ''));
const REDIS_TOKEN = env('KV_REST_API_TOKEN', env('UPSTASH_REDIS_REST_TOKEN', ''));
const KEY = 'edge:state';
// On Vercel without Redis, only /tmp is writable (and it's wiped often) — fine for a first look, not for real use.
const LOCAL_FILE = path.join(env('DATA_DIR', env('VERCEL', '') ? '/tmp/edge' : path.join(ROOT, 'data')), 'store.json');

async function redis(...cmd) {
  const r = await fetch(REDIS_URL, { method: 'POST', headers: { authorization: `Bearer ${REDIS_TOKEN}` }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error('redis: ' + j.error);
  return j.result;
}
const storage = REDIS_URL ? {
  kind: 'redis',
  load: async () => { const s = await redis('GET', KEY); return s ? JSON.parse(s) : null; },
  save: async st => redis('SET', KEY, JSON.stringify(st)),
  lock: async (name, sec) => (await redis('SET', `edge:lock:${name}`, '1', 'NX', 'EX', sec)) === 'OK',
  unlock: async name => redis('DEL', `edge:lock:${name}`),
} : {
  kind: 'file',
  load: async () => readJSON(LOCAL_FILE, null),
  save: async st => { fs.mkdirSync(path.dirname(LOCAL_FILE), { recursive: true }); fs.writeFileSync(LOCAL_FILE, JSON.stringify(st)); },
  lock: async () => true, unlock: async () => {},
};
function readJSON(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }

async function loadState() {
  const st = Object.assign(DEFAULT_STATE(), await storage.load() || {});
  st.filters = Object.assign(DEFAULT_STATE().filters, st.filters);
  return st;
}
async function saveState(st) {
  st.sent = st.sent.slice(-1000);
  st.coins = st.coins.slice(0, 150);
  const cutoff = Date.now() - 3 * 864e5;
  for (const [k, t] of Object.entries(st.seen)) if (t < cutoff) delete st.seen[k];
  await storage.save(st);
}

// ------------------------------------------------------------- push
function vapid(st) {
  if (env('VAPID_PUBLIC_KEY', '') && env('VAPID_PRIVATE_KEY', ''))
    return { publicKey: env('VAPID_PUBLIC_KEY'), privateKey: env('VAPID_PRIVATE_KEY') };
  if (!st.vapid) st.vapid = webpush.generateVAPIDKeys();   // kept in storage, so it survives deploys
  return st.vapid;
}
function setupPush(st) {
  const k = vapid(st);
  webpush.setVapidDetails(env('VAPID_SUBJECT', 'mailto:admin@example.com'), k.publicKey, k.privateKey);
}

// kind: 'digest' | 'headsup' | 'coin'
async function notify(st, kind, title, body, url = '/') {
  console.log(`[notify:${kind}] ${title} — ${body.split('\n')[0]}`);
  const payload = JSON.stringify({ title, body, url, tag: kind === 'coin' ? undefined : kind });
  const gone = new Set();
  await Promise.all(st.subs.map(async s => {
    if (s.prefs && s.prefs[kind] === false) return;
    try { await webpush.sendNotification(s.sub, payload, { TTL: 3600, urgency: 'high' }); }
    catch (e) {
      if (e.statusCode === 404 || e.statusCode === 410) gone.add(s.sub.endpoint);
      else console.error('[push]', e.statusCode || e.message);
    }
  }));
  if (gone.size) st.subs = st.subs.filter(s => !gone.has(s.sub.endpoint));
  if (CFG.tgToken) await Promise.all(CFG.tgChats.map(chat =>
    fetch(`https://api.telegram.org/bot${CFG.tgToken}/sendMessage`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: `${title}\n${body}`, disable_web_page_preview: true }),
    }).catch(e => console.error('[telegram]', e.message))));
}

// ------------------------------------------------------------- time (in CFG.tz)
const fmt = new Intl.DateTimeFormat('en-GB', { timeZone: CFG.tz, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hour12: false });
function local(ms) {
  const p = Object.fromEntries(fmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
}
const addDays = (date, n) => { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mins = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

// ------------------------------------------------------------- fetch helper
async function getJSON(url, mockFile, opts) {
  if (CFG.mock) return readJSON(path.join(ROOT, 'mock', mockFile), null);
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 edge-app' }, ...opts, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${new URL(url).host} -> ${r.status}`);
  return r.json();
}

// ------------------------------------------------------------- forex news
async function refreshNews(st) {
  try {
    const raw = await getJSON('https://nfs.faireconomy.media/ff_calendar_thisweek.json', 'calendar.json');
    const events = (raw || [])
      .filter(e => CFG.impacts.includes(e.impact) && CFG.currencies.includes(e.country))
      .map(e => {
        const ms = Date.parse(e.date), l = local(ms);
        return { id: `${e.date}|${e.country}|${e.title}`, title: e.title, cur: e.country, impact: e.impact, ms,
          date: l.date, time: l.time, forecast: e.forecast || '', previous: e.previous || '', pairs: PAIRS[e.country] || [] };
      })
      .filter(e => !isNaN(e.ms)).sort((a, b) => a.ms - b.ms);
    st.news = { at: Date.now(), events, error: null };
  } catch (e) {
    st.news.error = e.message; st.news.at = Date.now() - 50 * 60000;   // retry in ~10 min
    console.error('[news]', e.message);
  }
}

function digestText(events) {
  if (!events.length) return 'No high or medium impact news for your pairs.';
  const order = [...events].sort((a, b) => (a.impact === 'High' ? 0 : 1) - (b.impact === 'High' ? 0 : 1) || a.ms - b.ms);
  const lines = order.map(e => `${e.impact === 'High' ? 'HIGH' : 'MED '} ${e.time} ${e.cur} ${e.title}`);
  if (events.some(e => e.cur === 'USD' && e.impact === 'High')) lines.push('High-impact USD news: gold will move.');
  return lines.join('\n');
}

async function newsTick(st, now = Date.now()) {
  const l = local(now);
  for (const [i, slot] of CFG.digestTimes.entries()) {
    const key = `digest:${l.date}:${slot}`, late = mins(l.time) - mins(slot);
    // send within the hour after the slot (Vercel's own crons can run late), once per day
    if (late < 0 || late >= 60 || st.sent.includes(key)) continue;
    st.sent.push(key);
    const tomorrow = i === CFG.digestTimes.length - 1;
    const day = tomorrow ? addDays(l.date, 1) : l.date;
    const evs = st.news.events.filter(e => e.date === day && (tomorrow || e.ms >= now));
    const high = evs.filter(e => e.impact === 'High').length;
    await notify(st, 'digest', `${tomorrow ? 'Tomorrow' : 'Today'}: ${high} high, ${evs.length - high} medium`, digestText(evs), '/#news');
  }
  if (CFG.headsUpMin > 0) for (const e of st.news.events) {
    const lead = e.ms - now, key = `headsup:${e.id}`;
    if (e.impact !== 'High' || lead <= 0 || lead > CFG.headsUpMin * 60000 || st.sent.includes(key)) continue;
    st.sent.push(key);
    await notify(st, 'headsup', `${e.cur} ${e.title} in ${Math.max(1, Math.round(lead / 60000))} min`,
      `High impact at ${e.time}. Moves ${e.pairs.join(', ')}. Check open trades.`, '/#news');
  }
}

// ------------------------------------------------------------- memecoins
const RISK_RANK = { low: 0, medium: 1, unknown: 1, high: 2 };

async function safetyCheck(st, chain, addr) {
  const f = st.filters;
  if (chain === 'solana') {
    const r = await getJSON(`https://api.rugcheck.xyz/v1/tokens/${addr}/report/summary`, `rugcheck_${addr}.json`);
    if (!r) return { level: 'unknown', reasons: ['No safety report yet'] };
    const risks = r.risks || [];
    const danger = risks.filter(x => x.level === 'danger').map(x => x.name);
    const warn = risks.filter(x => x.level === 'warn').map(x => x.name);
    return { level: danger.length ? 'high' : warn.length ? 'medium' : 'low', reasons: [...danger, ...warn].slice(0, 4) };
  }
  if (chain === 'ethereum') {
    const r = await getJSON(`https://api.gopluslabs.io/api/v1/token_security/1?contract_addresses=${addr}`, `goplus_${addr}.json`);
    const t = r?.result?.[addr.toLowerCase()];
    if (!t) return { level: 'unknown', reasons: ['No safety report yet'] };
    const danger = [], warn = [];
    if (t.is_honeypot === '1') danger.push('Honeypot (you can’t sell)');
    if (t.cannot_sell_all === '1') danger.push('Can’t sell all');
    if (+t.sell_tax * 100 > f.maxTaxPct || +t.buy_tax * 100 > f.maxTaxPct)
      danger.push(`Tax ${Math.round(+t.buy_tax * 100)}% buy / ${Math.round(+t.sell_tax * 100)}% sell`);
    if (t.owner_change_balance === '1') danger.push('Owner can change balances');
    if (t.hidden_owner === '1') danger.push('Hidden owner');
    if (t.is_mintable === '1') warn.push('Mintable');
    if (t.transfer_pausable === '1') warn.push('Transfers can be paused');
    if (t.is_blacklisted === '1') warn.push('Has blacklist');
    if (t.is_open_source === '0') warn.push('Contract not verified');
    return { level: danger.length ? 'high' : warn.length ? 'medium' : 'low', reasons: [...danger, ...warn].slice(0, 4) };
  }
  return { level: 'unknown', reasons: [] };
}

const short = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n));

async function scanCoins(st) {
  try {
    const [profiles, boosts] = await Promise.all([
      getJSON('https://api.dexscreener.com/token-profiles/latest/v1', 'profiles.json').catch(() => []),
      getJSON('https://api.dexscreener.com/token-boosts/latest/v1', 'boosts.json').catch(() => []),
    ]);
    const fresh = {};
    for (const p of [...(profiles || []), ...(boosts || [])]) {
      if (!CFG.chains.includes(p.chainId) || !p.tokenAddress) continue;
      const key = `${p.chainId}:${p.tokenAddress}`;
      if (!st.seen[key]) fresh[key] = p;
    }
    const byChain = {};
    for (const p of Object.values(fresh)) (byChain[p.chainId] ||= []).push(p.tokenAddress);
    let checked = 0, passed = 0;
    for (const [chain, addrs] of Object.entries(byChain)) {
      for (let i = 0; i < addrs.length; i += 30) {
        const batch = addrs.slice(i, i + 30);
        const pairs = await getJSON(`https://api.dexscreener.com/tokens/v1/${chain}/${batch.join(',')}`, `pairs_${chain}.json`) || [];
        const tasks = [];
        for (const addr of batch) {
          const pair = pairs.filter(x => x.baseToken?.address?.toLowerCase() === addr.toLowerCase())
            .sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
          if (!pair) continue;                          // not trading yet; retry next tick
          st.seen[`${chain}:${addr}`] = Date.now(); checked++;
          tasks.push(evaluate(st, chain, addr, pair, fresh[`${chain}:${addr}`]).then(ok => { if (ok) passed++; }));
        }
        await Promise.all(tasks);
      }
    }
    const now = Date.now();
    st.scanLog = (st.scanLog || []).filter(x => now - x.at < 864e5);
    if (checked) st.scanLog.push({ at: now, checked, passed });
    st.coinStatus = { at: now, checked: (st.coinStatus.checked || 0) + checked, error: null };
  } catch (e) {
    st.coinStatus.error = e.message;
    console.error('[coins]', e.message);
  }
}

async function evaluate(st, chain, addr, pair, profile) {
  const f = st.filters;
  const liq = pair.liquidity?.usd || 0, vol = pair.volume?.h1 || 0;
  const buys = pair.txns?.h1?.buys || 0, sells = pair.txns?.h1?.sells || 0;
  const ageH = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 36e5 : 999;
  if (liq < f.minLiquidity || vol < f.minVolumeH1 || buys < f.minBuysH1 || ageH > f.maxAgeHours) return false;
  if (sells > buys * 1.5) return false;                       // heavy selling: people are dumping
  const safety = await safetyCheck(st, chain, addr).catch(() => ({ level: 'unknown', reasons: ['Safety check failed'] }));
  if (RISK_RANK[safety.level] > RISK_RANK[f.allowRisk]) return false;
  const coin = {
    id: `${chain}:${addr}`, chain, address: addr, at: Date.now(), name: pair.baseToken?.name, symbol: pair.baseToken?.symbol,
    priceUsd: +pair.priceUsd || null, liquidity: liq, volumeH1: vol, buysH1: buys, sellsH1: sells,
    changeH1: pair.priceChange?.h1 ?? null, marketCap: pair.marketCap || pair.fdv || null, ageHours: +ageH.toFixed(1),
    url: pair.url, icon: profile?.icon || pair.info?.imageUrl || null,
    links: (profile?.links || []).slice(0, 3).map(l => ({ label: l.label || l.type, url: l.url })),
    risk: safety.level, reasons: safety.reasons,
  };
  st.coins.unshift(coin);
  await notify(st, 'coin', `${coin.symbol} on ${chain === 'solana' ? 'SOL' : 'ETH'} · ${coin.risk} risk`,
    `Liq $${short(liq)} · Vol 1h $${short(vol)} · ${buys} buys / ${sells} sells · ${coin.ageHours}h old`, '/#coins');
  return true;
}

// ------------------------------------------------------------- journal (public Notion page)
async function syncJournal(st) {
  const N = CFG.notion;
  try {
    const body = { collection: { id: N.collection }, collectionView: { id: N.view },
      loader: { type: 'reducer', reducers: { r: { type: 'results', limit: 500 } }, searchQuery: '', userTimeZone: CFG.tz } };
    const q = CFG.mock ? readJSON(path.join(ROOT, 'mock', 'notion.json'), null)
      : await getJSON(`${N.site}/api/v3/queryCollection`, '', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const rm = q.recordMap, ids = q.result.reducerResults.r.blockIds;
    const val = x => x?.value?.value || x?.value;
    const schema = val(rm.collection[N.collection]).schema;
    const text = v => (v || []).map(s => (s[1] || []).find(a => a[0] === 'd')?.[1]?.start_date || s[0]).join('');
    const find = (...w) => Object.entries(schema).find(([, s]) => w.some(x => s.name.toLowerCase().includes(x)))?.[0];
    const col = { date: find('date'), pair: find('pair', 'asset', 'symbol'), side: find('position', 'direction', 'side'),
      setup: find('setup'), psych: find('psych', 'emotion'), outcome: find('outcome', 'result'),
      pnl: find('pnl', 'p&l', 'p/l', '%'), chart: find('chart', 'screenshot') };
    const trades = ids.map(id => {
      const p = val(rm.block[id])?.properties || {};
      const g = k => (col[k] ? text(p[col[k]]) : '');
      return { date: g('date'), pair: g('pair').toUpperCase(), side: g('side').toUpperCase(), setup: g('setup'),
        psychology: g('psych'), outcome: g('outcome').toUpperCase(), pnl: parseFloat(g('pnl')) || 0, chart: g('chart') };
    }).filter(t => t.date || t.pair).sort((a, b) => a.date.localeCompare(b.date));
    if (!trades.length) throw new Error('no trades found');
    // Notion stores a percent-formatted number as a fraction (-0.0364 means -3.64%)
    const fmt = col.pnl && schema[col.pnl].number_format;
    const asFraction = fmt ? /percent/.test(fmt) : Math.max(...trades.map(t => Math.abs(t.pnl))) < 0.2;
    if (asFraction) trades.forEach(t => { t.pnl = +(t.pnl * 100).toFixed(2); });
    st.journal = { at: Date.now(), source: 'notion', trades };
  } catch (e) {
    console.error('[journal]', e.message);
    if (!st.journal) st.journal = { at: Date.now(), source: 'bundled', trades: readJSON(path.join(ROOT, 'journal_seed.json'), []) };
    else st.journal.tried = Date.now();
  }
}

// ------------------------------------------------------------- tick: everything that runs on a schedule
async function tick(now = Date.now()) {
  if (!(await storage.lock('tick', 55))) return { skipped: 'another tick is running' };
  try {
    const st = await loadState();
    setupPush(st);
    const jobs = [];
    if (now - (st.news.at || 0) > 60 * 60000) jobs.push(refreshNews(st));            // FF blocks frequent fetching
    const jAt = Math.max(st.journal?.at || 0, st.journal?.tried || 0);
    if (now - jAt > 30 * 60000) jobs.push(syncJournal(st));
    jobs.push(scanCoins(st));
    await Promise.all(jobs);
    await newsTick(st, now);
    await saveState(st);
    return { ok: true, events: st.news.events.length, coins: st.coins.length, subs: st.subs.length, storage: storage.kind };
  } finally { await storage.unlock('tick'); }
}

// ------------------------------------------------------------- HTTP API (one handler for every /api route)
async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  let b = ''; for await (const c of req) { b += c; if (b.length > 1e5) break; }
  try { return JSON.parse(b || '{}'); } catch { return {}; }
}
function send(res, code, data) {
  res.statusCode = code;
  res.setHeader('content-type', 'application/json');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(data));
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const route = `${req.method} ${url.pathname.replace(/\/+$/, '')}`;
  try {
    if (route === 'GET /api/ping') return send(res, 200, { ok: true, locked: !!CFG.passcode, storage: storage.kind });

    if (route === 'GET /api/tick' || route === 'POST /api/tick') {
      const given = (req.headers.authorization || '').replace(/^Bearer /, '') || url.searchParams.get('key');
      if (CFG.cronSecret && given !== CFG.cronSecret) return send(res, 401, { error: 'bad key' });
      return send(res, 200, await tick());
    }

    if (CFG.passcode && req.headers['x-passcode'] !== CFG.passcode) return send(res, 401, { error: 'passcode' });
    const st = await loadState();

    switch (route) {
      case 'GET /api/news':
        return send(res, 200, { ...st.news, tz: CFG.tz, today: local(Date.now()).date, digestTimes: CFG.digestTimes });
      case 'GET /api/coins':
      {
        const day = (st.scanLog || []).filter(x => Date.now() - x.at < 864e5);
        const sum = k => day.reduce((a, x) => a + x[k], 0);
        return send(res, 200, { coins: st.coins.slice(0, 100), status: st.coinStatus, filters: st.filters, chains: CFG.chains,
          day: { checked: sum('checked'), passed: sum('passed') } });
      }
      case 'GET /api/journal':
        if (!st.journal) { await syncJournal(st); await saveState(st); }
        return send(res, 200, st.journal);
      case 'POST /api/journal/sync':
        await syncJournal(st); await saveState(st); return send(res, 200, st.journal);
      case 'GET /api/push/key': {
        const fresh = !st.vapid && !env('VAPID_PUBLIC_KEY', '');
        const k = vapid(st); if (fresh) await saveState(st);
        return send(res, 200, { key: k.publicKey });
      }
      case 'POST /api/push/subscribe': {
        const { sub, prefs } = await readBody(req);
        if (!sub?.endpoint) return send(res, 400, { error: 'bad subscription' });
        st.subs = st.subs.filter(s => s.sub.endpoint !== sub.endpoint);
        st.subs.push({ sub, prefs: prefs || {} });
        await saveState(st); return send(res, 200, { ok: true });
      }
      case 'POST /api/push/test':
        setupPush(st);
        await notify(st, 'digest', 'Notifications work', 'You will get news digests and coin alerts here.', '/');
        await saveState(st); return send(res, 200, { ok: true });
      case 'POST /api/filters': {
        const b = await readBody(req), f = st.filters;
        for (const k of ['minLiquidity', 'maxAgeHours', 'minVolumeH1', 'minBuysH1', 'maxTaxPct'])
          if (b[k] !== undefined && b[k] !== '' && !isNaN(+b[k]) && +b[k] >= 0) f[k] = +b[k];
        if (['low', 'medium', 'high'].includes(b.allowRisk)) f.allowRisk = b.allowRisk;
        await saveState(st); return send(res, 200, f);
      }
      default: return send(res, 404, { error: 'not found' });
    }
  } catch (e) {
    console.error('[api]', e);
    return send(res, 500, { error: e.message });
  }
}

module.exports = { handle, tick, storage, CFG };
