// Edge — server logic, shared by the Vercel function (api/main.js) and local dev (dev.js).
// Shared feeds (news, coins) are fetched once; every person has their own account (passkey),
// alerts, pairs, coin filters and journal.
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const webpush = require('web-push');
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} = require('@simplewebauthn/server');

// ------------------------------------------------------------- config
const env = (k, d) => process.env[k] ?? d;
const list = (k, d) => env(k, d).split(',').map(s => s.trim()).filter(Boolean);
const CFG = {
  cronSecret: env('CRON_SECRET', ''),
  digestTimes: list('DIGEST_TIMES', '07:00,13:00,21:00'),   // last one = tomorrow preview
  impacts: list('IMPACTS', 'High,Medium'),
  headsUpMin: +env('HEADS_UP_MINUTES', 15),
  chains: list('CHAINS', 'solana,ethereum'),
  mock: env('MOCK', '') === '1',
};
const ROOT = path.join(__dirname, '..');

// pairs a person can follow; a release moves every followed pair that contains its currency
const PAIRS = ['EURUSD', 'GBPUSD', 'USDJPY', 'USDCHF', 'AUDUSD', 'NZDUSD', 'USDCAD', 'EURGBP', 'EURJPY', 'GBPJPY', 'EURAUD', 'AUDJPY', 'XAUUSD'];
const pairCurrencies = p => p === 'XAUUSD' ? ['USD'] : [p.slice(0, 3), p.slice(3)];
const DEFAULT_PAIRS = ['EURUSD', 'GBPUSD', 'USDJPY', 'XAUUSD'];
const DEFAULT_FILTERS = { minLiquidity: 10000, maxAgeHours: 24, minVolumeH1: 5000, minBuysH1: 30, maxTaxPct: 10, allowRisk: 'medium' };
const DEFAULT_PREFS = { digest: true, headsup: true, coin: true };

// ------------------------------------------------------------- storage: Upstash Redis REST, or a local file
const REDIS_URL = env('KV_REST_API_URL', env('UPSTASH_REDIS_REST_URL', ''));
const REDIS_TOKEN = env('KV_REST_API_TOKEN', env('UPSTASH_REDIS_REST_TOKEN', ''));
const K = { shared: 'edge:shared', users: 'edge:users', creds: 'edge:creds', vapid: 'edge:vapid', notionSites: 'edge:notionsites', secret: 'edge:secret', lock: 'edge:lock:tick' };
const LOCAL_FILE = path.join(env('DATA_DIR', env('VERCEL', '') ? '/tmp/edge' : path.join(ROOT, 'data')), 'kv.json');

