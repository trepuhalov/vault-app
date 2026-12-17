'use strict';

/*
 * Vault — балансы в трёх валютах.
 *
 * Где лежат данные:
 *   - Источник правды — файл data.json в приватном репозитории GitHub
 *     ({ balances: {eur, usd, uah}, updatedAt }), читается и пишется через GitHub API.
 *   - На устройстве: последняя известная копия (vault.v1) — чтобы всё открывалось
 *     мгновенно и офлайн; очередь несинхронизированных изменений (vault.pending);
 *     адрес репозитория и токен (vault.gh).
 *
 * Изменения хранятся как дельты (+100 USD), а не как итоговые суммы: если файл
 * успел поменяться с другого устройства, дельты просто применяются поверх свежей версии.
 */

const USER_NAME = 'Руслан';
const DEFAULT_REPO = 'trepuhalov/vault';
const DATA_PATH = 'data.json';

const KEY_DATA = 'vault.v1';
const KEY_SHA = 'vault.sha';
const KEY_PENDING = 'vault.pending';
const KEY_GH = 'vault.gh';
const KEY_PIN = 'vault.pin';        // { salt, hash, iter } — сам PIN не хранится
const KEY_ACTIVE = 'vault.active';  // когда последний раз пользовались (для 5 минут)
const KEY_PIN_FAIL = 'vault.pinFail';
const KEY_FORECAST = 'vault.forecast'; // false — прогноз выключен в настройках
const KEY_HIDDEN = 'vault.hidden'; // скрытые на главном экране валюты, например ["uah"]

const PIN_LEN = 4;
const LOCK_AFTER_MS = 5 * 60 * 1000;
const PIN_MAX_TRIES = 5;
const PIN_PAUSE_MS = 30 * 1000;

const ORDER = ['eur', 'usd', 'uah'];
const CUR = {
  eur: { symbol: '€', name: 'Евро', code: 'EUR', icon: '', chip: '', aria: 'в евро' },
  usd: { symbol: '$', name: 'Доллар США', code: 'USD', icon: 'cur-icon--accent', chip: 'chip--usd', aria: 'в долларах' },
  uah: { symbol: '₴', name: 'Гривна', code: 'UAH', icon: 'cur-icon--white', chip: '', aria: 'в гривнах', noForecast: true },
};
const MONTHS = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

const fmtFull = new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtShort = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const round2 = (x) => Math.round(x * 100) / 100;

/* ---------- localStorage ---------- */

function load(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch (e) {
    return fallback;
  }
}

function store(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch (e) { /* приватный режим или переполнение — живём в памяти */ }
}

function emptyData() {
  return { balances: { eur: 0, usd: 0, uah: 0 }, updatedAt: null, historyStart: null, history: [] };
}

const HISTORY_MAX = 2000; // ~ несколько лет ежедневных операций; старое отрезаем

function normalize(d) {
  const out = emptyData();
  if (d && typeof d === 'object') {
    const b = d.balances || {};
    for (const k of ORDER) {
      const n = Number(b[k]);
      out.balances[k] = Number.isFinite(n) ? round2(n) : 0;
    }
    if (typeof d.updatedAt === 'string') out.updatedAt = d.updatedAt;
    if (typeof d.historyStart === 'string') out.historyStart = d.historyStart;
    if (Array.isArray(d.history)) {
      out.history = d.history.filter((h) => h && ORDER.includes(h.cur) &&
        Number.isFinite(h.delta) && typeof h.at === 'string');
    }
  }
  return out;
}

/* ---------- Состояние ---------- */

let base = normalize(load(KEY_DATA, null)); // последняя версия с GitHub
let sha = load(KEY_SHA, null);
let pending = Array.isArray(load(KEY_PENDING, [])) ? load(KEY_PENDING, []) : [];
let gh = load(KEY_GH, null);
let hidden = Array.isArray(load(KEY_HIDDEN, [])) ? load(KEY_HIDDEN, []).filter((k) => ORDER.includes(k)) : [];
if (hidden.length >= ORDER.length) hidden = [];

let forecastOn = load(KEY_FORECAST, true) !== false;

const shown = () => ORDER.filter((k) => !hidden.includes(k));

