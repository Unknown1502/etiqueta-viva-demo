// Worker app entry. Static, offline-first, no server logic and no machine translation. Hash routes: #/ , #/p/<productId> , #/r/<productId>/<labelFileId>
import { h } from './dom.js';
import { parseHash } from './route.js';
import { es } from './i18n/es.js';
import { en } from './i18n/en.js';
import { openStore, keyOf } from './store.js';
import { buildIndex, search, normalizeRegNo } from './catalog.js';
import { createSession, propose, confirm, isConfirmedFor, defaultVersion } from './identity.js';
import { savePackage, loadSaved, staleness, refreshCatalog } from './sync.js';
import { buildReader } from './reader.js';
import { audioFor } from './audio.js';
import { suggestFromText } from './ocr.js';

const DATA = 'data/';
const app = { store: null, catalog: null, idx: null, session: createSession(), lang: 'es', online: null, notice: '', persisted: false };
const t = (k) => (app.lang === 'en' ? en : es)[k] || k;
const fetchText = async (u) => { const r = await fetch(u, { cache: 'no-store' }); if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); };
const root = () => document.getElementById('app');

function setCatalog(c) { app.catalog = c; app.idx = c ? buildIndex(c.index) : null; }

async function boot() {
  app.store = await openStore();
  setCatalog(await app.store.getMeta('catalog'));
  window.addEventListener('hashchange', render);
  window.addEventListener('online', () => refresh());
  window.addEventListener('offline', () => { app.online = false; render(); });
  await render();
  await refresh();
  registerWorker();
}

async function refresh() {
  const r = await refreshCatalog({ fetchText, store: app.store, baseUrl: DATA });
  app.online = r.ok;
  if (r.catalog) setCatalog(r.catalog);
  await render();
}

function registerWorker() {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('sw.js').then((reg) => {
    const ask = () => { app.update = reg.waiting; render(); };
    if (reg.waiting && navigator.serviceWorker.controller) ask();
    reg.addEventListener('updatefound', () => reg.installing && reg.installing.addEventListener('statechange', () => { if (reg.waiting && navigator.serviceWorker.controller) ask(); }));
  }).catch(() => { /* the app still works online without a worker */ });
}

function frame(...kids) {
  return h('div', {},
    h('header', { class: 'top' }, h('a', { href: '#/', class: 'brand', text: t('app.title') }),
      h('button', { type: 'button', class: 'lang', onclick: () => { app.lang = app.lang === 'es' ? 'en' : 'es'; render(); }, text: app.lang === 'es' ? t('lang.en') : 'Español' })),
    app.update ? h('div', { class: 'banner info', role: 'status' }, 'Nueva versión disponible. ', h('button', { type: 'button', onclick: () => { app.update.postMessage('SKIP_WAITING'); location.reload(); } }, 'Actualizar')) : null,
    app.store && app.store.kind === 'memory' ? h('div', { class: 'banner warn', role: 'status', text: t('save.memory') }) : null,
    h('main', {}, ...kids),
    h('footer', {}, h('p', { text: t('legal') }), h('p', { text: t('rei.note') }), h('p', { class: 'muted', text: t('offline.testing') + (app.online === false ? ' (sin conexión)' : '') })));
}

async function render() {
  const { route, a, b, query } = parseHash(location.hash);
  app.hashQuery = query;
  let view;
  try { view = route === 'p' ? await identityView(a) : route === 'r' ? await readerView(a, b) : await homeView(); } catch (e) { view = h('p', { class: 'err', text: 'Error: ' + e.message }); }
  root().replaceChildren(frame(view));
  const f = root().querySelector('[data-focus]');
  if (f) f.focus();
}

