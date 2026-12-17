'use strict';
/* Edge — app script. Plain JS, no build step. */
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ls = {
  get: k => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
};
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;
const FINE = matchMedia('(pointer: fine)').matches && !REDUCED && innerWidth > 720;
const LOCALE = navigator.language || 'en-GB';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ================================================================ settings: time zone, currency */
const tzAuto = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
let TZ = ls.get('tz') || tzAuto;
const REGION_CUR = { NG: 'NGN', GB: 'GBP', US: 'USD', CA: 'CAD', AU: 'AUD', JP: 'JPY', ZA: 'ZAR', GH: 'GHS', KE: 'KES', IN: 'INR', CH: 'CHF',
  DE: 'EUR', FR: 'EUR', ES: 'EUR', IT: 'EUR', NL: 'EUR', IE: 'EUR', PT: 'EUR', BE: 'EUR', AT: 'EUR', FI: 'EUR' };
const region = (LOCALE.split('-')[1] || '').toUpperCase();
const CURRENCIES = ['USD', 'EUR', 'GBP', 'NGN', 'JPY', 'AUD', 'CAD', 'CHF', 'ZAR', 'GHS', 'KES', 'INR'];

function fmtTime(ms) { return new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(ms); }
function dateKey(ms) { return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms); }
function dayName(ms, long) { return new Intl.DateTimeFormat(LOCALE, { timeZone: TZ, weekday: long ? 'long' : 'short', day: 'numeric', month: 'short' }).format(ms); }
function money(n, cur) {
  try { return new Intl.NumberFormat(LOCALE, { style: 'currency', currency: cur, maximumFractionDigits: n >= 1000 ? 0 : 2 }).format(n); }
  catch { return cur + ' ' + n.toFixed(2); }
}
const usd = n => n == null ? '–' : '$' + (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? Math.round(n / 1e3) + 'k' : Math.round(n));
const pct = n => `${n > 0 ? '+' : n < 0 ? '−' : ''}${Math.abs(n).toFixed(2)}%`;
const ago = ms => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`; };

/* ================================================================ api */
async function api(path, opts = {}) {
  const r = await fetch('/api/' + path, { ...opts, headers: { 'content-type': 'application/json', ...(opts.headers || {}) } });
  if (r.status === 401 && !path.startsWith('auth/')) { await signedOut(); return api(path, opts); }
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `Error ${r.status}`);
  return r.json();
}

/* ================================================================ passkey accounts */
let me = null, waiting = [];
const W = window.SimpleWebAuthnBrowser;
function signedOut() {
  me = null; $('#welcome').hidden = false; document.body.classList.add('out');
  setTimeout(() => $('#name').focus(), 60);
  return new Promise(r => waiting.push(r));
}
function signedIn(user) {
  me = user; $('#welcome').hidden = true; document.body.classList.remove('out');
  if (!ls.get('tz') && me.tz) TZ = me.tz;
  fillMe(); waiting.splice(0).forEach(f => f());
}
function authFail(msg, el) {
  const f = el || $('#signupForm .field');
  f.classList.remove('shake'); void f.offsetWidth; f.classList.add('shake');
  $('#authErr').textContent = msg; $('#authErr').classList.add('show');
}
function passkeyError(e) {
  if (e.name === 'NotAllowedError' || e.name === 'AbortError') return 'Cancelled. Try again when you are ready.';
  if (e.name === 'InvalidStateError') return 'This device already has an Edge passkey. Use Sign in instead.';
  return e.message || 'Something went wrong.';
}
$('#signupForm').addEventListener('submit', async e => {
  e.preventDefault();
  const btn = e.target.querySelector('button'), name = $('#name').value.trim();
  $('#authErr').classList.remove('show');
  if (!name) { $('#signupForm .field').classList.add('bad'); return authFail('Type your name first.'); }
  if (!W?.browserSupportsWebAuthn()) return authFail('This browser cannot use passkeys. Try Chrome or Safari.');
  btn.disabled = true; swapText(btn, 'Creating…');
  try {
    const optionsJSON = await api('auth/register/options', { method: 'POST', body: JSON.stringify({ name, tz: tzAuto }) });
    const att = await W.startRegistration({ optionsJSON });
    const user = await api('auth/register/verify', { method: 'POST', body: JSON.stringify(att) });
    swapText(btn, 'Done'); confetti(btn); signedIn(user); toast(`Welcome, ${user.name}. Pick your pairs and turn alerts on.`);
    setTimeout(() => { $('#bell').click(); }, 700);
  } catch (err) { authFail(passkeyError(err)); }
  btn.disabled = false; setTimeout(() => swapText(btn, 'Create account'), 600);
});
$('#signinBtn').addEventListener('click', async () => {
  const btn = $('#signinBtn'); $('#authErr').classList.remove('show');
  if (!W?.browserSupportsWebAuthn()) return authFail('This browser cannot use passkeys. Try Chrome or Safari.', btn);
  btn.disabled = true; swapText(btn, 'Waiting for your passkey…');
  try {
    const optionsJSON = await api('auth/login/options', { method: 'POST' });
    const asr = await W.startAuthentication({ optionsJSON });
    signedIn(await api('auth/login/verify', { method: 'POST', body: JSON.stringify(asr) }));
    toast(`Welcome back, ${me.name}`);
  } catch (err) { authFail(passkeyError(err), btn); }
  btn.disabled = false; swapText(btn, 'Sign in with a passkey');
});
$('#name').addEventListener('input', () => { $('#authErr').classList.remove('show'); $('#signupForm .field').classList.remove('bad'); });

/* ================================================================ small motion helpers */
function swapText(btn, text) {
  const span = btn.querySelector('span');
  if (!span || span.textContent === text) return;
  if (REDUCED) { span.textContent = text; return; }
  const w0 = btn.getBoundingClientRect().width;
  const prev = span.textContent; span.textContent = text;
  const w1 = btn.getBoundingClientRect().width; span.textContent = prev;
  btn.animate([{ width: w0 + 'px' }, { width: w1 + 'px' }], { duration: 200, easing: 'cubic-bezier(.2,.8,.2,1)' });
  span.animate([{ transform: 'none', opacity: 1 }, { transform: 'translateY(-110%)', opacity: 0 }], { duration: 110, easing: 'ease-in', fill: 'forwards' })
    .finished.then(() => {
      span.textContent = text;
      span.animate([{ transform: 'translateY(110%)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 160, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'forwards' });
    });
}
function countUp(el, to, fmt = v => v.toFixed(0), dur = 900) {
  const from = +el.dataset.v || 0; el.dataset.v = to;
  if (REDUCED || from === to) { el.textContent = fmt(to); return; }
  const t0 = performance.now();
  const step = t => { const k = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - k, 3); el.textContent = fmt(from + (to - from) * e); if (k < 1) requestAnimationFrame(step); };
  requestAnimationFrame(step);
}
const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { e.target._go?.(); io.unobserve(e.target); } }), { threshold: .3 });
function popIn(el, to, fmt, dur) { el.dataset.v = 0; el.textContent = fmt(0); el._go = () => countUp(el, to, fmt, dur); io.observe(el); }

function toast(msg, kind = '') {
  const t = document.createElement('div'); t.className = 'toast ' + kind; t.textContent = msg; t.setAttribute('role', 'status');
  $('#toasts').append(t);
  const close = () => { if (t._c) return; t._c = 1; t.classList.add('out'); setTimeout(() => t.remove(), 240); };
  setTimeout(close, 2600);
  let x0 = null;
  t.addEventListener('pointerdown', e => { x0 = e.clientX; t.setPointerCapture(e.pointerId); });
  t.addEventListener('pointermove', e => { if (x0 != null) t.style.transform = `translateX(${Math.max(0, e.clientX - x0)}px)`; });
  t.addEventListener('pointerup', e => { if (e.clientX - x0 > 60) close(); else t.style.transform = ''; x0 = null; });
}

/* text reveal + letters that lift under the cursor */
function splitTitle(h) {
  if (h.dataset.split) return; h.dataset.split = 1;
  h.innerHTML = h.textContent.trim().split(' ').map(w => `<span class="w"><span>${[...w].map(c => `<span class="ch">${esc(c)}</span>`).join('')}</span></span>`).join(' ');
}
function revealTitle(h) {
  splitTitle(h);
  if (REDUCED) return;
  h.querySelectorAll('.w>span').forEach((s, i) =>
    s.animate([{ transform: 'translateY(105%)', opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 480, delay: i * 45, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'backwards' }));
}
if (FINE) document.addEventListener('mousemove', e => {
  const h = document.querySelector('.screen:not([hidden]) h1'); if (!h) return;
  h.querySelectorAll('.ch').forEach(c => {
    const r = c.getBoundingClientRect(), d = Math.hypot(e.clientX - (r.left + r.width / 2), e.clientY - (r.top + r.height / 2));
    c.style.transform = d < 70 ? `translateY(${-(1 - d / 70) * 6}px)` : '';
  });
}, { passive: true });

/* ================================================================ router */
const SCREENS = ['news', 'coins', 'journal', 'risk'];
let current = null;
function route() {
  const tab = SCREENS.includes(location.hash.slice(1)) ? location.hash.slice(1) : 'news';
  SCREENS.forEach(s => { $('#' + s).hidden = s !== tab; });
  $$('.rail a[data-tab]').forEach(a => { a.classList.toggle('on', a.dataset.tab === tab); a.toggleAttribute('aria-current', a.dataset.tab === tab); });
  if (current !== tab) { revealTitle($('#' + tab + ' h1')); scrollTo(0, 0); }
  current = tab;
  ({ news: loadNews, coins: loadCoins, journal: loadJournal, risk: calc })[tab]();
}
addEventListener('hashchange', route);

/* ================================================================ NEWS: departures board */
const FLAP_CHARS = ' ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:./-%';
let news = null, newsDay = ls.get('newsDay') || 'today', boardFor = null;

function setFlaps(el, text, { cycle = true, max = 99, gold = false } = {}) {
  text = text.toUpperCase().slice(0, max);
  if (el.classList.contains('wrap')) {
    if (el.dataset.t === text) return; el.dataset.t = text;
    el.innerHTML = text.split(' ').map(w => `<span class="fw">${[...w].map(() => '<span class="flap"><b> </b></span>').join('')}</span>`).join('');
    const cells = [...el.querySelectorAll('.flap')], chars = text.replace(/ /g, '');
    cells.forEach((c, i) => spin(c, chars[i], i, cycle, gold));
    return;
  }
  let cells = [...el.children];
  while (cells.length < text.length) { const c = document.createElement('span'); c.className = 'flap'; c.innerHTML = '<b> </b>'; el.append(c); cells.push(c); }
  while (cells.length > text.length) cells.pop().remove();
  cells.forEach((c, i) => {
    c.classList.toggle('sp', text[i] === ' ');
    spin(c, text[i], i, cycle, gold);
  });
}
function spin(c, target, i, cycle, gold) {
  c.classList.toggle('gold', gold);
  const b = c.firstChild;
  if (b.textContent === target) return;
  if (REDUCED || !cycle) { flipTo(c, target); return; }
  const start = Math.max(0, FLAP_CHARS.indexOf(b.textContent));
  const steps = 3 + Math.floor(Math.random() * 5) + (i % 4);
  let n = 0;
  const tick = () => {
    if (n >= steps) { flipTo(c, target); return; }
    flipTo(c, FLAP_CHARS[(start + n * 7 + 1) % FLAP_CHARS.length]); n++;
    setTimeout(tick, 70);
  };
  setTimeout(tick, i * 35);
}
function flipTo(c, ch) { const b = c.firstChild; b.textContent = ch; c.classList.remove('turn'); void c.offsetWidth; c.classList.add('turn'); }

function countdown(ms) {
  let s = Math.max(0, Math.floor((ms - Date.now()) / 1000));
  const d = Math.floor(s / 86400); s %= 86400;
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  const p = n => String(n).padStart(2, '0');
  return d ? `${d}D ${p(h)}:${p(m)}` : `${p(h)}:${p(m)}:${p(x)}`;
}

async function loadNews() {
  if (!news) $('#newsRows').innerHTML = skeletonRows(6);
  try { news = await api('news'); } catch (e) { if (!news) $('#newsRows').innerHTML = errorBox(e, 'loadNews'); return; }
  renderNews();
}
function renderNews() {
  if (!news) return;
  const now = Date.now(), today = dateKey(now), tomorrow = dateKey(now + 864e5);
  const evs = news.events.map(e => ({ ...e, d: dateKey(e.ms), t: fmtTime(e.ms) }));
  const next = evs.find(e => e.impact === 'High' && e.ms > now);

  // board
  if (next) {
    if (boardFor !== next.id) {
      boardFor = next.id;
      setFlaps($('#fTime'), next.t); setFlaps($('#fCur'), next.cur);
      setFlaps($('#fEvent'), next.title, { max: 40 });
      setFlaps($('#fIn'), countdown(next.ms), { gold: true });
      $('#boardWhen').textContent = next.d === today ? 'Today' : next.d === tomorrow ? 'Tomorrow' : dayName(next.ms, true);
      $('#boardFoot').innerHTML = `<span>Moves</span>` + next.pairs.map(p => `<span class="pair ${p === 'XAUUSD' ? 'gold' : ''}">${p}</span>`).join('') +
        (next.forecast ? `<span style="margin-left:auto">Forecast ${esc(next.forecast)} · Previous ${esc(next.previous || '–')}</span>` : '');
    }
  } else if (boardFor !== 'none') {
    boardFor = 'none';
    setFlaps($('#fTime'), '--:--'); setFlaps($('#fCur'), '---'); setFlaps($('#fIn'), '--:--:--', { gold: true });
    setFlaps($('#fEvent'), 'NO MORE HIGH IMPACT THIS WEEK', { max: 40 });
    $('#boardWhen').textContent = ''; $('#boardFoot').innerHTML = '<span>The calendar for next week arrives at the weekend.</span>';
  }
  $('#board')._next = next;

  // finding line
  const todays = evs.filter(e => e.d === today), hi = todays.filter(e => e.impact === 'High'), left = todays.filter(e => e.ms > now);
  $('#newsSub').innerHTML = todays.length
    ? `<b>${hi.length} high</b> and <b>${todays.length - hi.length} medium</b> today for your pairs` +
      (left.length ? `, ${left.length} still to come.` : ', all released.') +
      (hi.some(e => e.cur === 'USD') && me?.pairs.includes('XAUUSD') ? ' <span class="neg">High impact USD today: gold will move.</span>' : '')
    : `No high or medium news today for ${me?.pairs.length ? me.pairs.join(', ') : 'your pairs'}.`;

  // tabs
  $$('.tabs button').forEach(b => b.setAttribute('aria-selected', b.dataset.day === newsDay));
  placeTabLine();

  // rows
  const list = evs.filter(e => newsDay === 'today' ? e.d === today : newsDay === 'tomorrow' ? e.d === tomorrow : e.d >= today);
  if (!list.length) {
    $('#newsRows').innerHTML = `<div class="empty in"><b>Clean charts.</b>No high or medium impact news for your pairs ${newsDay === 'tomorrow' ? 'tomorrow' : newsDay === 'today' ? 'today' : 'for the rest of the week'}.</div>`;
  } else {
    const byDay = {}; list.forEach(e => (byDay[e.d] ||= []).push(e));
    let i = 0;
    $('#newsRows').innerHTML = Object.entries(byDay).map(([d, l]) =>
      (newsDay === 'week' ? `<div class="day">${d === today ? 'Today' : d === tomorrow ? 'Tomorrow' : dayName(l[0].ms, true)}</div>` : '') +
      l.map(e => `<div class="ev ${e.impact} ${e.ms < now ? 'past' : ''} ${next && e.id === next.id ? 'next' : ''} in" style="animation-delay:${Math.min(i++, 12) * 30}ms">
        <span class="t">${e.t}<small>${e.cur}</small></span><span class="c">${e.cur}</span><i class="imp" title="${e.impact} impact"></i>
        <span><span class="title">${esc(e.title)}</span><span class="pairs">${e.pairs.join(' · ')}</span>
          <span class="fp">${e.forecast ? 'Forecast ' + esc(e.forecast) + ' · ' : ''}${e.previous ? 'Prev ' + esc(e.previous) : ''}</span></span>
        <span class="f">Forecast<b>${esc(e.forecast) || '–'}</b></span><span class="p">Previous<b>${esc(e.previous) || '–'}</b></span></div>`).join('')
    ).join('');
  }
}
function placeTabLine() {
  const on = $(`.tabs button[data-day="${newsDay}"]`), line = $('.tab-line'), bar = $('.tabs');
  if (!on || !bar.offsetWidth) return;
  line.style.width = on.offsetWidth + 'px';
  line.style.transform = `translateX(${on.offsetLeft}px)`;
}
$$('.tabs button').forEach(b => b.addEventListener('click', () => { newsDay = b.dataset.day; ls.set('newsDay', newsDay); renderNews(); }));
addEventListener('resize', () => { placeTabLine(); const c = $('#curve'); if (c._t && current === 'journal' && Math.abs(c.clientWidth - c._w) > 40) drawCurve(c._t, true); });
setInterval(() => {
  const n = $('#board')._next;
  if (n && current === 'news') { if (n.ms <= Date.now()) { boardFor = null; renderNews(); } else setFlaps($('#fIn'), countdown(n.ms), { cycle: false, gold: true }); }
}, 1000);

/* ================================================================ COINS */
let coinsData = null;
async function loadCoins() {
  if (!coinsData) { $('#coinList').innerHTML = skeletonRows(5, true); $('#coinSub').innerHTML = '<span class="shimmer">Scanning new coins…</span>'; }
  try { coinsData = await api('coins'); } catch (e) { if (!coinsData) $('#coinList').innerHTML = errorBox(e, 'loadCoins'); return; }
  const d = coinsData, f = $('#filters');
  for (const [k, v] of Object.entries(d.filters)) if (f.elements[k] && document.activeElement !== f.elements[k]) f.elements[k].value = v;
  const chains = d.chains.map(c => c === 'solana' ? 'Solana' : 'Ethereum').join(' and ');
  $('#coinSub').innerHTML = d.day && d.day.checked
    ? `<b>${d.day.passed} of ${d.day.checked}</b> new ${chains} coins passed your filters and the safety checks in the last 24 hours. Last scan ${ago(d.status.at)}.`
    : d.status.at ? `Watching ${chains}. Last scan ${ago(d.status.at)}.` : '<span class="shimmer">Scanning new coins…</span>';
  const open = new Set($$('.coin.open').map(x => x.dataset.id));
  $('#coinList').innerHTML = d.coins.length ? d.coins.map((c, i) => {
    const flags = c.reasons.length ? c.reasons.map(r => `<li>${esc(r)}</li>`).join('') : '<li class="ok">No red flags found by the safety check</li>';
    return `<div class="coin in ${open.has(c.id) ? 'open' : ''}" data-id="${esc(c.id)}" style="animation-delay:${Math.min(i, 10) * 30}ms">
      <button class="coin-row" type="button" aria-expanded="${open.has(c.id)}">
        <span class="id">${c.icon ? `<img src="${esc(c.icon)}" alt="" loading="lazy">` : `<span class="ph">${esc((c.symbol || '?')[0])}</span>`}
          <span class="nm"><b>${esc(c.symbol)}</b><span>${esc(c.name)} · ${c.chain === 'solana' ? 'Solana' : 'Ethereum'} · found ${ago(c.at)}</span></span></span>
        <span class="r">${c.ageHours}h</span><span class="r">${usd(c.liquidity)}</span><span class="r">${usd(c.volumeH1)}</span>
        <span class="r">${c.buysH1} / ${c.sellsH1}</span><span class="r risk"><span class="pill ${c.risk}">${c.risk[0].toUpperCase() + c.risk.slice(1)}</span></span>
        <span class="line2">${c.ageHours}h old · Liq ${usd(c.liquidity)} · Vol 1h ${usd(c.volumeH1)} · ${c.buysH1} buys / ${c.sellsH1} sells</span>
      </button>
      <div class="coin-more"><div><div class="inner">
        <ul>${flags}${c.marketCap ? `<li class="ok">Market cap ${usd(c.marketCap)}${c.changeH1 != null ? `, ${pct(c.changeH1)} in 1h` : ''}</li>` : ''}</ul>
        <div class="links"><a class="more" href="${esc(c.url)}" target="_blank" rel="noopener">Open chart <svg viewBox="0 0 24 24"><use href="#i-arrow"/></svg></a>
          ${c.links.map(l => `<a class="more" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)} <svg viewBox="0 0 24 24"><use href="#i-arrow"/></svg></a>`).join('')}
          <button class="copy" type="button" data-copy="${esc(c.address)}"><span class="ic"><svg class="a" viewBox="0 0 24 24"><use href="#i-copy"/></svg><svg class="b" viewBox="0 0 24 24"><use href="#i-tick"/></svg></span>${esc(c.address.slice(0, 4))}…${esc(c.address.slice(-4))}</button></div>
      </div></div></div></div>`;
  }).join('') : `<div class="empty"><b>Nothing has passed yet.</b>Coins that clear your filters and the safety checks land here and on your phone the moment they do.</div>`;
}
$('#coinList').addEventListener('click', e => {
  const cp = e.target.closest('.copy');
  if (cp) {
    navigator.clipboard?.writeText(cp.dataset.copy).then(() => toast('Address copied')).catch(() => toast('Copy failed', 'err'));
    cp.classList.add('done'); setTimeout(() => cp.classList.remove('done'), 1600); return;
  }
  const row = e.target.closest('.coin-row'); if (!row) return;
  const c = row.parentElement; c.classList.toggle('open'); row.setAttribute('aria-expanded', c.classList.contains('open'));
});
const fBtn = $('#filterBtn'), fMenu = $('#filters');
function menu(open) {
  fMenu.classList.toggle('open', open); fBtn.setAttribute('aria-expanded', open);
  fMenu.querySelectorAll('.field').forEach((f, i) => { f.style.transitionDelay = open ? `${60 + i * 30}ms` : '0ms'; });
}
fBtn.addEventListener('click', e => { e.stopPropagation(); menu(!fMenu.classList.contains('open')); });
document.addEventListener('click', e => { if (!e.target.closest('.menu-wrap')) menu(false); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') menu(false); });
fMenu.addEventListener('submit', async e => {
  e.preventDefault();
  const btn = fMenu.querySelector('button');
  swapText(btn, 'Saving…');
  try {
    await api('filters', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(fMenu))) });
    swapText(btn, 'Saved'); toast('Filters saved. New coins use them from the next scan.');
    setTimeout(() => { menu(false); swapText(btn, 'Save filters'); }, 700);
  } catch (err) { swapText(btn, 'Save filters'); toast(err.message, 'err'); }
});

/* ================================================================ JOURNAL */
async function loadJournal() {
  if (!$('#kpis').children.length) $('#kpis').innerHTML = [1, 2, 3, 4].map(() => '<div><div class="sk" style="width:60%"></div><div class="sk" style="height:28px;margin-top:10px"></div></div>').join('');
  let j; try { j = await api('journal'); } catch (e) { $('#kpis').innerHTML = errorBox(e, 'loadJournal'); return; }
  const none = !!j.none;
  $('#connect').hidden = !none; ['#kpis', '#curvePanel', '#tradesTitle', '#tradesWrap', '#syncBtn'].forEach(x => { $(x).hidden = none; });
  if (none) { $('#jSub').textContent = 'Connect your Notion journal to see your win rate, your FOMO cost and your rule breaks.'; $('#jMeta').textContent = ''; return; }
  const t = j.trades || [];
  const sum = a => a.reduce((s, x) => s + x.pnl, 0);
  const wins = t.filter(x => x.outcome === 'WIN'), losses = t.filter(x => x.outcome === 'LOSS');
  const net = +sum(t).toFixed(2), fomo = t.filter(x => /fomo/i.test(x.psychology)), calm = t.filter(x => !/fomo/i.test(x.psychology));
  const breaks = losses.filter(x => x.pnl < -0.5);
  const avgW = wins.length ? sum(wins) / wins.length : 0, avgL = losses.length ? sum(losses) / losses.length : 0;

  $('#jSub').innerHTML = t.length
    ? (fomo.length ? `FOMO trades: <b class="${sum(fomo) < 0 ? 'neg' : 'pos'}">${pct(sum(fomo))}</b> across ${fomo.length}. Without FOMO: <b class="${sum(calm) < 0 ? 'neg' : 'pos'}">${pct(sum(calm))}</b> across ${calm.length}.` : '')
      + (breaks.length ? ` ${breaks.length} losses went past your 0.5% risk rule.` : '')
    : 'No trades in the journal yet.';

  $('#kpis').innerHTML = `
    <div class="kpi lead"><small>Net PnL, account %</small><b class="${net < 0 ? 'neg' : 'pos'}" id="kNet"></b><span>${t.length ? `${t[0].date} to ${t[t.length - 1].date}` : '–'}</span></div>
    <div class="kpi"><small>Win rate</small><b id="kWin"></b><span>${wins.length} wins, ${losses.length} losses, ${t.length - wins.length - losses.length} breakeven</span></div>
    <div class="kpi"><small>Average win</small><b class="pos" id="kAw"></b><span>per winning trade</span></div>
    <div class="kpi"><small>Average loss</small><b class="neg" id="kAl"></b><span>per losing trade</span></div>`;
  popIn($('#kNet'), net, pct); popIn($('#kWin'), t.length ? wins.length / t.length * 100 : 0, v => Math.round(v) + '%');
  popIn($('#kAw'), avgW, pct); popIn($('#kAl'), avgL, pct);

  drawCurve(t);
  $('#trades').innerHTML = `<thead><tr><th>Date</th><th>Pair</th><th class="m">Setup</th><th class="m">Psychology</th><th class="r">Result</th></tr></thead><tbody>` +
    [...t].reverse().map(x => `<tr><td class="d">${esc(x.date)}</td><td class="pr"><b>${esc(x.pair)}</b> <span class="dim">${esc(x.side)}</span></td>
      <td class="m dim">${esc(x.setup) || '–'}</td>
      <td class="m">${x.psychology.split(',').filter(Boolean).map(p => `<span class="tag ${/fomo/i.test(p) ? 'fomo' : ''}">${esc(p.trim())}</span>`).join('')}</td>
      <td class="r ${x.pnl < 0 ? 'neg' : x.pnl > 0 ? 'pos' : ''}">${pct(x.pnl)}</td>
      <td class="sub2">${esc(x.date)} · ${esc(x.setup) || 'No setup'} · ${esc(x.psychology)}</td></tr>`).join('') + '</tbody>';
  $('#jMeta').textContent = j.at ? `${j.source === 'notion' ? 'Synced from Notion' : 'Saved copy, Notion not reachable'} ${ago(j.at)}. Syncs every 30 minutes.` : '';
}
function drawCurve(t, still) {
  const el = $('#curve');
  if (t.length < 2) { el.innerHTML = '<div class="empty">The curve appears after two trades.</div>'; return; }
  el._t = t;
  const W = Math.max(300, Math.round(el.clientWidth || 900)), H = W < 600 ? 210 : 260, L = 44, R = 12, T = 12, B = 30;
  let run = 0; const pts = [{ v: 0, d: t[0].date, x: null }].concat(t.map(x => ({ v: (run += x.pnl), d: x.date, brk: x.pnl < -0.5, pnl: x.pnl })));
  const lo = Math.min(0, ...pts.map(p => p.v)), hi = Math.max(0, ...pts.map(p => p.v));
  const step = Math.max(1, Math.ceil((hi - lo) / 4)), y0 = Math.floor(lo / step) * step, y1 = Math.ceil(hi / step) * step || step;
  const X = i => L + i * (W - L - R) / (pts.length - 1), Y = v => T + (y1 - v) * (H - T - B) / (y1 - y0);
  let g = '';
  for (let v = y0; v <= y1 + 1e-9; v += step) g += `<line class="${v === 0 ? 'zero' : 'grid'}" x1="${L}" x2="${W - R}" y1="${Y(v)}" y2="${Y(v)}"/><text x="${L - 8}" y="${Y(v) + 4}" text-anchor="end">${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v)}%</text>`;
  const ticks = [0, Math.floor((pts.length - 1) / 2), pts.length - 1];
  ticks.forEach(i => { g += `<text x="${X(i)}" y="${H - 8}" text-anchor="${i === 0 ? 'start' : i === pts.length - 1 ? 'end' : 'middle'}">${pts[i].d.slice(5)}</text>`; });
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${X(i).toFixed(1)} ${Y(p.v).toFixed(1)}`).join(' ');
  const dots = pts.map((p, i) => p.brk ? `<circle class="brk" cx="${X(i)}" cy="${Y(p.v)}" r="5"><title>${p.d}: ${pct(p.pnl)}</title></circle>` : '').join('');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Running PnL from ${pts[0].d} to ${pts[pts.length - 1].d}, ending at ${pct(run)}">${g}<path class="line" d="${d}"/>${dots}</svg>`;
  el._w = el.clientWidth;
  const path = el.querySelector('.line'); path.style.setProperty('--len', Math.ceil(path.getTotalLength()));
  if (still) path.style.animation = 'none', path.style.strokeDashoffset = 0;
}
$('#syncBtn').addEventListener('click', async () => {
  const b = $('#syncBtn'); b.disabled = true; swapText(b, 'Syncing…');
  try { await api('journal/sync', { method: 'POST' }); swapText(b, 'Synced'); await loadJournal(); }
  catch (e) { toast(e.message, 'err'); swapText(b, 'Sync Notion'); }
  setTimeout(() => { swapText(b, 'Sync Notion'); b.disabled = false; }, 1400);
});