function applyPending(data, ops) {
  const next = {
    balances: Object.assign({}, data.balances),
    updatedAt: data.updatedAt,
    historyStart: data.historyStart,
    history: data.history.slice(),
  };
  for (const op of ops) {
    if (!ORDER.includes(op.cur) || !Number.isFinite(op.delta)) continue;
    next.balances[op.cur] = round2(next.balances[op.cur] + op.delta);
    next.updatedAt = op.at;
    next.history.push({ cur: op.cur, delta: op.delta, at: op.at });
  }
  if (next.history.length > HISTORY_MAX) next.history = next.history.slice(-HISTORY_MAX);
  return next;
}

function view() {
  return applyPending(base, pending);
}

/* ---------- Прогноз ----------
 * «При том же темпе»: чистое изменение (пополнения минус снятия) за последние ~3 месяца,
 * пересчитанное в месяц и продолженное до конца года (в декабре — до конца следующего).
 * Нужно минимум 2 месяца наблюдений. Операции в день начала истории не считаем:
 * это обычно ввод стартовых сумм, а не ежемесячные откладывания.
 */

const DAY = 24 * 60 * 60 * 1000;
const MONTH = 30.44 * DAY;
const FORECAST_WINDOW = 91 * DAY;
const FORECAST_MIN = 60 * DAY;

function forecastTarget(now) {
  const d = new Date(now);
  const year = d.getMonth() === 11 ? d.getFullYear() + 1 : d.getFullYear();
  return { year, at: new Date(year, 11, 31, 23, 59, 59).getTime() };
}

function forecast(k, data, now = Date.now()) {
  if (CUR[k].noForecast) return null; // гривну не прогнозируем — это не накопления
  const start = Date.parse(data.historyStart);
  if (!Number.isFinite(start)) return null;
  const s = new Date(start);
  const countFrom = new Date(s.getFullYear(), s.getMonth(), s.getDate() + 1).getTime();
  if (now - countFrom < FORECAST_MIN) return null;
  const from = Math.max(now - FORECAST_WINDOW, countFrom);
  let net = 0;
  for (const h of data.history) {
    if (h.cur !== k) continue;
    const t = Date.parse(h.at);
    if (t >= from && t <= now) net += h.delta;
  }
  if (Math.abs(net) < 0.005) return null;
  const perMonth = net / ((now - from) / MONTH);
  const target = forecastTarget(now);
  const months = Math.max(0, (target.at - now) / MONTH);
  return {
    perMonth: round2(perMonth),
    value: round2(data.balances[k] + perMonth * months),
    year: target.year,
  };
}

function signedShort(k, n) {
  return (n < 0 ? '−' : '+') + CUR[k].symbol + fmtShort.format(Math.abs(Math.round(n)));
}

function renderForecast(v) {
  const list = $('fcList');
  list.textContent = '';
  let year = null;
  for (const k of forecastOn ? shown() : []) {
    const fc = forecast(k, v);
    if (!fc) continue;
    year = fc.year;
    const diff = fc.value - v.balances[k];
    const row = document.createElement('div');
    row.className = 'fc-row';
    row.innerHTML = `
      <span class="set-icon ${CUR[k].icon}" aria-hidden="true">${CUR[k].symbol}</span>
      <div class="fc-main">
        <div class="fc-value"></div>
        <div class="fc-rate"></div>
      </div>
      <div class="fc-diff ${diff < 0 ? 'is-down' : ''}"></div>`;
    row.querySelector('.fc-value').textContent = shortAmount(k, Math.round(fc.value));
    row.querySelector('.fc-rate').textContent = `${signedShort(k, fc.perMonth)} в месяц`;
    row.querySelector('.fc-diff').textContent = signedShort(k, diff);
    row.setAttribute('aria-label', `${CUR[k].name}: ${shortAmount(k, Math.round(fc.value))} к концу ${fc.year} года, ` +
      `темп ${signedShort(k, fc.perMonth)} в месяц, изменение ${signedShort(k, diff)}`);
    row.setAttribute('role', 'group');
    list.append(row);
  }
  $('forecast').hidden = year === null;
  $('hint').hidden = year !== null; // с прогнозом места мало, а подсказка уже не нужна
  if (year !== null) $('fcTitle').textContent = `Прогноз к концу ${year}`;
}

