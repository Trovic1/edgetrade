'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = { get: k => { try { return localStorage.getItem(k); } catch { return null; } },
                set: (k, v) => { try { localStorage.setItem(k, v); } catch {} } };

// ---------------------------------------------------------- api
async function api(path, opts = {}) {
  const r = await fetch('/api/' + path, { ...opts,
    headers: { 'content-type': 'application/json', 'x-passcode': store.get('pass') || '', ...(opts.headers || {}) } });
  if (r.status === 401) {
    const p = prompt('Enter your app passcode');
    if (p === null) throw new Error('locked');
    store.set('pass', p.trim());
    return api(path, opts);
  }
  return r.json();
}

// ---------------------------------------------------------- tabs
const TABS = ['news', 'coins', 'journal', 'risk'];
function show() {
  const tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'news';
  TABS.forEach(t => { $('#' + t).hidden = t !== tab; });
  document.querySelectorAll('.tabs a').forEach(a => a.classList.toggle('on', a.dataset.tab === tab));
  ({ news: loadNews, coins: loadCoins, journal: loadJournal, risk: calc })[tab]();
}
addEventListener('hashchange', show);

// ---------------------------------------------------------- news
let newsData = null, newsDay = store.get('newsDay') || 'today';
document.querySelectorAll('.seg button').forEach(b => b.onclick = () => {
  newsDay = b.dataset.day; store.set('newsDay', newsDay); renderNews();
});
async function loadNews() { newsData = await api('news'); renderNews(); }

function addDays(date, n) { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }
function dayLabel(date, today) {
  if (date === today) return 'Today';
  if (date === addDays(today, 1)) return 'Tomorrow';
  return new Date(date + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' });
}
function evCard(e, now) {
  const pairs = e.pairs.map(p => `<span class="chip ${p === 'XAUUSD' ? 'gold' : ''}">${p}</span>`).join('');
  const fp = [e.forecast && `Forecast ${esc(e.forecast)}`, e.previous && `Prev ${esc(e.previous)}`].filter(Boolean).join(' · ');
  return `<div class="ev ${e.impact} ${e.ms < now ? 'past' : ''}">
    <div><div class="t">${e.time}</div><div class="cur">${e.cur}</div></div>
    <div><div class="title">${esc(e.title)}</div>${fp ? `<div class="sub">${fp}</div>` : ''}<div class="chips">${pairs}</div></div></div>`;
}
function renderNews() {
  if (!newsData) return;
  document.querySelectorAll('.seg button').forEach(b => b.classList.toggle('on', b.dataset.day === newsDay));
  const now = Date.now(), today = newsData.today;
  const evs = newsData.events.filter(e =>
    newsDay === 'today' ? e.date === today : newsDay === 'tomorrow' ? e.date === addDays(today, 1) : e.date >= today);

  const next = newsData.events.find(e => e.impact === 'High' && e.ms > now);
  $('#nextUp').innerHTML = next ? `<div class="next"><div class="meta" style="margin:0">Next high impact</div>
     <div class="big" data-countdown="${next.ms}"></div>
     <div>${next.cur} · ${esc(next.title)} · ${dayLabel(next.date, today)} ${next.time}</div></div>` : '';

  if (!evs.length) { $('#newsList').innerHTML = `<div class="empty">No high or medium impact news for your pairs. Clean charts 👌</div>`; }
  else {
    const byDay = {};
    evs.forEach(e => (byDay[e.date] ||= []).push(e));
    $('#newsList').innerHTML = Object.entries(byDay).map(([d, list]) => {
      const sorted = newsDay === 'week' ? list : [...list].sort((a, b) =>
        (a.impact === 'High' ? 0 : 1) - (b.impact === 'High' ? 0 : 1) || a.ms - b.ms);
      return `<div class="day">${dayLabel(d, today)}</div>` + sorted.map(e => evCard(e, now)).join('');
    }).join('');
  }
  $('#newsMeta').textContent = `Forex Factory · times in ${newsData.tz} · digests at ${newsData.digestTimes.join(', ')}` +
    (newsData.error ? ` · ⚠️ last update failed, showing saved copy` : '');
  tickCountdown();
}
function tickCountdown() {
  document.querySelectorAll('[data-countdown]').forEach(el => {
    let s = Math.max(0, Math.round((+el.dataset.countdown - Date.now()) / 1000));
    const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60); s %= 60;
    el.textContent = d ? `${d}d ${h}h ${m}m` : `${h}h ${String(m).padStart(2, '0')}m ${String(s).padStart(2, '0')}s`;
  });
}
setInterval(tickCountdown, 1000);