async function redis(...cmd) {
  const r = await fetch(REDIS_URL, { method: 'POST', headers: { authorization: `Bearer ${REDIS_TOKEN}` }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error('redis: ' + j.error);
  return j.result;
}
function fileDb() { try { return JSON.parse(fs.readFileSync(LOCAL_FILE, 'utf8')); } catch { return {}; } }
function fileSave(db) { fs.mkdirSync(path.dirname(LOCAL_FILE), { recursive: true }); fs.writeFileSync(LOCAL_FILE, JSON.stringify(db)); }
const kv = REDIS_URL ? {
  kind: 'redis',
  get: async k => { const v = await redis('GET', k); return v ? JSON.parse(v) : null; },
  set: async (k, v) => redis('SET', k, JSON.stringify(v)),
  setnx: async (k, v) => (await redis('SET', k, JSON.stringify(v), 'NX')) === 'OK',
  hget: async (h, f) => { const v = await redis('HGET', h, f); return v ? JSON.parse(v) : null; },
  hset: async (h, f, v) => redis('HSET', h, f, JSON.stringify(v)),
  hall: async h => { const a = await redis('HGETALL', h) || []; const o = {}; for (let i = 0; i < a.length; i += 2) o[a[i]] = JSON.parse(a[i + 1]); return o; },
  lock: async (k, sec) => (await redis('SET', k, '1', 'NX', 'EX', sec)) === 'OK',
  unlock: async k => redis('DEL', k),
} : {
  kind: 'file',
  get: async k => fileDb()[k] ?? null,
  set: async (k, v) => { const db = fileDb(); db[k] = v; fileSave(db); },
  setnx: async (k, v) => { const db = fileDb(); if (k in db) return false; db[k] = v; fileSave(db); return true; },
  hget: async (h, f) => fileDb()[h]?.[f] ?? null,
  hset: async (h, f, v) => { const db = fileDb(); (db[h] ||= {})[f] = v; fileSave(db); },
  hall: async h => fileDb()[h] || {},
  lock: async () => true, unlock: async () => {},
};
function readJSON(file, fallback) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }

async function once(key, make) {                 // a value made the first time it is needed, then kept
  let v = await kv.get(key);
  if (!v) { await kv.setnx(key, make()); v = await kv.get(key); }
  return v;
}

const sharedDefault = () => ({ news: { at: 0, events: [], error: null }, coinStatus: { at: 0, error: null }, scanLog: [], seen: {}, pool: [] });
async function loadShared() { return Object.assign(sharedDefault(), await kv.get(K.shared) || {}); }
async function saveShared(s) {
  const now = Date.now();
  s.scanLog = s.scanLog.filter(x => now - x.at < 864e5);
  s.pool = s.pool.filter(x => now - x.at < 2 * 864e5).slice(0, 400);
  for (const [k, t] of Object.entries(s.seen)) if (now - t > 3 * 864e5) delete s.seen[k];
  await kv.set(K.shared, s);
}

// ------------------------------------------------------------- people
function newUser(id, name, tz) {
  return { id, name, createdAt: Date.now(), tz: validTz(tz) || 'UTC', pairs: [...DEFAULT_PAIRS], prefs: { ...DEFAULT_PREFS },
    filters: { ...DEFAULT_FILTERS }, notion: null, journal: null, subs: [], sent: [], creds: [] };
}
function validTz(tz) { try { if (tz) { new Intl.DateTimeFormat('en', { timeZone: tz }); return tz; } } catch {} return null; }
function publicUser(u) {
  return { id: u.id, name: u.name, tz: u.tz, pairs: u.pairs, prefs: u.prefs, filters: u.filters,
    notionUrl: u.notion?.url || '', devices: u.subs.length, allPairs: PAIRS };
}
// a write that touches only some fields re-reads the person first, so a tick and a settings change never undo each other
async function patchUser(id, fn) {
  const u = await kv.hget(K.users, id);
  if (!u) return null;
  fn(u);
  u.sent = u.sent.slice(-400);
  await kv.hset(K.users, id, u);
  return u;
}

// ------------------------------------------------------------- sessions (signed cookies)
let SECRET = null;
async function secret() { return SECRET ||= env('SESSION_SECRET', '') || await once(K.secret, () => crypto.randomBytes(32).toString('base64url')); }
const b64 = s => Buffer.from(s).toString('base64url');
const unb64 = s => Buffer.from(s, 'base64url').toString();
async function sign(payload) { const p = b64(JSON.stringify(payload)); return p + '.' + crypto.createHmac('sha256', await secret()).update(p).digest('base64url'); }
async function unsign(token) {
  if (!token || !token.includes('.')) return null;
  const [p, sig] = token.split('.');
  const good = crypto.createHmac('sha256', await secret()).update(p).digest('base64url');
  if (sig.length !== good.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good))) return null;
  try { const v = JSON.parse(unb64(p)); return v.exp > Date.now() ? v : null; } catch { return null; }
}
function cookies(req) { return Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(x => x[0]).map(([k, ...v]) => [k, v.join('=')])); }
function setCookie(res, req, name, value, maxAge) {
  const secure = siteOf(req).origin.startsWith('https') ? '; Secure' : '';
  const prev = res.getHeader('set-cookie') || [];
  res.setHeader('set-cookie', [...[].concat(prev), `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`]);
}
function siteOf(req) {
  const host = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost').split(',')[0].trim();
  const proto = (req.headers['x-forwarded-proto'] || (host.startsWith('localhost') || host.startsWith('127.') ? 'http' : 'https')).split(',')[0].trim();
  return { rpID: host.split(':')[0], origin: `${proto}://${host}` };
}
async function currentUser(req) {
  const s = await unsign(cookies(req).edge_s);
  return s ? kv.hget(K.users, s.uid) : null;
}
async function startSession(res, req, uid) { setCookie(res, req, 'edge_s', await sign({ uid, exp: Date.now() + 365 * 864e5 }), 365 * 86400); }

