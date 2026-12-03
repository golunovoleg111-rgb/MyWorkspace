import { createCheckpointStore } from './checkpoint-store.js';
import { validateFbsInventory } from './validate-fbs-inventory.js';
import {
  BridgeError, collectBatch, createJob, inspectPoint, inspectScanner, limitedSnapshot, RATE_LIMIT_PAUSE_MS,
} from './engine.js';

const $ = id => document.getElementById(id);
const form = $('settings');
const locked = task => navigator.locks.request('scanner-bridge', { ifAvailable: true }, lock => {
  if (!lock) throw new Error('В другой вкладке Bridge уже выполняется сбор.');
  return task();
});
const { state, readJob, saveJob } = createCheckpointStore(indexedDB, IDBKeyRange);

let config = await state('config');
let pause = false;
let active = false;
let probe = null;
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const timestamp = () => new Date().toISOString();
if (config) for (const [key, value] of Object.entries(config)) form.elements[key].value = value;

async function refreshTabs() {
  clearProbe();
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

async function request(tabId, kind, qr, { raw = false, stopped = () => false } = {}) {
  const network = await state('recentRequest') ?? {};
  if (network.retry > Date.now()) throw new BridgeError('RETRY_AFTER_PENDING');
  const remaining = (network.started ?? 0) + 1000 - Date.now();
  if (remaining > 0) await delay(remaining);
  if (stopped()) throw new BridgeError('STOPPED');
  const started = Date.now();
  await state('recentRequest', { started });
  if (stopped()) throw new BridgeError('STOPPED');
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
    const retryAfter = Number.isFinite(retry) && retry > 0 ? retry : RATE_LIMIT_PAUSE_MS;
    if (reply.status === 429) await state('recentRequest', { started, retry: Date.now() + retryAfter });
    throw new BridgeError('HTTP_' + reply.status, {
      transient: reply.status === 408 || reply.status >= 500, retryAfter: reply.status === 429 ? retryAfter : null,
    });
  }
  if (!raw && kind === 'boxes' && config.envelope === 'boxes') return reply.data?.boxes;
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
    let job = await readJob();
    if (fresh) {
      if (!probe || probe.tabId !== tabId) throw new Error('Выполните PRECHECK для выбранной вкладки перед полным сбором.');
      if (job && !window.confirm('Заменить локальный checkpoint новым сбором? При необходимости сначала скачайте JSON.')) return;
      job = { ...createJob(config.scope, crypto.randomUUID(), new Date().toISOString()), origin: config.origin, envelope: config.envelope };
      await saveJob(job);
    }
    if (!job || job.invalidated || job.phase === 'done' || job.scope !== config.scope
        || job.origin !== config.origin || job.envelope !== config.envelope) {
      throw new Error('Этот checkpoint нельзя продолжить. Скачайте его или начните новый сбор.');
    }
    if (job.retry_not_before > Date.now()) throw new Error('Сайт попросил отложить повторный запрос.');
    if (!fresh && job.phase !== 'boxes') job.checkScopeOnResume = true;
    pause = false;
    active = true;
    try {
      do {
        await collectBatch(job, (kind, qr) => request(tabId, kind, qr, { stopped: () => pause }), {
          validate: value => validateFbsInventory(new TextEncoder().encode(JSON.stringify(value))).validation_status === 'ACCEPTED',
          sleep: delay, stopped: () => pause,
          async save(value) { await saveJob(value); progress(value); },
        });
      } while (!pause && !job.snapshot.errors.length && job.phase !== 'done');
      const error = job.snapshot.errors[0]?.code;
      $('status').textContent = ['HTTP_401', 'HTTP_403', 'LOGIN_OR_REDIRECT'].includes(error)
        ? 'Требуется вход или разрешение на сайте Scanner.' : error || 'Checkpoint сохранён.';
    } finally { active = false; }
  });
}