/* ================================================================ RISK */
const pipFor = p => PIP_USD[p] || (p.endsWith('USD') ? [10, 'About $10 a pip on a standard lot for USD-quoted pairs.'] : [10, `Check what one pip on ${p} is worth on your broker today and enter it here.`]);
const PIP_USD = { GBPUSD: [10, 'About $10 a pip on a standard lot for USD-quoted pairs.'], AUDUSD: [10, 'About $10 a pip on a standard lot for USD-quoted pairs.'],
  GBPJPY: [6.5, 'Roughly ¥1,000 per lot, so about $6.50. Check your broker for today’s value.'],
  EURAUD: [6.5, 'A$10 per lot, so about $6.50. Check your broker for today’s value.'],
  XAUUSD: [10, 'On 100 oz a $0.10 move is $10. Check how your broker counts pips on gold.'] };
const CHECKS = [
  'The stop sits at a clear invalidation level', 'Lot size comes from the stop distance, not a guess', 'Risk is 0.25 to 0.50%, no raising it to win back losses',
  'Checked correlated open trades, such as GBPUSD with GBPJPY', 'Still inside the prop firm limits, counting floating losses', 'Daily stop is set and not hit today',
  'Room to the liquidity target for at least 1:2', 'No high impact news in the next 15 minutes', 'Not trading on FOMO',
];
const curSel = $('#curSel');
curSel.innerHTML = CURRENCIES.map(c => `<option>${c}</option>`).join('');
curSel.value = ls.get('cur') || REGION_CUR[region] || 'USD';
const todayKey = 'checks-' + new Date().toISOString().slice(0, 10);
const saved = JSON.parse(ls.get(todayKey) || '[]');
$('#checklist').innerHTML = CHECKS.map((c, i) => `<li><label class="check"><input type="checkbox" data-i="${i}" ${saved.includes(i) ? 'checked' : ''}><svg viewBox="0 0 20 20" aria-hidden="true"><rect x="1" y="1" width="18" height="18" rx="4"/><path d="M5 10.5l3.2 3.2L15 6.5"/></svg><span>${c}</span></label></li>`).join('');
function updateCount(celebrate) {
  const boxes = $$('#checklist input'), n = boxes.filter(b => b.checked).length;
  $('#checkCount').textContent = `${n} of ${boxes.length}`;
  ls.set(todayKey, JSON.stringify(boxes.filter(b => b.checked).map(b => +b.dataset.i)));
  if (celebrate && n === boxes.length) { confetti(celebrate); toast('All clear. Take the trade on your terms.'); }
}
$('#checklist').addEventListener('change', e => updateCount(e.target.checked ? e.target.closest('label') : null));
updateCount();
$('#calc').addEventListener('input', e => {
  if (e.target.name === 'pair' && curSel.value === 'USD') $('#calc').elements.pip.value = pipFor(e.target.value)[0];
  if (e.target.name === 'cur') ls.set('cur', curSel.value);
  calc();
});
function calc() {
  const f = $('#calc').elements, cur = curSel.value;
  const bal = +f.bal.value, p = +f.pct.value, sl = +f.sl.value, pip = +f.pip.value;
  $('#pipLabel').textContent = `Pip value per 1 lot, ${cur}`;
  $('#pipHint').textContent = cur === 'USD' ? pipFor(f.pair.value)[1] : `Enter what one pip on ${f.pair.value} is worth in ${cur} on your broker.`;
  const risk = bal * p / 100, lots = sl > 0 && pip > 0 ? risk / (sl * pip) : 0;
  countUp($('#oLots'), lots, v => v.toFixed(2), 500);
  const big = innerWidth > 720, tpH = big ? 150 : 80, slH = sl > 0 ? (big ? 75 : 40) : 0;
  $('#ladder').style.height = (tpH + slH) + 'px';
  $('#lzTp').style.cssText = `top:0;height:${tpH}px`; $('#lzSl').style.cssText = `top:${tpH}px;height:${slH}px`;
  $('#lzEntry').style.top = tpH + 'px';
  $('#lbTp').style.top = (tpH / 2 - 10) + 'px'; $('#lbTp').querySelector('b').textContent = sl ? `+${(sl * 2).toFixed(1)} pips · ${money(risk * 2, cur)}` : '–';
  $('#lbSl').style.top = (tpH + slH / 2 - 10) + 'px'; $('#lbSl').querySelector('b').textContent = sl ? `−${sl} pips · ${money(risk, cur)}` : '–';
  const ok = p >= 0.25 && p <= 0.5;
  $('#oVerdict').innerHTML = !p ? '' : ok ? `<span class="pos">Inside your 0.25 to 0.50% rule.</span>` : `<span class="neg">${p}% is outside your 0.25 to 0.50% rule.</span>`;
}