/* ---------- Отрисовка ---------- */

const $ = (id) => document.getElementById(id);

function greeting(h) {
  if (h >= 5 && h < 12) return 'Доброе утро';
  if (h >= 12 && h < 17) return 'Добрый день';
  if (h >= 17 && h < 23) return 'Добрый вечер';
  return 'Доброй ночи';
}

function shortAmount(k, n) {
  const sign = n < 0 ? '−' : '';
  return sign + CUR[k].symbol + fmtShort.format(Math.abs(n));
}

function fullAmount(k, n) {
  const sign = n < 0 ? '−' : '';
  return sign + CUR[k].symbol + fmtFull.format(Math.abs(n));
}

function hl(text) {
  const s = document.createElement('span');
  s.className = 'hl';
  s.textContent = text;
  return s;
}

function renderPhrase(b) {
  const h1 = $('phrase');
  h1.textContent = '';
  h1.append(`${greeting(new Date().getHours())}, ${USER_NAME}. Сейчас у вас `);
  const list = shown();
  list.forEach((k, i) => {
    if (i > 0) h1.append(i === list.length - 1 ? ' и ' : ', ');
    h1.append(hl(shortAmount(k, b[k])));
  });
  h1.append(' на балансе.');
}

function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

function renderUpdated(iso) {
  const d = iso ? new Date(iso) : null;
  $('updated').textContent = d && !isNaN(d)
    ? `Обновлено ${d.getDate()} ${MONTHS[d.getMonth()]}`
    : 'Ещё не обновлялось';
}

const PENCIL = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>';

function buildCards() {
  const wrap = $('cards');
  wrap.textContent = '';
  for (const k of ORDER) {
    const c = CUR[k];
    const card = document.createElement('div');
    card.className = 'card';
    card.id = 'card-' + k;
    card.innerHTML = `
      <div class="cur-icon ${c.icon}" aria-hidden="true">${c.symbol}</div>
      <div class="card-body">
        <div class="card-name">${c.name} <span class="chip ${c.chip}">${c.code}</span></div>
        <div class="card-amount" id="amt-${k}"></div>
      </div>
      <button type="button" class="btn edit-btn" data-cur="${k}" aria-label="Изменить баланс ${c.aria}">${PENCIL}</button>`;
    wrap.append(card);
  }
  wrap.addEventListener('click', (e) => {
    const btn = e.target.closest('.edit-btn');
    if (btn) openEdit(btn.dataset.cur, btn);
  });
}

function render() {
  const v = view();
  for (const k of ORDER) $('card-' + k).hidden = hidden.includes(k);
  const n = shown().length;
  $('curCount').textContent = `${n} ${plural(n, 'валюта', 'валюты', 'валют')}`;
  for (const k of ORDER) {
    const el = $('amt-' + k);
    const n = v.balances[k];
    el.textContent = (n < 0 ? '−' : '') + fmtFull.format(Math.abs(n));
    el.classList.toggle('is-negative', n < 0);
  }
  renderForecast(v);
  renderPhrase(v.balances);
  renderUpdated(v.updatedAt);
}

let noticeTimer = null;
function notice(text, sticky) {
  clearTimeout(noticeTimer);
  $('notice').textContent = text || '';
  if (text && !sticky) noticeTimer = setTimeout(() => { $('notice').textContent = ''; }, 2500);
}

/* ---------- Окна: общее ---------- */

let openOverlay = null;
let returnFocus = null;

/* iOS не сжимает страницу под клавиатуру, а накрывает ею низ экрана — вместе с окном,
   прижатым к низу. Поэтому окно растягиваем ровно на видимую часть (visualViewport):
   когда клавиатура выезжает, окно поднимается над ней. */
function clearFit(el) {
  el.style.paddingTop = el.style.paddingBottom = '';
}

function fitOverlay() {
  const vv = window.visualViewport;
  if (!openOverlay || !vv) return;
  // Затемнение остаётся на весь экран; отступами сверху и снизу сдвигаем только окно
  // в видимую над клавиатурой часть.
  const full = openOverlay.clientHeight || window.innerHeight;
  const below = Math.max(0, full - (vv.offsetTop + vv.height));
  const kb = below > 120;
  document.documentElement.classList.toggle('kb-open', kb);
  if (kb) {
    openOverlay.style.paddingTop = Math.max(0, vv.offsetTop) + 'px';
    openOverlay.style.paddingBottom = below + 'px';
  } else {
    clearFit(openOverlay);
  }
}