// ------------------------------------------------------------- push
async function setupPush() {
  const k = env('VAPID_PUBLIC_KEY', '') && env('VAPID_PRIVATE_KEY', '')
    ? { publicKey: env('VAPID_PUBLIC_KEY'), privateKey: env('VAPID_PRIVATE_KEY') }
    : await once(K.vapid, () => webpush.generateVAPIDKeys());
  webpush.setVapidDetails(env('VAPID_SUBJECT', 'mailto:admin@example.com'), k.publicKey, k.privateKey);
  return k;
}
// sends to one person's devices; returns the endpoints that are gone
async function notifyUser(u, kind, title, body, url = '/') {
  if (u.prefs && u.prefs[kind] === false) return [];
  console.log(`[notify:${kind}] ${u.name}: ${title}`);
  const payload = JSON.stringify({ title, body, url, tag: kind === 'coin' ? undefined : kind });
  const gone = [];
  await Promise.all(u.subs.map(async s => {
    try { await webpush.sendNotification(s, payload, { TTL: 3600, urgency: 'high' }); }
    catch (e) { if (e.statusCode === 404 || e.statusCode === 410) gone.push(s.endpoint); else console.error('[push]', e.statusCode || e.message); }
  }));
  return gone;
}

// ------------------------------------------------------------- time
const fmts = {};
function local(ms, tz) {
  const f = fmts[tz] ||= new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour === '24' ? '00' : p.hour}:${p.minute}` };
}
const addDays = (date, n) => { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const mins = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };

async function getJSON(url, mockFile, opts) {
  if (CFG.mock) return readJSON(path.join(ROOT, 'mock', mockFile), null);
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 edge-app' }, ...opts, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`${new URL(url).host} -> ${r.status}`);
  return r.json();
}

// ------------------------------------------------------------- forex news (shared feed, per-person view)
async function refreshNews(s) {
  try {
    const raw = await getJSON('https://nfs.faireconomy.media/ff_calendar_thisweek.json', 'calendar.json');
    s.news = { at: Date.now(), error: null, events: (raw || [])
      .filter(e => CFG.impacts.includes(e.impact))
      .map(e => ({ id: `${e.date}|${e.country}|${e.title}`, title: e.title, cur: e.country, impact: e.impact, ms: Date.parse(e.date),
        forecast: e.forecast || '', previous: e.previous || '' }))
      .filter(e => !isNaN(e.ms)).sort((a, b) => a.ms - b.ms) };
  } catch (e) {
    s.news.error = e.message; s.news.at = Date.now() - 50 * 60000;   // retry in about 10 minutes
    console.error('[news]', e.message);
  }
}
function newsFor(u, events) {
  return events.map(e => ({ ...e, pairs: u.pairs.filter(p => pairCurrencies(p).includes(e.cur)) })).filter(e => e.pairs.length);
}
function digestText(evs, tz) {
  if (!evs.length) return 'No high or medium impact news for your pairs.';
  const order = [...evs].sort((a, b) => (a.impact === 'High' ? 0 : 1) - (b.impact === 'High' ? 0 : 1) || a.ms - b.ms);
  const lines = order.map(e => `${e.impact === 'High' ? 'HIGH' : 'MED '} ${local(e.ms, tz).time} ${e.cur} ${e.title}`);
  if (evs.some(e => e.cur === 'USD' && e.impact === 'High') && evs.some(e => e.pairs.includes('XAUUSD'))) lines.push('High-impact USD news: gold will move.');
  return lines.join('\n');
}
async function newsAlerts(u, s, now, patch) {
  const tz = u.tz || 'UTC', l = local(now, tz), evs = newsFor(u, s.news.events);
  for (const [i, slot] of CFG.digestTimes.entries()) {
    const key = `d:${l.date}:${slot}`, late = mins(l.time) - mins(slot);
    if (late < 0 || late >= 60 || u.sent.includes(key) || patch.sent.includes(key)) continue;
    patch.sent.push(key);
    const tomorrow = i === CFG.digestTimes.length - 1, day = tomorrow ? addDays(l.date, 1) : l.date;
    const list = evs.filter(e => local(e.ms, tz).date === day && (tomorrow || e.ms >= now));
    const high = list.filter(e => e.impact === 'High').length;
    patch.gone.push(...await notifyUser(u, 'digest', `${tomorrow ? 'Tomorrow' : 'Today'}: ${high} high, ${list.length - high} medium`, digestText(list, tz), '/#news'));
  }
  if (CFG.headsUpMin > 0) for (const e of evs) {
    const lead = e.ms - now, key = `h:${e.id}`;
    if (e.impact !== 'High' || lead <= 0 || lead > CFG.headsUpMin * 60000 || u.sent.includes(key)) continue;
    patch.sent.push(key);
    patch.gone.push(...await notifyUser(u, 'headsup', `${e.cur} ${e.title} in ${Math.max(1, Math.round(lead / 60000))} min`,
      `High impact at ${local(e.ms, tz).time}. Moves ${e.pairs.join(', ')}. Check open trades.`, '/#news'));
  }
}

// ------------------------------------------------------------- memecoins (one shared scan, per-person filters)
const RISK_RANK = { low: 0, medium: 1, unknown: 1, high: 2 };
const passes = (f, c) => c.liquidity >= f.minLiquidity && c.volumeH1 >= f.minVolumeH1 && c.buysH1 >= f.minBuysH1 && c.ageHours <= f.maxAgeHours
  && c.sellsH1 <= c.buysH1 * 1.5 && RISK_RANK[c.risk] <= RISK_RANK[f.allowRisk] && !(c.chain === 'ethereum' && c.taxPct > f.maxTaxPct);
// the loosest filter anyone has: a coin that fails it cannot reach anybody, so it skips the safety check
function loosest(users) {
  const fs_ = users.length ? users.map(u => u.filters) : [DEFAULT_FILTERS];
  return { minLiquidity: Math.min(...fs_.map(f => f.minLiquidity)), minVolumeH1: Math.min(...fs_.map(f => f.minVolumeH1)),
    minBuysH1: Math.min(...fs_.map(f => f.minBuysH1)), maxAgeHours: Math.max(...fs_.map(f => f.maxAgeHours)) };
}

async function safetyCheck(chain, addr) {
  if (chain === 'solana') {
    const r = await getJSON(`https://api.rugcheck.xyz/v1/tokens/${addr}/report/summary`, `rugcheck_${addr}.json`);
    if (!r) return { level: 'unknown', reasons: ['No safety report yet'], taxPct: 0 };
    const risks = r.risks || [];
    const danger = risks.filter(x => x.level === 'danger').map(x => x.name), warn = risks.filter(x => x.level === 'warn').map(x => x.name);
    return { level: danger.length ? 'high' : warn.length ? 'medium' : 'low', reasons: [...danger, ...warn].slice(0, 4), taxPct: 0 };
  }
  const r = await getJSON(`https://api.gopluslabs.io/api/v1/token_security/1?contract_addresses=${addr}`, `goplus_${addr}.json`);
  const t = r?.result?.[addr.toLowerCase()];
  if (!t) return { level: 'unknown', reasons: ['No safety report yet'], taxPct: 0 };
  const danger = [], warn = [], buy = Math.round(+t.buy_tax * 100) || 0, sell = Math.round(+t.sell_tax * 100) || 0;
  if (t.is_honeypot === '1') danger.push('Honeypot (you can’t sell)');
  if (t.cannot_sell_all === '1') danger.push('Can’t sell all');
  if (t.owner_change_balance === '1') danger.push('Owner can change balances');
  if (t.hidden_owner === '1') danger.push('Hidden owner');
  if (buy || sell) warn.push(`Tax ${buy}% buy / ${sell}% sell`);
  if (t.is_mintable === '1') warn.push('Mintable');
  if (t.transfer_pausable === '1') warn.push('Transfers can be paused');
  if (t.is_blacklisted === '1') warn.push('Has blacklist');
  if (t.is_open_source === '0') warn.push('Contract not verified');
  return { level: danger.length ? 'high' : warn.length ? 'medium' : 'low', reasons: [...danger, ...warn].slice(0, 4), taxPct: Math.max(buy, sell) };
}

