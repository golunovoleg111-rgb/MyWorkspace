import { BRIDGE_RELEASE, CHANNEL_VERSION, RAW_CHUNK, RAW_LIMIT, validCommand } from './channel.js';
import { createCheckpointStore } from './checkpoint-store.js';
import { validateFbsInventory } from './validate-fbs-inventory.js';
import {
  BridgeError, collectBatch, createJob, inspectPoint, inspectScanner, limitedSnapshot, RATE_LIMIT_PAUSE_MS, scannerOrigin,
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
  revokePair();
  clearProbe();
  $('tabs').replaceChildren();
  if (!config) return;
  scannerOrigin(config.origin);
  const tabs = await chrome.tabs.query({ url: config.origin + '/*' });
  for (const tab of tabs) {
    if (!tab.url || new URL(tab.url).origin !== config.origin) continue;
    $('tabs').append(new Option(tab.title || config.origin, tab.id));
  }
}

form.addEventListener('submit', event => {
  event.preventDefault();
  handle(async () => {
    revokePair();
    if (active) throw new Error('Остановите сбор перед изменением настроек.');
    const data = Object.fromEntries(new FormData(form));
    const origin = scannerOrigin(data.origin);
    createJob(data.scope, 'check', new Date().toISOString());
    if (!await chrome.permissions.request({ origins: [origin + '/*'] })) throw new Error('Доступ не предоставлен.');
    if (config && config.origin !== origin) await chrome.permissions.remove({ origins: [config.origin + '/*'] });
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

async function run(fresh, grant) {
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
    if (grant && paired === grant) grant.jobId = job.id;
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
    INVALID_ORIGIN: 'Укажите точный адрес HTTPS без пути, порта или шаблона.',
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

$('tabs').onchange = () => { revokePair(); clearProbe(); };
const precheck = () => locked(async () => {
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
});
const point = () => locked(async () => {
  if (!probe || probe.tabId !== Number($('tabs').value)) throw new Error('Повторите PRECHECK.');
  probe.evidence = await inspectPoint((kind, qr) => request(probe.tabId, kind, qr),
    probe, config.scope, $('point-qr').value, $('with-hint').checked, timestamp);
  probe.pointAt = timestamp();
  $('status').textContent = `POINT · LIMITED · одна ячейка из ${probe.boxes.length} · подсказок ${probe.evidence.replenishment.length}`;
});
$('precheck').onclick = () => handle(precheck);
$('point').onclick = () => handle(point);
$('limited').onclick = () => handle(async () => {
  if (!probe) return;
  saveJson(limitedSnapshot(probe, probe.evidence, probe.pointAt ?? probe.checkedAt, probe.evidence ? 'POINT_LIMITED' : 'SUMMARY_LIMITED'),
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
const channel = chrome.runtime.connect({ name: 'mw-scanner-internal' });
let paired = null;
let session;
let raw = null;
const pairStatus = $('pair-status');

function revokePair(notify = true) {
  if (session && notify) channel.postMessage({ disconnect: true, session });
  paired = null;
  session = null;
  raw = null;
  $('pair-auto').checked = false;
  $('pair-approve').disabled = $('pair-revoke').disabled = true;
  pairStatus.textContent = 'Сопряжение отключено.';
}

$('pair-revoke').onclick = () => revokePair();
$('pair-approve').onclick = () => {
  if (!config || !$('tabs').value) {
    pairStatus.textContent = 'Настройте доступ и выберите вкладку Scanner.';
    return;
  }
  paired = { origin: config.origin, scope: config.scope, tabId: Number($('tabs').value), auto: $('pair-auto').checked };
  $('pair-approve').disabled = true;
  pairStatus.textContent = 'Сопряжено с локальной MyWorkspace для выбранной организации.';
  channel.postMessage({ paired: true, session });
};

async function execute(message) {
  if (!paired || paired.scope !== config?.scope || paired.origin !== config?.origin
    || paired.tabId !== Number($('tabs').value)) throw new Error('PAIR_REQUIRED');
  switch (message.action) {
    case 'STATUS': {
      const grant = paired;
      const record = await state('job');
      if (paired !== grant) throw new Error('PAIR_CHANGED');
      const job = record?.scope === grant.scope && record.origin === grant.origin ? record : null;
      const checked = probe?.tabId === grant.tabId;
      return { paired: true, version: BRIDGE_RELEASE, active, status: checked ? $('status').textContent : 'Нужна проверка подключения.',
        checked, account: grant.scope, phase: job?.phase ?? null, done: job?.counts?.details ?? 0,
        total: job?.snapshot?.selected_count ?? 0, requests: job?.requests ?? 0,
        checkpoint: job?.checkpoint_at ?? null, errors: job?.snapshot?.errors?.length ?? 0,
        readyJob: grant.auto && grant.jobId === job?.id && job?.snapshot?.status === 'completed' && job?.phase === 'done' ? job.id : null };

    }
    case 'PRECHECK':
      await precheck();
      return { count: probe.boxes.length, status: $('status').textContent };
    case 'POINT': {
      if (![...$('point-qr').options].some(item => item.value === message.qr)) throw new Error('POINT_NOT_IN_SCOPE');
      $('point-qr').value = message.qr;
      await point();
      return { status: $('status').textContent };
    }
    case 'FULL':
      if (active || !probe || probe.tabId !== paired.tabId) throw new Error('PRECHECK_REQUIRED');
      if (!window.confirm('Разрешить полный сбор для выбранной организации?')) throw new Error('USER_CANCELED');
      const grant = paired;
      handle(() => run(true, grant));
      return { requested: true };
    case 'PAUSE':
    case 'CANCEL':
      pause = true;
      return { requested: true };
    case 'RESUME':
      if (active) throw new Error('ALREADY_RUNNING');
      if (!window.confirm('Возобновить сбор для выбранной организации?')) throw new Error('USER_CANCELED');
      const grantResume = paired;
      handle(() => run(false, grantResume));
      return { requested: true };
    case 'RAW_INFO': {
      if (active) throw new Error('PAUSE_BEFORE_TRANSFER');
      const grant = paired;
      const job = message.limited === true ? null : await readJob();
      if (job && (job.scope !== grant.scope || job.origin !== grant.origin)) throw new Error('RAW_SCOPE_MISMATCH');
      const limited = message.limited === true;
      const snapshot = limited
        ? probe?.evidence && limitedSnapshot(probe, probe.evidence, probe.pointAt, 'POINT_LIMITED')
        : job?.snapshot;
      if (!snapshot) throw new Error('NO_RAW');
      if (message.jobId) {
        if (limited || grant.auto !== true || grant.jobId !== message.jobId || job?.id !== message.jobId
          || snapshot.status !== 'completed' || job.phase !== 'done' || paired !== grant) throw new Error('AUTO_TRANSFER_NOT_ALLOWED');
      } else if (!window.confirm('Передать JSON текущего снимка в локальную MyWorkspace?')) throw new Error('USER_CANCELED');
      if (snapshot.status === 'running') {
        snapshot.status = 'partial';
        snapshot.finished_at = job.checkpoint_at;
      }
      const bytes = new TextEncoder().encode(JSON.stringify(snapshot));
      if (!bytes.length || bytes.length > RAW_LIMIT) throw new Error('RAW_LIMIT');
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      if (paired !== grant) throw new Error('PAIR_CHANGED');
      const sha256 = [...digest].map(byte => byte.toString(16).padStart(2, '0')).join('');
      raw = { bytes, sha256, id: crypto.randomUUID(), limited };
      return { id: raw.id, size: bytes.length, sha256, limited, scope: paired.scope };
    }
    case 'RAW_CHUNK': {
      if (!raw || message.transfer !== raw.id || !Number.isSafeInteger(message.offset)
        || message.offset % RAW_CHUNK || message.offset < 0 || message.offset >= raw.bytes.length) throw new Error('INVALID_RAW_OFFSET');
      const chunk = raw.bytes.subarray(message.offset, message.offset + RAW_CHUNK);
      return { offset: message.offset, bytes: [...chunk] };
    }
    case 'RAW_DONE':
      if (!raw || message.transfer !== raw.id) throw new Error('INVALID_RAW_TRANSFER');
      raw = null;
      return { released: true };
    default: throw new Error('INVALID_ACTION');
  }
}

channel.onDisconnect.addListener(() => revokePair(false));
channel.onMessage.addListener(async message => {
  if (message?.revoke) { revokePair(false); return; }
  if (message?.pair) {
    revokePair(false);
    session = message.session;
    $('pair-approve').disabled = $('pair-revoke').disabled = false;
    pairStatus.textContent = 'Запрос от 127.0.0.1:4173/MyWorkspace/. Проверьте вкладку и организацию.';
    return;
  }
  if (!validCommand(message) || message.session !== session) return;
  try {
    channel.postMessage({ version: CHANNEL_VERSION, id: message.id, session: message.session, data: await execute(message) });
  } catch (error) {
    channel.postMessage({ version: CHANNEL_VERSION, id: message.id, session: message.session, error: explain(error) });
  }
});
await refreshTabs();
progress(await readJob());