// ------------------------------------------------------------------ home: search, OCR boundary, saved
async function homeView() {
  const q = new URLSearchParams(location.search).get('q') || '';
  const saved = await app.store.listPackages();
  const input = h('input', { id: 'q', type: 'search', inputmode: 'search', autocomplete: 'off', 'aria-label': t('search.label'), value: q, 'data-focus': true });
  const results = h('div', { id: 'results', 'aria-live': 'polite' });
  const run = () => { results.replaceChildren(resultsView(input.value)); };
  const text = h('textarea', { id: 'ocrtext', rows: '3', 'aria-label': t('ocr.title') });
  const sugg = h('div', { id: 'suggestions', 'aria-live': 'polite' });
  return h('div', {},
    app.catalog ? null : h('p', { class: 'banner warn', text: app.online === false ? t('save.network') : '…' }),
    h('form', { onsubmit: (e) => { e.preventDefault(); run(); } }, h('label', { for: 'q', text: t('search.label') }), input, h('button', { type: 'submit', class: 'primary', text: t('search.button') })), results,
    h('details', {}, h('summary', { text: t('ocr.title') }), h('p', { class: 'muted', text: t('ocr.help') }), text,
      h('button', { type: 'button', id: 'ocrgo', onclick: () => { sugg.replaceChildren(suggestionsView(text.value)); }, text: t('search.button') }), sugg),
    h('h2', { text: t('saved.title') }),
    saved.length ? h('ul', { class: 'list', id: 'saved' }, saved.map((s) => h('li', {}, h('a', { href: `#/p/${encodeURIComponent(s.productId)}`, text: `${s.name} (${s.productId})` }), ` ${t('saved.ok')} ${s.savedAt.slice(0, 10)} `,
      h('button', { type: 'button', onclick: async () => { await app.store.deletePackage(s.key); render(); }, text: t('saved.remove') })))) : h('p', { class: 'muted', text: t('saved.none') }));
}

function productItem(r) {
  const p = r.product;
  return h('li', {}, h('a', { href: `#/p/${encodeURIComponent(p.productId)}`, text: p.name }), h('span', { class: 'muted', text: ` EPA ${p.productId}${r.match === 'ALIAS' ? ' (' + r.matchedOn + ')' : ''}${p.registrant ? ' - ' + p.registrant : ''}` }));
}

function resultsView(q) {
  if (!app.idx) return h('p', { class: 'muted', text: t('search.none') });
  const n = normalizeRegNo(q);
  if (/\d/.test(q) && n.status === 'INVALID' && /^[\d\s.\-\u2010-\u2015\u2212_/]+$/.test(q)) return h('p', { class: 'err', role: 'alert', text: t('search.invalid') });
  const r = search(app.idx, q);
  if (r.kind === 'SLN_UNSUPPORTED') return h('p', { class: 'err', text: t('search.sln') });
  if (r.kind === 'NOT_FOUND' || r.kind === 'EMPTY') return h('p', { class: 'muted', text: r.kind === 'EMPTY' ? '' : t('search.none') });
  return h('div', {}, r.kind === 'AMBIGUOUS' ? h('p', { class: 'banner warn', text: t('search.ambiguous') }) : null, h('h2', { text: t('search.results') }), h('ul', { class: 'list' }, r.results.map(productItem)));
}

function suggestionsView(text) {
  if (!app.idx) return h('p', { class: 'muted', text: t('search.none') });
  const s = suggestFromText(app.idx, text);
  return s.suggestions.length ? h('div', {}, h('p', { class: 'muted', text: t('ocr.suggest') }), h('ul', { class: 'list' }, s.suggestions.map((x) => productItem({ product: x.product, match: 'CURRENT', matchedOn: x.matchedOn })))) : h('p', { class: 'muted', text: t('search.none') });
}

// ------------------------------------------------------------------ identity confirmation (the only way to the reader)
async function identityView(productId) {
  if (!app.idx) return h('p', { class: 'muted', text: t('search.none') });
  const p = app.idx.products.get(productId);
  if (!p) return h('p', { class: 'err', text: t('search.none') });
  const src = app.hashQuery && app.hashQuery.get('qr') === '1' ? 'QR' : 'SEARCH';
  if (app.session.state !== 'PROPOSED' || app.session.proposal.productId !== productId) propose(app.session, p, src);
  const labels = [...p.labels].sort((x, y) => String(y.acceptedDate || '').localeCompare(String(x.acceptedDate || '')));
  const def = defaultVersion(labels);
  const c1 = h('input', { type: 'checkbox', id: 'c1' }), c2 = h('input', { type: 'checkbox', id: 'c2' });
  const sel = h('select', { id: 'ver', 'aria-label': t('identity.version') }, labels.map((l) => h('option', { value: l.labelFileId, text: `${l.acceptedDate || '?'} - ${l.labelFileId}${l === def ? ' (' + t('identity.latest') + ')' : ''}${l.synthetic ? ' [demo]' : ''}` })));
  const err = h('p', { class: 'err', role: 'alert' });
  const go = h('button', { type: 'button', id: 'confirm', class: 'primary', text: t('identity.confirm'), onclick: () => {
    const r = confirm(app.session, { userConfirmed: true, labelFileId: sel.value, checks: { sameName: c1.checked, sameRegNo: c2.checked } });
    if (!r.ok) { err.textContent = t('identity.warn'); return; }
    location.hash = `#/r/${encodeURIComponent(productId)}/${encodeURIComponent(sel.value)}`;
  } });
  return h('div', {}, h('h1', { text: t('identity.title') }), h('p', { class: 'banner warn', text: t('identity.warn') }),
    h('div', { class: 'card' }, h('p', { class: 'big', text: p.name, 'data-focus': true, tabindex: '-1' }), h('p', { text: `EPA ${p.productId}` }), p.registrant ? h('p', { class: 'muted', text: p.registrant }) : null,
      p.aliases && p.aliases.length > 1 ? h('p', { class: 'muted', text: p.aliases.filter((a) => a !== p.productId).join(', ') }) : null),
    h('label', {}, h('span', { text: t('identity.version') }), sel), h('label', { class: 'chk' }, c1, ' ', t('identity.name')), h('label', { class: 'chk' }, c2, ' ', t('identity.regno')), err, go,
    h('p', {}, h('a', { href: '#/', text: t('reader.back') })));
}