// returns the coins added to the pool this scan
async function scanCoins(s, users) {
  const added = [];
  try {
    const [profiles, boosts] = await Promise.all([
      getJSON('https://api.dexscreener.com/token-profiles/latest/v1', 'profiles.json').catch(() => []),
      getJSON('https://api.dexscreener.com/token-boosts/latest/v1', 'boosts.json').catch(() => []),
    ]);
    const fresh = {};
    for (const p of [...(profiles || []), ...(boosts || [])]) {
      if (!CFG.chains.includes(p.chainId) || !p.tokenAddress) continue;
      const key = `${p.chainId}:${p.tokenAddress}`;
      if (!s.seen[key]) fresh[key] = p;
    }
    const byChain = {};
    for (const p of Object.values(fresh)) (byChain[p.chainId] ||= []).push(p.tokenAddress);
    const loose = loosest(users);
    let checked = 0;
    for (const [chain, addrs] of Object.entries(byChain)) {
      for (let i = 0; i < addrs.length; i += 30) {
        const batch = addrs.slice(i, i + 30);
        const pairs = await getJSON(`https://api.dexscreener.com/tokens/v1/${chain}/${batch.join(',')}`, `pairs_${chain}.json`) || [];
        await Promise.all(batch.map(async addr => {
          const pair = pairs.filter(x => x.baseToken?.address?.toLowerCase() === addr.toLowerCase())
            .sort((a, b) => (b.liquidity?.usd || 0) - (a.liquidity?.usd || 0))[0];
          if (!pair) return;                                   // not trading yet; retry next tick
          const key = `${chain}:${addr}`; s.seen[key] = Date.now(); checked++;
          const c = {
            id: key, chain, address: addr, at: Date.now(), name: pair.baseToken?.name, symbol: pair.baseToken?.symbol,
            priceUsd: +pair.priceUsd || null, liquidity: pair.liquidity?.usd || 0, volumeH1: pair.volume?.h1 || 0,
            buysH1: pair.txns?.h1?.buys || 0, sellsH1: pair.txns?.h1?.sells || 0, changeH1: pair.priceChange?.h1 ?? null,
            marketCap: pair.marketCap || pair.fdv || null,
            ageHours: pair.pairCreatedAt ? +((Date.now() - pair.pairCreatedAt) / 36e5).toFixed(1) : 999,
            url: pair.url, icon: fresh[key]?.icon || pair.info?.imageUrl || null,
            links: (fresh[key]?.links || []).slice(0, 3).map(l => ({ label: l.label || l.type, url: l.url })),
          };
          if (c.liquidity < loose.minLiquidity || c.volumeH1 < loose.minVolumeH1 || c.buysH1 < loose.minBuysH1 || c.ageHours > loose.maxAgeHours) return;
          if (c.sellsH1 > c.buysH1 * 1.5) return;
          const safety = await safetyCheck(chain, addr).catch(() => ({ level: 'unknown', reasons: ['Safety check failed'], taxPct: 0 }));
          Object.assign(c, { risk: safety.level, reasons: safety.reasons, taxPct: safety.taxPct });
          s.pool.unshift(c); added.push(c);
        }));
      }
    }
    if (checked) s.scanLog.push({ at: Date.now(), checked });
    s.coinStatus = { at: Date.now(), error: null };
  } catch (e) {
    s.coinStatus.error = e.message;
    console.error('[coins]', e.message);
  }
  return added;
}
const short = n => n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : String(Math.round(n));

