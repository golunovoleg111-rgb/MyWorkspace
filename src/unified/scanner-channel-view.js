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
    panel.append(node('p', 'Сопряжение доступно в локальном режиме. Для этого сайта используйте импорт JSON из расширения.'));
    return panel;
  }
  panel.append(node('p', 'Откройте Scanner Bridge в Chromium и выберите авторизованную вкладку Scanner. Укажите ID расширения из chrome://extensions и подтвердите запрос в Bridge.'));
  const extensionId = node('input');
  const label = node('label', 'ID установленного Scanner Bridge');
  label.append(extensionId);
  const connect = node('button', 'Запросить сопряжение');
  const disconnect = node('button', 'Отключить Scanner Bridge');
  disconnect.disabled = true;
  const status = node('p', 'Связи с расширением пока нет.');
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
  function showResult(value) {
    status.textContent = value?.status ?? (value?.requested ? 'Команда принята. Проверьте статус сбора.' : 'Готово.');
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
    ['STATUS', 'Статус'], ['PRECHECK', 'PRECHECK'], ['POINT', 'POINT'], ['FULL', 'FULL'],
    ['PAUSE', 'Пауза'], ['RESUME', 'Продолжить'],
  ]) command(action, title, async current => showResult(await current.send(action, action === 'POINT' ? { qr: qr.value.trim() } : {})));
  async function importRaw(current, limited) {
    if (pending) throw new Error('Импорт уже идёт.');
    pending = true;
    try {
      const result = await receiveScannerRaw(current, registry, limited);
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
          status.textContent = 'Сопряжение подтверждено.';
          interval = setInterval(() => { if (!pending) client?.send('STATUS').catch(() => {}); }, 20_000);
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
  panel.append(label, connect, disconnect, controls, status);
  return panel;
}
