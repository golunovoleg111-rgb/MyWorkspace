import { registry } from './local-sources.js';
import { localScannerAvailable, receiveScannerRaw, scannerClient } from './scanner-channel.js';

function node(tag, value) {
  const element = document.createElement(tag);
  if (value) element.textContent = value;
  return element;
}

export function scannerChannelPanel() {
  const panel = node('section');
  panel.className = 'analytics-panel unified-panel';
  panel.append(node('h2', 'Scanner Bridge · передача в библиотеку'));
  if (!localScannerAvailable(location)) {
    const local = node('a', 'Открыть доверенную локальную версию');
    local.href = 'http://127.0.0.1:4173/MyWorkspace/';
    local.className = 'analytics-link';
    const guide = node('a', 'Инструкция установки');
    guide.href = 'https://github.com/golunovoleg111-rgb/MyWorkspace/blob/workspace-production-experience/MW-FIX-002_OWNER_GUIDE.txt';
    guide.className = 'analytics-link';
    panel.append(node('p', 'Для сборки со страницы нужен локальный запуск. Опубликованный сайт делит адрес с другими проектами. Здесь доступен ручной импорт JSON.'), local, guide);
    return panel;
  }
  panel.append(node('p', 'Откройте Scanner Bridge в Chromium и выберите авторизованную вкладку Scanner. Укажите ID расширения из chrome://extensions и подтвердите запрос в Bridge.'));
  const extensionId = node('input');
  try { extensionId.value = localStorage.getItem('mw.scanner-extension') ?? ''; } catch { /* Optional local preference. */ }
  const setup = node('details');
  setup.open = !extensionId.value;
  setup.append(node('summary', 'Установка и ID расширения'));
  const label = node('label', 'ID установленного Scanner Bridge');
  label.append(extensionId);
  setup.append(node('p', 'Распакуйте ZIP, откройте chrome://extensions и нажмите «Загрузить распакованное». Скопируйте ID один раз.'), label);
  const connect = node('button', 'Запросить сопряжение');
  const disconnect = node('button', 'Отключить Scanner Bridge');
  disconnect.disabled = true;
  const status = node('p', 'Связи с расширением пока нет.');
  const progress = node('p');
  const tasks = { checked: false, lastImported: null, phase: null };
  let polling = false;
  let autoFailure;
  status.setAttribute('role', 'status');
  const controls = node('div');
  controls.hidden = true;
  controls.className = 'web-actions';
  const qr = node('input');
  const qrLabel = node('label', 'QR ячейки из проверенного списка');
  qrLabel.append(qr);
  let client;
  let pending = false;
  let interval;
  async function loadStatus(current, announce = false) {
    if (polling || pending || !current) return;
    polling = true;
    try {
      const info = await current.send('STATUS');
      if (current !== client) return;
      tasks.checked = info.checked === true;
      progress.textContent = [
        info.version ? `Версия ${info.version}` : null, info.account ? `Кабинет ${info.account}` : null,
        info.phase ? `${info.done} из ${info.total} ячеек · запросов ${info.requests}` : null,
        info.errors ? `Ошибок: ${info.errors}` : null,
        info.checkpoint ? `Сохранено ${new Date(info.checkpoint).toLocaleString('ru-RU')}` : null,
      ].filter(Boolean).join(' · ');
      if (announce || info.active || !tasks.checked || info.errors || tasks.phase !== info.phase) status.textContent = info.status;
      tasks.phase = info.phase;
      if (info.readyJob && tasks.lastImported !== info.readyJob && autoFailure !== info.readyJob) {
        try {
          await importRaw(current, false, info.readyJob);
          tasks.lastImported = info.readyJob;
        } catch (error) {
          autoFailure = info.readyJob;
          status.textContent = 'Автоприём не завершён. Используйте повторный импорт. ' + error.message;
        }
      }
    } finally { polling = false; }
  }
  function command(name, label, work) {
    const button = node('button', label);
    button.onclick = async () => {
      button.disabled = true;
      try { await work(client, name); }
      catch (error) { status.textContent = error.message; }
      finally { button.disabled = false; }
    };
    controls.append(button);
  }
  for (const [action, title] of [
    ['STATUS', 'Статус'], ['PRECHECK', 'Проверить подключение'], ['POINT', 'Проверить ячейку'], ['FULL', 'Полный сбор'],
    ['PAUSE', 'Приостановить'], ['RESUME', 'Продолжить'], ['CANCEL', 'Отменить с сохранением'],
  ]) command(action, title, async current => {
    if (action !== 'STATUS') {
      const result = await current.send(action, action === 'POINT' ? { qr: qr.value.trim() } : {});
      status.textContent = result.status ?? 'Команда принята.';
    }
    await loadStatus(current, action === 'STATUS');
  });
  async function importRaw(current, limited, jobId) {
    if (pending) throw new Error('Импорт уже идёт.');
    pending = true;
    try {
      const result = await receiveScannerRaw(current, registry, limited, jobId);
      status.textContent = result.duplicate ? 'Этот оригинал уже сохранён в библиотеке.' : `Оригинал сохранён · ${result.report.validation_status}.`;
      document.dispatchEvent(new Event('mw:scanner-import'));
    } finally { pending = false; }
  }
  command('RAW', 'Импортировать снимок', current => importRaw(current, false));
  command('POINT_RAW', 'Импортировать POINT', current => importRaw(current, true));
  controls.append(qrLabel);
  connect.onclick = () => {
    connect.disabled = true;
    try {
      client = scannerClient(globalThis.chrome?.runtime, extensionId.value.trim(), {
        approved() {
          controls.hidden = false;
          status.textContent = 'Разрешение получено. Проверяем состояние расширения.';
          try { localStorage.setItem('mw.scanner-extension', extensionId.value.trim()); } catch { /* Optional local preference. */ }
          setup.open = false;
          loadStatus(client, true).catch(error => { status.textContent = error.message; });
          interval = setInterval(() => loadStatus(client).catch(() => {}), 8_000);
        },
        closed() {
          clearInterval(interval);
          controls.hidden = true;
          disconnect.disabled = true;
          connect.disabled = false;
          status.textContent = 'Связь закрыта. Проверьте, что вкладка расширения открыта и запрос подтверждён.';
        },
      });
      disconnect.disabled = false;
      status.textContent = 'Подтвердите запрос во вкладке Scanner Bridge.';
    } catch (error) {
      connect.disabled = false;
      status.textContent = error.message;
    }
  };
  disconnect.onclick = () => client?.close();
  panel.append(setup, connect, disconnect, controls, status, progress);
  return panel;
}