// ---------------------------------------------------------- coins
const money = n => n == null ? '–' : '$' + (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : n.toFixed(0));
const ago = ms => { const m = Math.round((Date.now() - ms) / 60000); return m < 1 ? 'just now' : m < 60 ? m + 'm ago' : Math.round(m / 60) + 'h ago'; };

async function loadCoins() {
  const d = await api('coins');
  const f = $('#filters');
  for (const [k, v] of Object.entries(d.filters)) if (f.elements[k]) f.elements[k].value = v;
  $('#coinMeta').textContent = `${d.chains.map(c => c === 'solana' ? 'Solana' : 'Ethereum').join(' + ')} · ` +
    (d.status.at ? `scanned ${ago(d.status.at)}` : 'first scan running…') + (d.status.error ? ' · ⚠️ scan error' : '');
  $('#coinList').innerHTML = d.coins.length ? d.coins.map(c => {
    const chg = c.changeH1 == null ? '–' : `<span class="${c.changeH1 >= 0 ? 'pos' : 'neg'}">${c.changeH1 > 0 ? '+' : ''}${c.changeH1}%</span>`;
    return `<div class="coin">
      <div class="head">${c.icon ? `<img src="${esc(c.icon)}" alt="" loading="lazy">` : '<div class="ph"></div>'}
        <div><div class="name">${esc(c.symbol)} <span class="chain">${esc(c.name)}</span></div>
        <div class="chain">${c.chain === 'solana' ? 'Solana' : 'Ethereum'} · found ${ago(c.at)} · ${c.ageHours}h old</div></div>
        <span class="risk ${c.risk}">${c.risk.toUpperCase()}</span></div>
      <div class="nums"><div><span>Liquidity</span><b>${money(c.liquidity)}</b></div><div><span>Vol 1h</span><b>${money(c.volumeH1)}</b></div>
        <div><span>MCap</span><b>${money(c.marketCap)}</b></div><div><span>1h</span><b>${chg}</b></div></div>
      <div class="reasons">${c.buysH1} buys / ${c.sellsH1} sells in 1h${c.reasons.length ? ' · ⚠️ ' + c.reasons.map(esc).join(', ') : ' · no red flags found'}</div>
      <div class="links"><a href="${esc(c.url)}" target="_blank" rel="noopener">Chart</a>
        ${c.links.map(l => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join('')}
        <button class="addr" data-copy="${esc(c.address)}">${esc(c.address.slice(0, 6))}…${esc(c.address.slice(-4))} copy</button></div>
    </div>`;
  }).join('') : `<div class="empty">No coins have passed the filters yet. New ones show up here (and on your phone) the moment they do.</div>`;
}
$('#coinList').addEventListener('click', e => {
  const b = e.target.closest('[data-copy]'); if (!b) return;
  navigator.clipboard?.writeText(b.dataset.copy); b.textContent = 'copied ✓';
});
$('#filterBtn').onclick = () => { $('#filters').hidden = !$('#filters').hidden; };
$('#filters').onsubmit = async e => {
  e.preventDefault();
  await api('filters', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(e.target))) });
  $('#filters').hidden = true; loadCoins();
};