// ------------------------------------------------------------- journal (each person's public Notion page)
const val = x => x?.value?.value || x?.value;
function notionPageId(url) {
  const m = String(url).replace(/-/g, '').match(/[0-9a-f]{32}(?![0-9a-f])/i);
  if (!m) return null;
  const h = m[0].toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
// finds the trades database on a Notion page: which address serves it, its collection and table view.
// Accepts the public notion.site link and the app link (app.notion.com/p/..., www.notion.so/...): only the page id matters.
async function resolveNotion(url) {
  let u; try { u = new URL(url); } catch { throw new Error('That is not a link.'); }
  if (!/(^|\.)notion\.(site|so|com)$/.test(u.hostname)) throw new Error('That is not a Notion link. Copy the link of your journal page in Notion and paste it here.');
  const pageId = notionPageId(u.pathname + u.search);
  if (!pageId) throw new Error('Could not find the page in that link. Copy the link of the journal page itself.');
  // a page seen once through its public notion.site address is remembered, so its app link works too
  const known = await kv.hget(K.notionSites, pageId).catch(() => null);
  const hosts = [...new Set([...(/\.notion\.site$/.test(u.hostname) ? [u.origin] : []), ...(known ? [known] : []), 'https://www.notion.so', 'https://www.notion.com'])];
  let sawPage = false;
  for (const site of hosts) {
    const r = CFG.mock ? readJSON(path.join(ROOT, 'mock', 'notion_page.json'), null)
      : await getJSON(`${site}/api/v3/loadPageChunk`, '', { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pageId, limit: 100, cursor: { stack: [] }, chunkNumber: 0, verticalColumns: false }) }).catch(() => null);
    const rm = r?.recordMap || {};
    if (Object.keys(rm.block || {}).length) sawPage = true;
    const views = rm.collection_view || {};
    // a database with a date and a number column is the journal; prefer the table view on the page
    for (const b of Object.values(rm.block || {}).map(val)) {
      if (!b?.collection_id || !String(b.type).startsWith('collection_view')) continue;
      const coll = val(rm.collection?.[b.collection_id]);
      const types = Object.values(coll?.schema || {}).map(x => x.type);
      if (!types.includes('date') || !types.includes('number')) continue;
      const view = (b.view_ids || []).find(id => val(views[id])?.type === 'table') || b.view_ids?.[0];
      if (view) {
        if (/\.notion\.site$/.test(site)) await kv.hset(K.notionSites, pageId, site).catch(() => {});
        return { url, site, collection: b.collection_id, view };
      }
    }
  }
  throw new Error(sawPage
    ? 'That page has no trades table. Use the page that holds your journal database.'
    : 'Notion would not open that link. In Notion tap Share, then Publish, and paste the link that ends in notion.site.');
}
async function syncJournal(n, tz) {
  const body = { collection: { id: n.collection }, collectionView: { id: n.view },
    loader: { type: 'reducer', reducers: { r: { type: 'results', limit: 500 } }, searchQuery: '', userTimeZone: tz || 'UTC' } };
  const q = CFG.mock ? readJSON(path.join(ROOT, 'mock', 'notion.json'), null)
    : await getJSON(`${n.site}/api/v3/queryCollection`, '', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const rm = q.recordMap, ids = q.result.reducerResults.r.blockIds;
  const schema = val(rm.collection[n.collection]).schema;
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
  // Notion stores a percent-formatted number as a fraction (-0.0364 means -3.64%)
  const fmt = col.pnl && schema[col.pnl].number_format;
  const asFraction = fmt ? /percent/.test(fmt) : trades.length && Math.max(...trades.map(t => Math.abs(t.pnl))) < 0.2;
  if (asFraction) trades.forEach(t => { t.pnl = +(t.pnl * 100).toFixed(2); });
  return { at: Date.now(), source: 'notion', trades };
}

// ------------------------------------------------------------- tick: everything that runs on a schedule
async function tick(now = Date.now()) {
  if (!(await kv.lock(K.lock, 55))) return { skipped: 'another tick is running' };
  try {
    await setupPush();
    const s = await loadShared(), users = Object.values(await kv.hall(K.users));
    const jobs = [];
    if (now - (s.news.at || 0) > 60 * 60000) jobs.push(refreshNews(s));   // Forex Factory blocks frequent fetching
    const [added] = await Promise.all([scanCoins(s, users), ...jobs]);
    await saveShared(s);

    let alerts = 0;
    await Promise.all(users.map(async u => {
      const patch = { sent: [], gone: [], journal: null };
      if (u.subs.length) {
        await newsAlerts(u, s, now, patch);
        for (const c of added.filter(c => passes(u.filters, c))) {
          patch.gone.push(...await notifyUser(u, 'coin', `${c.symbol} on ${c.chain === 'solana' ? 'SOL' : 'ETH'} · ${c.risk} risk`,
            `Liq $${short(c.liquidity)} · Vol 1h $${short(c.volumeH1)} · ${c.buysH1} buys / ${c.sellsH1} sells · ${c.ageHours}h old`, '/#coins'));
          alerts++;
        }
      }
      if (u.notion && now - Math.max(u.journal?.at || 0, u.journal?.tried || 0) > 30 * 60000) {
        patch.journal = await syncJournal(u.notion, u.tz).catch(e => { console.error('[journal]', u.name, e.message); return { ...(u.journal || { trades: [] }), tried: now }; });
      }
      if (patch.sent.length || patch.gone.length || patch.journal) await patchUser(u.id, x => {
        x.sent.push(...patch.sent);
        if (patch.gone.length) x.subs = x.subs.filter(sb => !patch.gone.includes(sb.endpoint));
        if (patch.journal) x.journal = patch.journal;
      });
    }));
    return { ok: true, events: s.news.events.length, pool: s.pool.length, added: added.length, users: users.length, alerts, storage: kv.kind };
  } finally { await kv.unlock(K.lock); }
}

// ------------------------------------------------------------- HTTP API (every /api route)
async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  let b = ''; for await (const c of req) { b += c; if (b.length > 2e5) break; }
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
    if (route === 'GET /api/ping') return send(res, 200, { ok: true, storage: kv.kind });
    // checks a Notion link without saving it (reads only public Notion data)
    if (route === 'GET /api/notion/check') {
      const r = await resolveNotion(url.searchParams.get('url') || '').catch(e => ({ error: e.message }));
      if (r.error) return send(res, 400, r);
      const j = await syncJournal(r, 'UTC').catch(e => ({ error: e.message }));
      return send(res, j.error ? 400 : 200, { site: r.site, trades: j.trades?.length, error: j.error });
    }

    if (route === 'GET /api/tick' || route === 'POST /api/tick') {
      const given = (req.headers.authorization || '').replace(/^Bearer /, '') || url.searchParams.get('key');
      if (CFG.cronSecret && given !== CFG.cronSecret) return send(res, 401, { error: 'bad key' });
      return send(res, 200, await tick());
    }

    // ---------- passkeys
    const site = siteOf(req);
    if (route === 'POST /api/auth/register/options') {
      const { name, tz } = await readBody(req);
      const clean = String(name || '').trim().replace(/\s+/g, ' ').slice(0, 30);
      if (!clean) return send(res, 400, { error: 'Type a name first.' });
      const uid = crypto.randomUUID();
      const opts = await generateRegistrationOptions({ rpName: 'Edge', rpID: site.rpID, userName: clean, userDisplayName: clean,
        userID: new TextEncoder().encode(uid), attestationType: 'none',
        authenticatorSelection: { residentKey: 'required', userVerification: 'preferred' } });
      setCookie(res, req, 'edge_c', await sign({ c: opts.challenge, uid, name: clean, tz, exp: Date.now() + 5 * 60000 }), 300);
      return send(res, 200, opts);
    }
    if (route === 'POST /api/auth/register/verify') {
      const ch = await unsign(cookies(req).edge_c);
      if (!ch?.uid) return send(res, 400, { error: 'That took too long. Try again.' });
      const v = await verifyRegistrationResponse({ response: await readBody(req), expectedChallenge: ch.c,
        expectedOrigin: site.origin, expectedRPID: site.rpID, requireUserVerification: false });
      if (!v.verified) return send(res, 400, { error: 'The passkey could not be checked.' });
      const c = v.registrationInfo.credential;
      const u = newUser(ch.uid, ch.name, ch.tz);
      u.creds.push({ id: c.id, publicKey: Buffer.from(c.publicKey).toString('base64url'), counter: c.counter, transports: c.transports || [] });
      await kv.hset(K.users, u.id, u);
      await kv.hset(K.creds, c.id, u.id);
      setCookie(res, req, 'edge_c', '', 0);
      await startSession(res, req, u.id);
      return send(res, 200, publicUser(u));
    }
    if (route === 'POST /api/auth/login/options') {
      const opts = await generateAuthenticationOptions({ rpID: site.rpID, userVerification: 'preferred' });
      setCookie(res, req, 'edge_c', await sign({ c: opts.challenge, exp: Date.now() + 5 * 60000 }), 300);
      return send(res, 200, opts);
    }
    if (route === 'POST /api/auth/login/verify') {
      const ch = await unsign(cookies(req).edge_c), body = await readBody(req);
      if (!ch) return send(res, 400, { error: 'That took too long. Try again.' });
      const uid = await kv.hget(K.creds, body.id);
      const u = uid && await kv.hget(K.users, uid);
      const cred = u?.creds.find(c => c.id === body.id);
      if (!cred) return send(res, 400, { error: 'No Edge account uses that passkey. Create one instead.' });
      const v = await verifyAuthenticationResponse({ response: body, expectedChallenge: ch.c, expectedOrigin: site.origin, expectedRPID: site.rpID,
        credential: { id: cred.id, publicKey: new Uint8Array(Buffer.from(cred.publicKey, 'base64url')), counter: cred.counter, transports: cred.transports },
        requireUserVerification: false });
      if (!v.verified) return send(res, 400, { error: 'The passkey could not be checked.' });
      await patchUser(u.id, x => { const c = x.creds.find(c => c.id === cred.id); if (c) c.counter = v.authenticationInfo.newCounter; });
      setCookie(res, req, 'edge_c', '', 0);
      await startSession(res, req, u.id);
      return send(res, 200, publicUser(u));
    }
    if (route === 'POST /api/auth/logout') { setCookie(res, req, 'edge_s', '', 0); return send(res, 200, { ok: true }); }

    // ---------- everything below is one person's
    const u = await currentUser(req);
    if (!u) return send(res, 401, { error: 'signed out' });
    const s = ['GET /api/news', 'GET /api/coins'].includes(route) ? await loadShared() : null;

    switch (route) {
      case 'GET /api/me': return send(res, 200, publicUser(u));
      case 'POST /api/me': {
        const b = await readBody(req);
        let notion;
        if (b.notionUrl !== undefined && b.notionUrl !== (u.notion?.url || '')) {
          notion = b.notionUrl ? await resolveNotion(b.notionUrl.trim()).catch(e => ({ error: e.message })) : null;
          if (notion?.error) return send(res, 400, { error: notion.error });
        }
        const journal = notion ? await syncJournal(notion, u.tz).catch(() => null) : undefined;
        const x = await patchUser(u.id, x => {
          if (typeof b.name === 'string' && b.name.trim()) x.name = b.name.trim().slice(0, 30);
          if (validTz(b.tz)) x.tz = b.tz;
          if (Array.isArray(b.pairs)) x.pairs = b.pairs.filter(p => PAIRS.includes(p)).slice(0, 13);
          if (b.prefs) for (const k of Object.keys(DEFAULT_PREFS)) if (typeof b.prefs[k] === 'boolean') x.prefs[k] = b.prefs[k];
          if (notion !== undefined) { x.notion = notion; x.journal = journal ?? null; }
        });
        return send(res, 200, publicUser(x));
      }
      case 'GET /api/news':
        return send(res, 200, { at: s.news.at, error: s.news.error, events: newsFor(u, s.news.events), digestTimes: CFG.digestTimes, pairs: u.pairs });
      case 'GET /api/coins': {
        const day = Date.now() - 864e5;
        const mine = s.pool.filter(c => passes(u.filters, c));
        return send(res, 200, { coins: mine.slice(0, 100), status: s.coinStatus, filters: u.filters, chains: CFG.chains,
          day: { checked: s.scanLog.filter(x => x.at > day).reduce((a, x) => a + x.checked, 0), passed: mine.filter(c => c.at > day).length } });
      }
      case 'POST /api/filters': {
        const b = await readBody(req);
        const x = await patchUser(u.id, x => {
          for (const k of ['minLiquidity', 'maxAgeHours', 'minVolumeH1', 'minBuysH1', 'maxTaxPct'])
            if (b[k] !== undefined && b[k] !== '' && !isNaN(+b[k]) && +b[k] >= 0) x.filters[k] = +b[k];
          if (['low', 'medium', 'high'].includes(b.allowRisk)) x.filters.allowRisk = b.allowRisk;
        });
        return send(res, 200, x.filters);
      }
      case 'GET /api/journal': return send(res, 200, u.notion ? (u.journal || { trades: [] }) : { trades: [], none: true });
      case 'POST /api/journal/sync': {
        if (!u.notion) return send(res, 400, { error: 'Add your Notion journal link first.' });
        const j = await syncJournal(u.notion, u.tz);
        await patchUser(u.id, x => { x.journal = j; });
        return send(res, 200, j);
      }
      case 'GET /api/push/key': return send(res, 200, { key: (await setupPush()).publicKey });
      case 'POST /api/push/subscribe': {
        const { sub, prefs } = await readBody(req);
        if (!sub?.endpoint) return send(res, 400, { error: 'bad subscription' });
        // a device belongs to one person at a time
        for (const other of Object.values(await kv.hall(K.users)))
          if (other.id !== u.id && other.subs.some(x => x.endpoint === sub.endpoint)) await patchUser(other.id, x => { x.subs = x.subs.filter(y => y.endpoint !== sub.endpoint); });
        const x = await patchUser(u.id, x => {
          x.subs = x.subs.filter(y => y.endpoint !== sub.endpoint).concat([sub]);
          if (prefs) for (const k of Object.keys(DEFAULT_PREFS)) if (typeof prefs[k] === 'boolean') x.prefs[k] = prefs[k];
        });
        return send(res, 200, publicUser(x));
      }
      case 'POST /api/push/unsubscribe': {
        const { endpoint } = await readBody(req);
        await patchUser(u.id, x => { x.subs = x.subs.filter(y => y.endpoint !== endpoint); });
        return send(res, 200, { ok: true });
      }
      case 'POST /api/push/test': {
        await setupPush();
        const gone = await notifyUser({ ...u, prefs: {} }, 'digest', 'Alerts work', 'Your news digests and coin alerts will land here.', '/');
        if (gone.length) await patchUser(u.id, x => { x.subs = x.subs.filter(y => !gone.includes(y.endpoint)); });
        return send(res, 200, { ok: true, devices: u.subs.length - gone.length });
      }
      default: return send(res, 404, { error: 'not found' });
    }
  } catch (e) {
    console.error('[api]', e);
    return send(res, 500, { error: e.message });
  }
}

module.exports = { handle, tick, kv, CFG, resolveNotion };