if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', fitOverlay);
  window.visualViewport.addEventListener('scroll', fitOverlay);
}

function showOverlay(el, opener, focusEl) {
  returnFocus = opener || document.activeElement;
  openOverlay = el;
  el.hidden = false;
  document.body.style.overflow = 'hidden';
  if (focusEl) focusEl.focus({ preventScroll: true });
  fitOverlay();
}

function hideOverlay() {
  if (!openOverlay) return;
  openOverlay.hidden = true;
  clearFit(openOverlay);
  document.documentElement.classList.remove('kb-open');
  openOverlay = null;
  document.body.style.overflow = '';
  if (returnFocus && document.contains(returnFocus)) returnFocus.focus({ preventScroll: true });
  returnFocus = null;
}

document.addEventListener('keydown', (e) => {
  if (locked) return;
  if (e.key === 'Escape' && openOverlay) {
    e.preventDefault();
    hideOverlay();
  }
});

for (const id of ['editOverlay', 'setupOverlay', 'settingsOverlay']) {
  $(id).addEventListener('click', (e) => {
    if (e.target === e.currentTarget) hideOverlay();
  });
}

/* ---------- Окно «Изменить баланс» ---------- */

let editing = null;
let mode = 'add';

function parseAmount(v) {
  const n = parseFloat(String(v ?? '').replace(/[\s  ]/g, '').replace(',', '.').replace(/^[−-]/, ''));
  return Number.isFinite(n) ? Math.abs(n) : 0;
}

function editResult() {
  const cur = view().balances[editing];
  const amt = parseAmount($('amount').value);
  return { amt, value: round2(mode === 'add' ? cur + amt : cur - amt) };
}

function renderEdit() {
  const c = CUR[editing];
  const cur = view().balances[editing];
  const add = mode === 'add';
  $('editSymbol').textContent = c.symbol;
  $('editSub').textContent = `${c.name} · сейчас ${fullAmount(editing, cur)}`;
  $('modeAdd').setAttribute('aria-pressed', String(add));
  $('modeSub').setAttribute('aria-pressed', String(!add));
  $('amountLabel').textContent = `${add ? 'Добавить сумму' : 'Вычесть сумму'}, ${c.code}`;
  const prefix = $('amtPrefix');
  prefix.textContent = (add ? '+' : '−') + c.symbol;
  prefix.classList.toggle('is-sub', !add);
  $('saveBtn').textContent = add ? 'Добавить' : 'Вычесть';
  const r = editResult();
  const res = $('result');
  res.textContent = fullAmount(editing, r.value);
  res.classList.toggle('is-negative', r.value < 0);
}

function openEdit(k, opener) {
  editing = k;
  mode = 'add';
  $('amount').value = '';
  renderEdit();
  showOverlay($('editOverlay'), opener, $('amount'));
}

$('modeAdd').addEventListener('click', () => { mode = 'add'; renderEdit(); $('amount').focus(); });
$('modeSub').addEventListener('click', () => { mode = 'sub'; renderEdit(); $('amount').focus(); });
$('amount').addEventListener('input', renderEdit);
$('cancelBtn').addEventListener('click', hideOverlay);

$('editForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const { amt } = editResult();
  if (editing && amt > 0) {
    const delta = round2(mode === 'add' ? amt : -amt);
    pending.push({ cur: editing, delta, at: new Date().toISOString() });
    store(KEY_PENDING, pending);
    render();
    sync();
  }
  hideOverlay();
});

/* ---------- GitHub ---------- */

class GhError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch('https://api.github.com' + path, {
      method: opts.method || 'GET',
      cache: 'no-store',
      headers: Object.assign({
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + (opts.token || gh.token),
        'X-GitHub-Api-Version': '2022-11-28',
      }, opts.body ? { 'Content-Type': 'application/json' } : {}),
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
  } catch (e) {
    throw new GhError(0, 'network');
  }
  if (!res.ok) {
    let msg = '';
    try { msg = (await res.json()).message || ''; } catch (e) { /* ignore */ }
    throw new GhError(res.status, msg);
  }
  return res.status === 204 ? null : res.json();
}

