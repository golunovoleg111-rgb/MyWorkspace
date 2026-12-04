import { createGoogleReader, loadGoogleIdentity } from '../web-edition/google-reader.js';
import { beltaneeSession } from './beltanee-sheet.js';

function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

export function googleProfile() {
  const panel = element('section');
  panel.className = 'analytics-panel unified-panel';
  panel.append(element('h2', 'Google Sheets · профиль Beltanee'),
    element('p', 'Подключите закрытую таблицу «4. Перечень товаров». Доступ проверяет Google. Снимок хранится в памяти вкладки.'));
  const reader = createGoogleReader();
  const client = element('input');
  const resource = element('input');
  const status = element('p', 'Не настроено.');
  status.setAttribute('role', 'status');
  for (const [label, field] of [['OAuth Client ID', client], ['ID закрытой таблицы', resource]]) {
    const wrapper = element('label', label);
    wrapper.append(field);
    panel.append(wrapper);
  }
  let preferences;
  try { preferences = JSON.parse(localStorage.getItem('mw.unified.google')); }
  catch { /* The form remains available without saved preferences. */ }
  client.value = preferences?.client ?? '';
  resource.value = preferences?.resource ?? '';
  let oauth;
  let generation = 0;
  let timer;
  let lastResource;
  let lastClient;
  let nextRefreshAt = 0;

  async function refresh() {
    if (!lastResource || reader.status !== 'AUTHORIZED' || Date.now() < nextRefreshAt) return;
    const token = generation;
    const result = await beltaneeSession.refresh(reader, lastResource);
    if (token !== generation) return;
    const { snapshot, failure } = result;
    if (failure === 'GOOGLE_QUOTA' || failure === 'GOOGLE_PERMISSION_OR_QUOTA') nextRefreshAt = Date.now() + 5 * 60_000;
    document.dispatchEvent(new Event('mw:beltanee-snapshot'));
    status.textContent = failure ? `${result.status} · ${failure}` :
      `Прочитано ${snapshot.readAt} · ${result.status}. Дата факта определяется отдельно.`;
  }

  function disconnect() {
    generation++;
    clearInterval(timer);
    lastResource = undefined;
    lastClient = undefined;
    nextRefreshAt = 0;
    reader.disconnect(oauth);
    beltaneeSession.clear();
    document.dispatchEvent(new Event('mw:beltanee-snapshot'));
    status.textContent = 'Локальный режим.';
  }

  const prepare = element('button', 'Подготовить подключение');
  const connect = element('button', 'Войти и прочитать');
  const reload = element('button', 'Обновить снимок');
  const revoke = element('button', 'Выйти из профиля');
  connect.disabled = true;
  prepare.onclick = async () => {
    try {
      oauth = await loadGoogleIdentity();
      connect.disabled = false;
      status.textContent = 'Нажмите «Войти и прочитать», чтобы Google запросил доступ.';
    } catch (error) { status.textContent = error.message; }
  };
  connect.onclick = async () => {
    const selected = resource.value.trim();
    const clientId = client.value.trim();
    if (!/^[\w-]{8,200}$/.test(selected)) {
      status.textContent = 'Введите ID закрытой таблицы.';
      return;
    }
    disconnect();
    const token = generation;
    try {
      await reader.connect(oauth, clientId, 'sheets');
      if (token !== generation) return;
      lastClient = clientId;
      lastResource = selected;
      try { localStorage.setItem('mw.unified.google', JSON.stringify({ client: clientId, resource: selected })); }
      catch { /* Uses the current session when persistence is unavailable. */ }
      await refresh();
      if (token !== generation) return;
      timer = setInterval(() => {
        if (document.visibilityState === 'visible') refresh();
      }, 5 * 60_000);
    } catch (error) {
      if (token === generation) status.textContent = error.message;
    }
  };
  reload.onclick = () => {
    if (!lastClient || reader.status !== 'AUTHORIZED') status.textContent = 'Войдите в Google для чтения.';
    else if (Date.now() < nextRefreshAt) status.textContent = 'Повторите после окончания паузы Google.';
    else refresh();
  };
  revoke.onclick = disconnect;
  const actions = element('div');
  actions.className = 'web-actions';
  actions.append(prepare, connect, reload, revoke);
  panel.append(actions, status);
  return panel;
}