function explain(error) {
  const messages = {
    HTTP_401: 'Войдите вручную во вкладке Scanner.', HTTP_403: 'Проверьте права во вкладке Scanner.',
    HTTP_429: 'Scanner ограничил частоту. Выдержите Retry-After или 5 минут и повторите вручную.',
    RETRY_AFTER_PENDING: 'Пауза после 429 ещё не закончилась.',
    ACCOUNT_MISMATCH: 'Префикс QR не совпал с выбранной организацией.',
    BOXES_ENVELOPE_UNVERIFIED: 'Форма списка не подтверждена. Сбор остановлен.',
    LOGIN_OR_REDIRECT: 'Вкладка требует входа или ответ перенаправлен.',
    POINT_NOT_IN_SCOPE: 'Выберите QR с движениями из проверенного списка.',
  };
  return messages[error.code] ?? error.message;
}

function handle(task) { task().catch(error => { $('status').textContent = explain(error); }); }

function clearProbe() {
  probe = null;
  $('point-qr').replaceChildren();
  $('point-qr').disabled = $('point').disabled = $('limited').disabled = true;
}

$('tabs').onchange = clearProbe;
$('precheck').onclick = () => handle(() => locked(async () => {
  clearProbe();
  const tabId = Number($('tabs').value);
  if (!config || !tabId) throw new Error('Укажите адрес и выберите вкладку Scanner.');
  const startedAt = timestamp();
  const inspected = await inspectScanner((kind, qr) => request(tabId, kind, qr, { raw: true }), config.scope);
  if (inspected.envelope !== config.envelope) {
    throw new Error(`Обнаружена форма ${inspected.envelope}. Подтвердите её в настройках и повторите PRECHECK.`);
  }
  probe = { ...inspected, tabId, startedAt, checkedAt: timestamp() };
  const relevant = inspected.boxes.filter(box => box.total_added > 0 || box.remaining > 0);
  $('point-qr').append(...relevant.map(box => new Option(`${box.zone} · ${box.qr_code}`, box.qr_code)));
  $('point-qr').disabled = $('point').disabled = !relevant.length;
  $('limited').disabled = false;
  $('status').textContent = `PRECHECK · авторизация подтверждена на момент чтения · форма ${inspected.envelope} · ${inspected.boxes.length} ячеек · зоны ${inspected.zones.join(', ')} · ${probe.checkedAt}`;
}));
$('point').onclick = () => handle(() => locked(async () => {
  if (!probe || probe.tabId !== Number($('tabs').value)) throw new Error('Повторите PRECHECK.');
  probe.evidence = await inspectPoint((kind, qr) => request(probe.tabId, kind, qr),
    probe, config.scope, $('point-qr').value, $('with-hint').checked, timestamp);
  $('status').textContent = `POINT · LIMITED · одна ячейка из ${probe.boxes.length} · подсказок ${probe.evidence.replenishment.length}`;
}));
$('limited').onclick = () => handle(async () => {
  if (!probe) return;
  saveJson(limitedSnapshot(probe, probe.evidence, timestamp(), probe.evidence ? 'POINT_LIMITED' : 'SUMMARY_LIMITED'),
    probe.evidence ? 'scanner-point-limited.json' : 'scanner-summary-limited.json');
});
$('reset').onclick = () => handle(() => locked(async () => {
  if (!await readJob() || !window.confirm('Удалить локальный checkpoint? Сначала скачайте его, если результат нужен.')) return;
  await saveJob(null);
  $('progress').textContent = '';
  $('status').textContent = 'Checkpoint удалён.';
}));
$('start').onclick = () => handle(() => run(true));
$('resume').onclick = () => handle(() => run(false));
$('pause').onclick = () => { pause = true; };
$('refresh').onclick = () => handle(refreshTabs);
$('download').onclick = () => handle(async () => {
  const job = await readJob();
  if (!job) throw new Error('Нет сохранённого снимка.');
  const snapshot = job.snapshot;
  if (snapshot.status === 'running') {
    snapshot.status = 'partial';
    snapshot.finished_at = job.checkpoint_at;
  }
  saveJson(snapshot, `scanner-${job.id}.json`);
});
function saveJson(snapshot, filename) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
await refreshTabs();
progress(await readJob());
