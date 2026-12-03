import { validateFbsInventory } from './validate-fbs-inventory.js';
import { BridgeError, collectBatch, createJob } from './engine.js';

const $ = id => document.getElementById(id);
const form = $('settings');
const locked = task => navigator.locks.request('scanner-bridge', { ifAvailable: true }, lock => {
  if (!lock) throw new Error('В другой вкладке Bridge уже выполняется сбор.');
  return task();
});
const db = new Promise((resolve, reject) => {
  const request = indexedDB.open('MyWorkspace.ScannerBridge', 1);
  request.onupgradeneeded = () => request.result.createObjectStore('state');
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function state(key, value) {
  const database = await db;
  return new Promise((resolve, reject) => {
    const tx = database.transaction('state', value === undefined ? 'readonly' : 'readwrite');
    const store = tx.objectStore('state');
    const request = value === undefined ? store.get(key) : store.put(value, key);
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
}

let config = await state('config');
let pause = false;
let active = false;
if (config) for (const [key, value] of Object.entries(config)) form.elements[key].value = value;

async function refreshTabs() {
  $('tabs').replaceChildren();
  if (!config) return;
  const tabs = await chrome.tabs.query({ url: config.origin + '/*' });
  for (const tab of tabs) {
    if (!tab.url || new URL(tab.url).origin !== config.origin) continue;
    $('tabs').append(new Option(tab.title || config.origin, tab.id));
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  handle(async () => {
    if (active) throw new Error('Остановите сбор перед изменением настроек.');
    const data = Object.fromEntries(new FormData(form));
    const url = new URL(data.origin);
    if (url.protocol !== 'https:' || url.origin !== data.origin || url.username || url.password) {
      throw new Error('Укажите точный HTTPS origin без пути.');
    }
    createJob(data.scope, 'check', new Date().toISOString());
    if (!await chrome.permissions.request({ origins: [url.origin + '/*'] })) throw new Error('Доступ не предоставлен.');
    if (config && config.origin !== url.origin) await chrome.permissions.remove({ origins: [config.origin + '/*'] });
    config = data;
    await state('config', config);
    await refreshTabs();
    $('status').textContent = 'Разрешение получено. Авторизация во вкладке ещё не проверена.';
  });
});

async function request(tabId, kind, qr) {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [config.origin, kind, qr],
    func: async (origin, endpoint, code) => {
      if (location.origin !== origin || window !== top) return { error: 'ORIGIN_MISMATCH' };
      const path = endpoint === 'boxes' ? 'boxes' : endpoint === 'detail' ? 'box-detail'
        : endpoint === 'hint' ? 'replenish-hint' : '';
      if (!path) return { error: 'UNKNOWN_ENDPOINT' };
      const url = new URL('/api/storage/' + path, origin);
      if (path !== 'boxes') url.searchParams.set('qr', code);
      try {
        const response = await fetch(url, {
          method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'manual', signal: AbortSignal.timeout(60000),
        });
        if (response.type === 'opaqueredirect') return { error: 'LOGIN_OR_REDIRECT' };
        if (!response.ok) return { status: response.status, retry: response.headers.get('Retry-After') };
        if (!response.headers.get('content-type')?.includes('json')) return { error: 'INVALID_RESPONSE' };
        const reader = response.body.getReader();
        const decoder = new TextDecoder('utf-8', { fatal: true });
        let length = 0;
        let text = '';
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          length += chunk.value.length;
          if (length > 32 * 1024 * 1024) { await reader.cancel(); return { error: 'RESPONSE_TOO_LARGE' }; }
          text += decoder.decode(chunk.value, { stream: true });
        }
        try { return { data: JSON.parse(text + decoder.decode()) }; }
        catch { return { error: 'INVALID_JSON' }; }
      } catch { return { error: 'NETWORK_OR_TIMEOUT', transient: true }; }
    },
  });
  const reply = result?.result;
  if (!reply || result.frameId !== 0) throw new BridgeError('TAB_UNAVAILABLE');
  if (reply.error) throw new BridgeError(reply.error, { transient: reply.transient });
  if (reply.status) {
    const retry = reply.retry && (/^\d+$/.test(reply.retry) ? Number(reply.retry) * 1000 : Date.parse(reply.retry) - Date.now());
    throw new BridgeError('HTTP_' + reply.status, {
      transient: reply.status === 408 || reply.status >= 500, retryAfter: Number.isFinite(retry) ? Math.max(0, retry) : null,
    });
  }
  if (kind === 'boxes' && config.envelope === 'boxes') return reply.data?.boxes;
  return reply.data;
}

function progress(job) {
  if (!job) return;
  const s = job.snapshot;
  $('progress').textContent = [
    `Статус ${s.status} · этап ${job.phase}`,
    `Детали ${s.details.length}/${s.selected_count} · подсказки ${s.replenishment.length} · запросы ${job.requests}`,
    `Начало ${s.started_at} · checkpoint ${job.checkpoint_at}`,
    ...s.errors.map(item => item.code),
  ].join('\n');
}

async function run(fresh) {
  await locked(async () => {
    if (!config || !$('tabs').value) throw new Error('Укажите адрес и выберите вкладку Scanner.');
    const tabId = Number($('tabs').value);
    let job = await state('job');
    if (fresh) {
      if (job && !window.confirm('Заменить локальный checkpoint новым сбором? При необходимости сначала скачайте JSON.')) return;
      job = { ...createJob(config.scope, crypto.randomUUID(), new Date().toISOString()), origin: config.origin, envelope: config.envelope };
      await state('job', job);
    }
    if (!job || job.invalidated || job.phase === 'done' || job.scope !== config.scope
        || job.origin !== config.origin || job.envelope !== config.envelope) {
      throw new Error('Этот checkpoint нельзя продолжить. Скачайте его или начните новый сбор.');
    }
    if (job.retry_not_before > Date.now()) throw new Error('Сайт попросил отложить повторный запрос.');
    if (!fresh && job.phase !== 'boxes') job.checkScopeOnResume = true;
    if (!fresh && job.phase === 'recheck') job.cursor = 0;
    pause = false;
    active = true;
    try {
      do {
        await collectBatch(job, (kind, qr) => request(tabId, kind, qr), {
          validate: value => validateFbsInventory(new TextEncoder().encode(JSON.stringify(value))).validation_status === 'ACCEPTED',
          sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), stopped: () => pause,
          async save(value) { await state('job', value); progress(value); },
        });
      } while (!pause && !job.snapshot.errors.length && job.phase !== 'done');
      const error = job.snapshot.errors[0]?.code;
      $('status').textContent = ['HTTP_401', 'HTTP_403', 'LOGIN_OR_REDIRECT'].includes(error)
        ? 'Требуется вход или разрешение на сайте Scanner.' : error || 'Checkpoint сохранён.';
    } finally { active = false; }
  });
}

function handle(task) { task().catch(error => { $('status').textContent = error.message; }); }
$('start').onclick = () => handle(() => run(true));
$('resume').onclick = () => handle(() => run(false));
$('pause').onclick = () => { pause = true; };
$('refresh').onclick = () => handle(refreshTabs);
$('download').onclick = () => handle(async () => {
  const job = await state('job');
  if (!job) throw new Error('Нет сохранённого снимка.');
  const snapshot = job.snapshot;
  if (snapshot.status === 'running') {
    snapshot.status = 'partial';
    snapshot.finished_at = job.checkpoint_at;
  }
  const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `scanner-${job.id}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
await refreshTabs();
progress(await state('job'));