// ---------------------------------------------------------- journal
async function loadJournal() {
  const j = await api('journal'), t = j.trades || [];
  const wins = t.filter(x => x.outcome === 'WIN'), losses = t.filter(x => x.outcome === 'LOSS');
  const net = t.reduce((s, x) => s + x.pnl, 0);
  const avg = a => a.length ? a.reduce((s, x) => s + x.pnl, 0) / a.length : 0;
  const pct = n => `${n > 0 ? '+' : ''}${n.toFixed(2)}%`;
  $('#stats').innerHTML = [
    ['Trades', t.length], ['Win rate', t.length ? Math.round(wins.length / t.length * 100) + '%' : '–'],
    ['Net', `<span class="${net >= 0 ? 'pos' : 'neg'}">${pct(net)}</span>`], ['Avg win / loss', `${avg(wins).toFixed(2)} / ${avg(losses).toFixed(2)}`],
  ].map(([k, v]) => `<div class="stat"><span>${k}</span><b>${v}</b></div>`).join('');

  const ins = [];
  const tag = w => t.filter(x => x.psychology.toUpperCase().includes(w));
  const fomo = tag('FOMO'), calm = t.filter(x => !x.psychology.toUpperCase().includes('FOMO'));
  if (fomo.length) ins.push([fomo.reduce((s, x) => s + x.pnl, 0) < 0, `FOMO is on ${fomo.length} of ${t.length} trades. With FOMO: ${pct(fomo.reduce((s, x) => s + x.pnl, 0))}. Without: ${pct(calm.reduce((s, x) => s + x.pnl, 0))}.`]);
  const over = losses.filter(x => x.pnl < -0.5);
  if (over.length) ins.push([true, `${over.length} losses went past your 0.5% max risk rule (${over.map(x => x.pnl + '%').join(', ')}). Together: ${pct(over.reduce((s, x) => s + x.pnl, 0))}.`]);
  const byPair = {};
  t.forEach(x => { (byPair[x.pair] ||= { n: 0, pnl: 0 }); byPair[x.pair].n++; byPair[x.pair].pnl += x.pnl; });
  const pairs = Object.entries(byPair).sort((a, b) => b[1].pnl - a[1].pnl);
  if (pairs.length > 1) ins.push([false, `Best pair: ${pairs[0][0]} (${pct(pairs[0][1].pnl)}). Worst: ${pairs.at(-1)[0]} (${pct(pairs.at(-1)[1].pnl)}).`]);
  const empty = t.filter(x => !x.setup).length;
  if (empty) ins.push([false, `${empty} trades have no setup tagged.`]);
  $('#insights').innerHTML = ins.map(([bad, s]) => `<div class="insight ${bad ? 'bad' : ''}">${esc(s)}</div>`).join('');

  $('#trades').innerHTML = [...t].reverse().map(x => `<div class="tr">
    <div class="p">${esc(x.pair)} ${esc(x.side)} ${x.chart ? `<a href="${esc(x.chart)}" target="_blank" rel="noopener" style="color:var(--accent);font-weight:400;font-size:12px">chart</a>` : ''}</div>
    <div class="r ${x.pnl >= 0 ? 'pos' : 'neg'}">${pct(x.pnl)}</div>
    <div class="d">${esc(x.date)} · ${esc(x.setup || 'no setup')}</div><div class="d" style="text-align:right">${esc(x.outcome)}</div>
    <div class="d" style="grid-column:1/-1">${esc(x.psychology)}</div></div>`).join('') || '<div class="empty">No trades yet.</div>';
  $('#journalMeta').textContent = j.at ? `${j.source === 'notion' ? 'Synced from Notion' : 'Saved copy (Notion not reachable)'} ${ago(j.at)} · syncs every 30 min` : '';
}
$('#syncBtn').onclick = async () => { $('#syncBtn').textContent = 'Syncing…'; await api('journal/sync', { method: 'POST' }); $('#syncBtn').textContent = 'Sync Notion'; loadJournal(); };

// ---------------------------------------------------------- risk calculator (his own rules)
const PIP_HINT = { GBPUSD: [10, '$10 for USD-quoted pairs'], AUDUSD: [10, '$10 for USD-quoted pairs'],
  GBPJPY: [6.5, '≈ ¥1,000 ÷ USDJPY, check your broker'], EURAUD: [6.5, '≈ A$10 in USD, check your broker'],
  XAUUSD: [10, 'per $0.10 move on 100 oz, check your broker'] };