/* confetti: 50 particles in the brand colours, about 1.2s */
function confetti(from) {
  if (REDUCED) return;
  const cv = $('#confetti'), ctx = cv.getContext('2d'), dpr = devicePixelRatio || 1;
  cv.width = innerWidth * dpr; cv.height = innerHeight * dpr; ctx.scale(dpr, dpr);
  const r = from.getBoundingClientRect(), ox = r.left + 10, oy = r.top + 10;
  const cols = ['#d9a441', '#f2f2f3', '#44a282', '#e5566f'];
  const ps = Array.from({ length: 50 }, () => ({ x: ox, y: oy, vx: (Math.random() - .3) * 9, vy: -Math.random() * 9 - 3, s: 4 + Math.random() * 4, c: cols[Math.random() * 4 | 0], a: Math.random() * 6, va: (Math.random() - .5) * .4 }));
  const t0 = performance.now();
  (function frame(t) {
    const k = (t - t0) / 1200; ctx.clearRect(0, 0, innerWidth, innerHeight);
    if (k >= 1) return;
    ps.forEach(p => { p.vy += .35; p.x += p.vx; p.y += p.vy; p.a += p.va; ctx.save(); ctx.globalAlpha = 1 - k; ctx.translate(p.x, p.y); ctx.rotate(p.a); ctx.fillStyle = p.c; ctx.fillRect(-p.s / 2, -p.s / 4, p.s, p.s / 2); ctx.restore(); });
    requestAnimationFrame(frame);
  })(t0);
}