function b64encode(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  bytes.forEach((b) => { bin += String.fromCharCode(b); });
  return btoa(bin);
}

function b64decode(b64) {
  const bin = atob(b64.replace(/\s/g, ''));
  return new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
}

function contentsPath() {
  const [owner, repo] = gh.repo.split('/');
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${DATA_PATH}`;
}

async function fetchRemote() {
  try {
    const f = await api(contentsPath());
    return { data: normalize(JSON.parse(b64decode(f.content))), sha: f.sha };
  } catch (e) {
    if (e.status === 404) return { data: emptyData(), sha: null }; // файла ещё нет
    throw e;
  }
}

function commitMessage(ops) {
  const parts = ops.map((op) => {
    const sign = op.delta < 0 ? '−' : '+';
    return `${CUR[op.cur].code} ${sign}${fmtShort.format(Math.abs(op.delta))}`;
  });
  return 'Vault: ' + parts.join(', ');
}

let syncing = null;
let syncAgain = false;

function sync() {
  if (!gh) {
    if (pending.length) notice('Сохранено на устройстве', false);
    return Promise.resolve();
  }
  if (syncing) { syncAgain = true; return syncing; }
  syncing = (async () => {
    try {
      do {
        syncAgain = false;
        await syncOnce();
      } while (syncAgain);
      notice('');
    } catch (e) {
      handleSyncError(e);
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

async function syncOnce() {
  for (let attempt = 0; attempt < 4; attempt++) {
    const remote = await fetchRemote();
    const ops = pending.slice();
    // Начало учёта истории (для прогноза) отмечаем один раз — при первой синхронизации.
    const needStart = !remote.data.historyStart;
    if (!ops.length && !needStart) {
      base = remote.data;
      sha = remote.sha;
      store(KEY_DATA, base);
      store(KEY_SHA, sha);
      render();
      return;
    }
    if (ops.length) notice('Сохраняю…', true);
    const next = applyPending(remote.data, ops);
    if (needStart) next.historyStart = new Date().toISOString();
    if (ops.length) next.updatedAt = new Date().toISOString();
    const body = {
      message: ops.length ? commitMessage(ops) : 'Vault: начало истории для прогноза',
      content: b64encode(JSON.stringify(next, null, 2) + '\n'),
    };
    if (remote.sha) body.sha = remote.sha;
    try {
      const res = await api(contentsPath(), { method: 'PUT', body });
      base = next;
      sha = res.content.sha;
      pending = pending.slice(ops.length); // за время запроса могли добавиться новые
      store(KEY_DATA, base);
      store(KEY_SHA, sha);
      store(KEY_PENDING, pending);
      render();
      if (!pending.length) return;
    } catch (e) {
      // 409/422 — файл успел измениться на другом устройстве: перечитываем и пробуем снова
      if (e.status !== 409 && e.status !== 422) throw e;
    }
  }
  throw new GhError(409, 'conflict');
}

function handleSyncError(e) {
  const waiting = pending.length ? ' · сохраню позже' : '';
  if (e.status === 0) notice('Нет сети' + waiting, true);
  else if (e.status === 401) {
    notice('Токен не подошёл', true);
    openSetup(null, 'Токен недействителен или истёк — вставьте новый.');
  } else if (e.status === 403 || e.status === 404) notice('Нет доступа к репозиторию' + waiting, true);
  else notice('Не удалось синхронизировать' + waiting, true);
}

/* ---------- Окно «Синхронизация» ---------- */

function openSetup(opener, error) {
  $('repoInput').value = gh ? gh.repo : DEFAULT_REPO;
  $('tokenInput').value = '';
  $('tokenInput').placeholder = gh ? 'Оставьте пустым, чтобы не менять' : 'github_pat_…';
  $('setupError').textContent = error || '';
  $('disconnectBtn').hidden = !gh;
  $('setupSave').textContent = gh ? 'Сохранить' : 'Подключить';
  $('setupSave').disabled = false;
  if (openOverlay && openOverlay !== $('setupOverlay')) hideOverlay();
  showOverlay($('setupOverlay'), opener, $('tokenInput'));
}

/* ---------- Окно «Настройки» ---------- */

function buildToggles() {
  const wrap = $('curToggles');
  wrap.textContent = '';
  for (const k of ORDER) {
    const c = CUR[k];
    const row = document.createElement('div');
    row.className = 'set-row';
    row.innerHTML = `
      <span class="set-icon ${c.icon}" aria-hidden="true">${c.symbol}</span>
      <span class="set-text"><span class="set-name">${c.name}</span><span class="set-hint">${c.code}</span></span>
      <button type="button" class="btn switch" role="switch" data-cur="${k}" aria-label="Показывать: ${c.name}"></button>`;
    wrap.append(row);
  }
  wrap.addEventListener('click', (e) => {
    const sw = e.target.closest('.switch');
    if (!sw || sw.disabled) return;
    const k = sw.dataset.cur;
    hidden = hidden.includes(k) ? hidden.filter((x) => x !== k) : hidden.concat(k);
    store(KEY_HIDDEN, hidden);
    renderToggles();
    render();
  });
}

function renderToggles() {
  const one = shown().length === 1;
  for (const sw of $('curToggles').querySelectorAll('.switch')) {
    const on = !hidden.includes(sw.dataset.cur);
    sw.setAttribute('aria-checked', String(on));
    sw.disabled = on && one; // последнюю валюту не скрыть
  }
}

function openSettings(opener) {
  renderToggles();
  $('forecastSwitch').setAttribute('aria-checked', String(forecastOn));
  $('syncHint').textContent = gh ? `Подключено · ${gh.repo}` : 'Не подключено';
  if (openOverlay) hideOverlay();
  showOverlay($('settingsOverlay'), opener, $('settingsDone'));
}

$('settingsBtn').addEventListener('click', (e) => openSettings(e.currentTarget));
$('settingsDone').addEventListener('click', hideOverlay);
$('forecastSwitch').addEventListener('click', () => {
  forecastOn = !forecastOn;
  store(KEY_FORECAST, forecastOn);
  $('forecastSwitch').setAttribute('aria-checked', String(forecastOn));
  render();
});
$('openSyncBtn').addEventListener('click', () => {
  hideOverlay();
  openSetup($('settingsBtn'));
});
$('setupCancel').addEventListener('click', hideOverlay);

$('setupForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const repo = $('repoInput').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\.git$/, '').replace(/\/$/, '');
  const token = $('tokenInput').value.trim() || (gh && gh.token) || '';
  const err = $('setupError');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) { err.textContent = 'Укажите репозиторий в виде owner/repo.'; return; }
  if (!token) { err.textContent = 'Вставьте токен.'; return; }

  const btn = $('setupSave');
  btn.disabled = true;
  btn.textContent = 'Проверяю…';
  err.textContent = '';
  try {
    const [owner, name] = repo.split('/');
    const info = await api(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, { token });
    if (info.permissions && !info.permissions.push) throw new GhError(403, 'read-only');
    const changedRepo = !gh || gh.repo !== repo;
    gh = { repo, token };
    store(KEY_GH, gh);
    if (changedRepo) { sha = null; store(KEY_SHA, null); }
    hideOverlay();
    notice('Подключено');
    sync();
  } catch (ex) {
    err.textContent =
      ex.status === 0 ? 'Нет сети. Попробуйте ещё раз.' :
      ex.status === 401 ? 'Токен не подошёл.' :
      ex.status === 403 ? 'У токена нет права на запись (Contents: Read and write).' :
      ex.status === 404 ? 'Репозиторий не найден или токен к нему не допущен.' :
      'GitHub ответил ошибкой ' + ex.status + '.';
    btn.disabled = false;
    btn.textContent = gh ? 'Сохранить' : 'Подключить';
  }
});

$('disconnectBtn').addEventListener('click', () => {
  gh = null;
  store(KEY_GH, null);
  hideOverlay();
  notice('Устройство отключено');
});

/* ---------- PIN-код ----------
 * Это «шторка» от чужих глаз, а не шифрование: на устройстве хранится только
 * солёный хэш PIN (PBKDF2), сам PIN — нигде. Разблокировка держится 5 минут
 * с последнего действия, в том числе если приложение закрыли и открыли снова.
 */

let locked = true;
let lockMode = 'unlock'; // unlock | create | confirm
let lockCancelable = false;
let pinInput = '';
let pinFirst = '';
let pinBusy = false;

const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

async function pinHash(pin, salt, iter) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256);
  return toB64(bits);
}

async function pinSave(pin) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iter = 150000;
  store(KEY_PIN, { salt: toB64(salt), hash: await pinHash(pin, salt, iter), iter });
}

async function pinCheck(pin) {
  const rec = load(KEY_PIN, null);
  if (!rec) return false;
  return (await pinHash(pin, fromB64(rec.salt), rec.iter)) === rec.hash;
}

function touch() {
  if (!locked) store(KEY_ACTIVE, Date.now());
}

function lockExpired() {
  const last = Number(load(KEY_ACTIVE, 0)) || 0;
  const now = Date.now();
  return now - last > LOCK_AFTER_MS || now < last; // часы перевели назад — тоже просим PIN
}

function renderLock(subText, isError) {
  const titles = {
    unlock: 'Введите PIN-код',
    create: 'Придумайте PIN-код',
    confirm: 'Повторите PIN-код',
  };
  $('lockTitle').textContent = titles[lockMode];
  const sub = $('lockSub');
  sub.textContent = subText != null ? subText
    : lockMode === 'create' ? `${PIN_LEN} цифры — будете вводить при открытии` : '';
  sub.classList.toggle('is-error', !!isError);
  const dots = $('pinDots').children;
  for (let i = 0; i < dots.length; i++) dots[i].classList.toggle('is-on', i < pinInput.length);
  $('lockAlt').textContent = lockMode === 'unlock' ? 'Забыли?' : lockCancelable ? 'Отмена' : '';
}

function pinError(text) {
  const dots = $('pinDots');
  dots.classList.remove('is-error');
  void dots.offsetWidth; // перезапуск анимации
  dots.classList.add('is-error');
  pinInput = '';
  renderLock(text, true);
  setTimeout(() => dots.classList.remove('is-error'), 400);
}

function showLock(mode, cancelable) {
  if (!cancelable) locked = true; // смена PIN из настроек приложение не запирает
  lockMode = mode;
  lockCancelable = !!cancelable;
  pinInput = '';
  pinFirst = '';
  if (mode === 'unlock') hideOverlay();
  $('lock').hidden = false;
  $('app').inert = true;
  renderLock();
  updatePause();
}

function hideLock() {
  locked = false;
  $('lock').hidden = true;
  $('app').inert = false;
  touch();
}

function afterUnlock() {
  hideLock();
  render();
  if (!gh) openSetup(null);
  else sync();
}

function pauseLeft() {
  const f = load(KEY_PIN_FAIL, null);
  return f && f.until ? Math.max(0, f.until - Date.now()) : 0;
}

let pauseTimer = null;
function updatePause() {
  clearTimeout(pauseTimer);
  const left = lockMode === 'unlock' ? pauseLeft() : 0;
  for (const b of $('keypad').querySelectorAll('[data-key]')) b.disabled = left > 0;
  if (left > 0) {
    renderLock(`Слишком много попыток. Подождите ${Math.ceil(left / 1000)} с`, true);
    pauseTimer = setTimeout(updatePause, 1000);
  } else if (lockMode === 'unlock' && $('lockSub').textContent.startsWith('Слишком')) {
    renderLock('');
  }
}

async function pinComplete() {
  const pin = pinInput;
  if (lockMode === 'create') {
    pinFirst = pin;
    pinInput = '';
    lockMode = 'confirm';
    renderLock();
    return;
  }
  if (lockMode === 'confirm') {
    if (pin !== pinFirst) {
      lockMode = 'create';
      pinFirst = '';
      pinError('PIN-коды не совпали, попробуйте ещё раз');
      return;
    }
    pinBusy = true;
    await pinSave(pin);
    pinBusy = false;
    store(KEY_PIN_FAIL, null);
    const wasChange = lockCancelable;
    afterUnlock();
    notice(wasChange ? 'PIN-код изменён' : 'PIN-код установлен');
    return;
  }
  // unlock
  pinBusy = true;
  const ok = await pinCheck(pin);
  pinBusy = false;
  if (ok) {
    store(KEY_PIN_FAIL, null);
    afterUnlock();
    return;
  }
  const f = load(KEY_PIN_FAIL, null) || { count: 0 };
  f.count += 1;
  if (f.count >= PIN_MAX_TRIES) { f.count = 0; f.until = Date.now() + PIN_PAUSE_MS; }
  store(KEY_PIN_FAIL, f);
  pinError('Неверный PIN-код');
  updatePause();
}

function pinKey(k) {
  if (pinBusy || (lockMode === 'unlock' && pauseLeft() > 0)) return;
  if (k === 'back') {
    pinInput = pinInput.slice(0, -1);
    renderLock($('lockSub').classList.contains('is-error') ? '' : undefined);
    return;
  }
  if (pinInput.length >= PIN_LEN) return;
  pinInput += k;
  renderLock(pinInput.length === 1 && $('lockSub').classList.contains('is-error') ? '' : undefined);
  if (pinInput.length === PIN_LEN) setTimeout(pinComplete, 120); // дать увидеть последнюю точку
}

$('keypad').addEventListener('click', (e) => {
  const b = e.target.closest('[data-key]');
  if (b) pinKey(b.dataset.key);
});

document.addEventListener('keydown', (e) => {
  if ($('lock').hidden) return;
  if (/^[0-9]$/.test(e.key)) { e.preventDefault(); pinKey(e.key); }
  else if (e.key === 'Backspace') { e.preventDefault(); pinKey('back'); }
  else if (e.key === 'Escape' && lockCancelable) { e.preventDefault(); hideLock(); }
});

$('lockAlt').addEventListener('click', () => {
  if (lockMode === 'unlock') {
    const ok = window.confirm(
      'Сбросить PIN-код?\n\nНа этом устройстве забудутся токен GitHub и сохранённые суммы — ' +
      'токен нужно будет вставить заново. Сами балансы на GitHub не пострадают.');
    if (!ok) return;
    gh = null;
    base = emptyData();
    sha = null;
    for (const k of [KEY_GH, KEY_PIN, KEY_DATA, KEY_SHA, KEY_PIN_FAIL]) store(k, null);
    render();
    showLock('create');
  } else if (lockCancelable) {
    hideLock();
  }
});

$('changePinBtn').addEventListener('click', () => {
  hideOverlay();
  showLock('create', true);
});

// Любое действие продлевает 5 минут (не чаще раза в 5 секунд).
let lastTouch = 0;
for (const ev of ['pointerdown', 'keydown']) {
  document.addEventListener(ev, () => {
    const now = Date.now();
    if (now - lastTouch > 5000) { lastTouch = now; touch(); }
  }, { capture: true, passive: true });
}

function checkLock() {
  if (!locked && lockExpired()) showLock('unlock');
}

/* ---------- Старт ---------- */

/* iOS в режиме «На экран Домой» при запуске считает экран короче на высоту статус-бара
   и исправляется только после первого скролла — снизу остаётся полоса. Поэтому в этом
   режиме высоту берём по размеру самого экрана. */
const standalone = window.navigator.standalone === true ||
  window.matchMedia('(display-mode: standalone)').matches;

function fitHeight() {
  let h = window.innerHeight;
  if (standalone && window.screen) {
    const landscape = window.matchMedia('(orientation: landscape)').matches;
    const sw = window.screen.width, sh = window.screen.height;
    h = Math.max(h, landscape ? Math.min(sw, sh) : Math.max(sw, sh));
  }
  document.documentElement.style.setProperty('--app-h', h + 'px');
}

fitHeight();
window.addEventListener('resize', fitHeight);
window.addEventListener('orientationchange', () => setTimeout(fitHeight, 300));
window.addEventListener('pageshow', fitHeight);

buildCards();
buildToggles();
render();

if (!load(KEY_PIN, null)) showLock('create');
else if (lockExpired()) showLock('unlock');
else afterUnlock();

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    touch(); // 5 минут считаем с момента, как свернули
  } else {
    checkLock();
    render(); // приветствие могло смениться
    if (!locked && !openOverlay) sync();
  }
});
window.addEventListener('pageshow', checkLock);
setInterval(checkLock, 15 * 1000);
window.addEventListener('online', () => { if (!locked) sync(); });
setInterval(() => renderPhrase(view().balances), 60 * 1000);

if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  });
}