const CHECKS = [
  'Stop is at a clear invalidation level',
  'Lot size comes from the stop distance (this calculator)',
  'Risk is 0.25–0.50% — no raising it to win back losses',
  'Checked correlated open trades (e.g. GBPUSD + GBPJPY)',
  'Still inside the prop firm limits, counting floating losses',
  'Daily stop is set and not hit today',
  'Room to the liquidity target for at least 1:2',
  'No high-impact news in the next 15 min (News tab)',
  'Not trading on FOMO',
];
$('#checklist').innerHTML = CHECKS.map((c, i) => `<li><input type="checkbox" id="c${i}"><label for="c${i}" style="margin:0;color:var(--text);font-size:14px">${c}</label></li>`).join('');
$('#calc').addEventListener('input', e => {
  if (e.target.name === 'pair') $('#calc').elements.pip.value = PIP_HINT[e.target.value][0];
  calc();
});
function calc() {
  const f = $('#calc').elements, bal = +f.bal.value, pct = +f.pct.value, sl = +f.sl.value, pip = +f.pip.value;
  $('#pipHint').textContent = '(' + PIP_HINT[f.pair.value][1] + ')';
  const riskUsd = bal * pct / 100, lots = sl > 0 && pip > 0 ? riskUsd / (sl * pip) : 0;
  const okRisk = pct >= 0.25 && pct <= 0.5;
  $('#calcOut').innerHTML = `<div><span>Risk</span><b>$${riskUsd.toFixed(2)}</b></div>
    <div><span>Lot size</span><b>${lots ? lots.toFixed(2) : '–'}</b></div>
    <div><span>Target for 1:2</span><b>${sl ? (sl * 2).toFixed(1) + ' pips' : '–'}</b></div>
    <div><span>Win at 1:2</span><b class="pos">$${(riskUsd * 2).toFixed(2)}</b></div>
    <div class="full">${okRisk ? '✅ Inside your 0.25–0.50% rule.' : `<span class="neg">⚠️ ${pct}% is outside your 0.25–0.50% rule.</span>`}</div>`;
}

// ---------------------------------------------------------- push notifications
const dlg = $('#notifDlg');
const prefsKeys = ['digest', 'headsup', 'coin'];
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
prefsKeys.forEach(k => { const v = store.get('pref_' + k); if (v !== null) dlg.querySelector(`[name=${k}]`).checked = v === '1'; });

async function pushState() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return isIOS && !standalone ? 'ios' : 'unsupported';
  const reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
  return sub && Notification.permission === 'granted' ? 'on' : Notification.permission === 'denied' ? 'denied' : 'off';
}
async function refreshBell() {
  const s = await pushState();
  $('#bell').classList.toggle('on', s === 'on');
  $('#notifState').textContent = { on: '✅ Notifications are on for this device.', off: 'Notifications are off on this device.',
    denied: 'Notifications are blocked. Allow them for this site in your phone settings.',
    ios: 'Install the app first (see below).', unsupported: 'This browser can’t do push notifications. Try Chrome.' }[s];
  $('#iosHint').hidden = !(isIOS && !standalone);
  $('#enablePush').textContent = s === 'on' ? 'Save' : 'Turn on';
}
$('#bell').onclick = () => { refreshBell(); dlg.showModal(); };
$('#closeDlg').onclick = () => dlg.close();
$('#enablePush').onclick = async () => {
  try {
    if (await Notification.requestPermission() !== 'granted') return refreshBell();
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { key } = await api('push/key');
      const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - key.length % 4) % 4));
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, c => c.charCodeAt(0)) });
    }
    const prefs = Object.fromEntries(prefsKeys.map(k => [k, dlg.querySelector(`[name=${k}]`).checked]));
    prefsKeys.forEach(k => store.set('pref_' + k, prefs[k] ? '1' : '0'));
    await api('push/subscribe', { method: 'POST', body: JSON.stringify({ sub, prefs }) });
  } catch (e) { alert('Could not turn on notifications: ' + e.message); }
  refreshBell();
};
$('#testPush').onclick = () => api('push/test', { method: 'POST' });

// ---------------------------------------------------------- start
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
show();
refreshBell();
setInterval(() => { if (!document.hidden) show(); }, 60000);   // keep the open tab fresh
document.addEventListener('visibilitychange', () => { if (!document.hidden) show(); });