/* ================================================================ alerts sheet + push */
const sheet = $('#sheet'), KINDS = ['digest', 'headsup', 'coin'];
function fillMe() {
  if (!me) return;
  $('#meName').textContent = me.name; $('#meAvatar').textContent = me.name[0].toUpperCase();
  $('#meSub').textContent = me.devices ? `Alerts go to ${me.devices} device${me.devices > 1 ? 's' : ''}` : 'No device gets alerts yet';
  KINDS.forEach(k => { sheet.querySelector(`[name=${k}]`).checked = me.prefs[k] !== false; });
  $('#pairChips').innerHTML = me.allPairs.map(p => `<button type="button" class="chip" aria-pressed="${me.pairs.includes(p)}" data-p="${p}">${p}</button>`).join('');
  if (document.activeElement !== $('#notionUrl')) $('#notionUrl').value = me.notionUrl;
  const sel = $('#calc').elements.pair, keep = sel.value;
  sel.innerHTML = (me.pairs.length ? me.pairs : me.allPairs).map(p => `<option>${p}</option>`).join('');
  if ([...sel.options].some(o => o.value === keep)) sel.value = keep;
  tzSel.value = ls.get('tz') || '';
}
let pairTimer;
$('#pairChips').addEventListener('click', e => {
  const c = e.target.closest('.chip'); if (!c) return;
  c.setAttribute('aria-pressed', c.getAttribute('aria-pressed') !== 'true');
  clearTimeout(pairTimer);
  pairTimer = setTimeout(async () => {
    const pairs = $$('#pairChips .chip[aria-pressed=true]').map(x => x.dataset.p);
    try { me = await api('me', { method: 'POST', body: JSON.stringify({ pairs }) }); news = null; boardFor = null; fillMe(); toast('Pairs saved'); if (current === 'news') loadNews(); }
    catch (err) { toast(err.message, 'err'); }
  }, 600);
});
KINDS.forEach(k => sheet.querySelector(`[name=${k}]`).addEventListener('change', async e => {
  try { me = await api('me', { method: 'POST', body: JSON.stringify({ prefs: { [k]: e.target.checked } }) }); } catch (err) { toast(err.message, 'err'); }
}));
async function saveNotion(url, btn, errEl) {
  errEl.classList.remove('show'); swapText(btn, 'Checking…'); btn.disabled = true;
  try {
    me = await api('me', { method: 'POST', body: JSON.stringify({ notionUrl: url.trim() }) });
    swapText(btn, url.trim() ? 'Connected' : 'Removed'); toast(url.trim() ? 'Journal connected' : 'Journal link removed'); fillMe();
    if (current === 'journal') loadJournal();
  } catch (err) {
    errEl.textContent = err.message; errEl.classList.add('show');
    const f = btn.parentElement.querySelector('input') || $('#notionUrl'); f.classList.remove('shake'); void f.offsetWidth; f.classList.add('shake');
  }
  btn.disabled = false; setTimeout(() => swapText(btn, btn.id === 'notionSave' ? 'Save link' : 'Connect'), 1200);
}
$('#notionSave').addEventListener('click', () => saveNotion($('#notionUrl').value, $('#notionSave'), $('#notionErr')));
$('#connect').addEventListener('submit', e => { e.preventDefault(); saveNotion($('#connectUrl').value, $('#connect button'), $('#connectErr')); });
$('#signOut').addEventListener('click', async () => {
  try {
    const reg = await navigator.serviceWorker?.ready, sub = await reg?.pushManager?.getSubscription();
    if (sub) { await api('push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {}); await sub.unsubscribe(); }
  } catch {}
  await fetch('/api/auth/logout', { method: 'POST' });
  sheet.close(); news = null; coinsData = null; boardFor = null; $('#kpis').innerHTML = '';
  signedOut().then(route);
});
const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent);
const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
const tzSel = $('#tzSel');
const zones = (Intl.supportedValuesOf ? Intl.supportedValuesOf('timeZone') : [tzAuto]);
tzSel.innerHTML = `<option value="">Automatic (${tzAuto.replace(/_/g, ' ')})</option>` + zones.map(z => `<option value="${z}">${z.replace(/_/g, ' ')}</option>`).join('');
tzSel.value = ls.get('tz') || '';
tzSel.addEventListener('change', () => { ls.set('tz', tzSel.value); TZ = tzSel.value || tzAuto; boardFor = null; renderNews(); api('me', { method: 'POST', body: JSON.stringify({ tz: TZ }) }).catch(() => {}); toast('Times now show in ' + TZ.replace(/_/g, ' ')); });

async function pushState() {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return isIOS && !standalone ? 'ios' : 'unsupported';
  const reg = await navigator.serviceWorker.ready, sub = await reg.pushManager.getSubscription();
  return sub && Notification.permission === 'granted' ? 'on' : Notification.permission === 'denied' ? 'denied' : 'off';
}
async function refreshPush() {
  const s = await pushState();
  $('#bell').classList.toggle('off', s !== 'on');
  const ps = $('#pushState'); ps.classList.toggle('on', s === 'on');
  $('#pushText').textContent = { on: 'Alerts are on for this device, for you only.', off: 'Alerts are off on this device.', denied: 'Alerts are blocked. Allow notifications for this site in your phone settings.',
    ios: 'Add Edge to your home screen first.', unsupported: 'This browser cannot show alerts. Try Chrome.' }[s];
  $('#iosHint').hidden = !(isIOS && !standalone);
  swapText($('#enablePush'), s === 'on' ? 'Save' : 'Turn on');
  return s;
}
$('#bell').addEventListener('click', () => { refreshPush(); sheet.showModal(); });
sheet.addEventListener('click', e => { if (e.target === sheet) sheet.close(); });
$('#enablePush').addEventListener('click', async () => {
  const b = $('#enablePush'); swapText(b, 'Turning on…');
  try {
    if (await Notification.requestPermission() !== 'granted') { refreshPush(); return; }
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { key } = await api('push/key');
      const raw = atob(key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - key.length % 4) % 4));
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, c => c.charCodeAt(0)) });
    }
    const prefs = Object.fromEntries(KINDS.map(k => [k, sheet.querySelector(`[name=${k}]`).checked]));
    me = await api('push/subscribe', { method: 'POST', body: JSON.stringify({ sub, prefs }) }); fillMe();
    const ps = $('#pushState'); ps.classList.remove('on'); void ps.offsetWidth;
    await refreshPush(); toast('Alerts saved');
  } catch (e) { toast('Could not turn on alerts: ' + e.message, 'err'); refreshPush(); }
});
$('#testPush').addEventListener('click', async () => {
  const b = $('#testPush'); b.disabled = true; swapText(b, 'Sending…');
  try { const r = await api('push/test', { method: 'POST' }); swapText(b, r.devices ? 'Sent' : 'No devices'); if (!r.devices) toast('Turn alerts on for this device first.'); } catch (e) { toast(e.message, 'err'); swapText(b, 'Send test'); }
  setTimeout(() => { swapText(b, 'Send test'); b.disabled = false; }, 1800);
});