// ------------------------------------------------------------------ reader
async function readerView(productId, labelFileId) {
  if (!isConfirmedFor(app.session, labelFileId) || app.session.confirmation.productId !== productId) { location.hash = `#/p/${encodeURIComponent(productId)}`; return h('p', { text: '…' }); }
  const key = keyOf(productId, labelFileId);
  let loaded = await loadSaved(app.store, key);
  const p = app.idx && app.idx.products.get(productId);
  const entry = p && p.labels.find((l) => l.labelFileId === labelFileId);
  const msg = h('p', { id: 'savemsg', 'aria-live': 'polite' });
  if (!loaded.ok && loaded.reason === 'CORRUPT') msg.textContent = t('saved.corrupt');
  if (!loaded.ok && entry) {
    const r = await savePackage({ fetchText, store: app.store, entry, product: p, baseUrl: DATA });
    if (r.ok) loaded = await loadSaved(app.store, key); else msg.textContent = t('save.' + (r.reason === 'NETWORK' ? 'network' : r.reason === 'QUOTA' ? 'quota' : 'integrity'));
  }
  if (!loaded.ok) return h('div', {}, h('p', { class: 'err', text: msg.textContent || t('search.none') }), h('a', { href: '#/', text: t('reader.back') }));
  const vm = buildReader(loaded.pkg, { audioFor: (s) => audioFor(loaded.pkg, s) });
  const st = staleness({ productId, labelFileId, contentHash: loaded.record.contentHash }, app.catalog && app.catalog.index);
  return h('div', {}, h('a', { href: '#/', text: t('reader.back') }),
    vm.banners.includes('synthetic') ? h('div', { class: 'banner danger', role: 'alert', text: t('banner.synthetic') }) : null,
    vm.banners.includes('incomplete') ? h('div', { class: 'banner warn', role: 'alert', text: `${t('banner.incomplete')} (${t('reader.page')} ${vm.unreadablePages.join(', ')})` }) : null,
    st.state === 'STALE' ? h('div', { class: 'banner warn', role: 'alert', text: t('banner.stale') }) : st.state === 'UNKNOWN' ? h('div', { class: 'banner info', text: t('banner.stale.unknown') }) : null,
    h('h1', { text: vm.product.name, 'data-focus': true, tabindex: '-1' }), h('p', { class: 'muted', text: `EPA ${vm.product.productId} - ${vm.label.acceptedDate || ''} - ${vm.label.labelFileId}` }), msg,
    h('p', { class: 'banner info', text: t('reader.read') }),
    vm.groups.map((g) => h('section', { class: 'sec' }, h('h2', { text: g.section.replace('_', ' ') }), g.rows.map(rowView))));
}

function rowView(r) {
  return h('article', { class: 'row s-' + r.status, 'data-status': r.status },
    h('p', { class: 'en', lang: 'en', 'aria-label': t('reader.en') }, r.en),
    r.es ? h('p', { class: 'es', lang: 'es' }, r.es) : h('p', { class: 'none', lang: 'es', text: t('reader.none') }),
    r.es ? h('p', { class: 'src', text: t(r.sourceKey) }) : null,
    h('details', {}, h('summary', { text: t('reader.source') }), h('p', { class: 'muted', text: `${r.id} - ${t('reader.page')} ${r.page} - ${r.status}${r.source ? ' - ' + JSON.stringify(r.source) : ''}` })));
}

boot();