/* ================================================================ shared states */
function skeletonRows(n, coin) {
  return Array.from({ length: n }, (_, i) => `<div style="display:grid;grid-template-columns:${coin ? '28px 1fr 80px' : '56px 1fr 90px'};gap:14px;align-items:center;min-height:${coin ? 56 : 42}px;border-bottom:1px solid var(--border)">
    <div class="sk" ${coin ? 'style="height:28px;border-radius:50%"' : ''}></div><div class="sk" style="width:${55 + (i * 17) % 35}%"></div><div class="sk"></div></div>`).join('');
}
function errorBox(e, fn) { return `<div class="empty"><b>Could not load this.</b>${esc(e.message)}. <button class="more" type="button" onclick="${fn}()">Try again <svg viewBox="0 0 24 24"><use href="#i-arrow"/></svg></button></div>`; }

/* ================================================================ desktop-only movement */
if (FINE) {
  const ring = $('.ring'); let rx = -100, ry = -100, tx = -100, ty = -100;
  document.addEventListener('mousemove', e => { tx = e.clientX; ty = e.clientY; ring.style.opacity = 1;
    ring.classList.toggle('big', !!e.target.closest('a,button,select,input,label.check,.coin-row')); }, { passive: true });
  document.addEventListener('mouseleave', () => { ring.style.opacity = 0; });
  (function loop() { rx += (tx - rx) * .22; ry += (ty - ry) * .22; ring.style.transform = `translate(${rx}px,${ry}px)`; requestAnimationFrame(loop); })();

  $$('.tilt').forEach(card => {
    card.addEventListener('mousemove', e => {
      const r = card.getBoundingClientRect(), px = (e.clientX - r.left) / r.width, py = (e.clientY - r.top) / r.height;
      card.style.transition = 'transform .08s linear';
      card.style.transform = `perspective(800px) rotateX(${(.5 - py) * 8}deg) rotateY(${(px - .5) * 8}deg)`;
      card.style.setProperty('--gx', px * 100 + '%'); card.style.setProperty('--gy', py * 100 + '%');
    });
    card.addEventListener('mouseleave', () => { card.style.transition = 'transform .5s cubic-bezier(.34,1.56,.64,1)'; card.style.transform = ''; });
  });

  document.addEventListener('mousemove', e => {
    $$('.btn').forEach(b => {
      const r = b.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height / 2, d = Math.hypot(e.clientX - cx, e.clientY - cy);
      b.style.translate = d < 80 ? `${(e.clientX - cx) * .12}px ${(e.clientY - cy) * .2}px` : '';
    });
  }, { passive: true });

  const bar = $('.progress i');
  addEventListener('scroll', () => { const h = document.documentElement.scrollHeight - innerHeight; bar.style.transform = `scaleX(${h > 0 ? scrollY / h : 0})`; }, { passive: true });
}

/* ================================================================ start */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js');
(async () => {
  try { const r = await fetch('/api/me'); if (r.ok) signedIn(await r.json()); else await signedOut(); }
  catch { toast('No connection. Showing what was saved.', 'err'); }
  route(); refreshPush();
})();
setInterval(() => { if (me && !document.hidden && current !== 'risk') route(); }, 60000);
document.addEventListener('visibilitychange', () => { if (me && !document.hidden) route(); });
