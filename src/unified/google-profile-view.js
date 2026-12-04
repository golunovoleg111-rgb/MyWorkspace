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
  const profile = element('select');
  profile.append(new Option('Beltanee · прямое чтение', 'beltanee'), new Option('Data Center · проверяемая схема', 'data-center'));
  const status = element('p', 'Не настроено.');
  status.setAttribute('role', 'status');
  for (const [label, field] of [['OAuth Client ID', client], ['ID закрытой таблицы', resource], ['Схема источника', profile]]) {
    const wrapper = element('label', label);
    wrapper.append(field);
    panel.append(wrapper);
  }
  let preferences;
  try { preferences = JSON.parse(localStorage.getItem('mw.unified.google')); }
  catch { /* The form remains available without saved preferences. */ }
  client.value = preferences?.client ?? '';
  resource.value = preferences?.resource ?? '';
  profile.value = preferences?.profile === 'data-center' ? 'data-center' : 'beltanee';
  let oauth;
  let generation = 0;
  let timer;
  let expiryTimer;
  let refreshing = false;
  let lastResource;
  let lastClient;
  let lastProfile;
  let nextRefreshAt = 0;

  function publish(result) {
    document.dispatchEvent(new Event('mw:beltanee-snapshot'));
    const { snapshot, failure } = result;
    status.textContent = failure === 'GOOGLE_SIGN_IN_REQUIRED'
      ? `${result.status} · Войдите в Google для чтения.`
      : failure ? `${result.status} · ${failure}`
        : `Прочитано ${snapshot.readAt} · ${result.status}. Дата факта определяется отдельно.`;
  }

  function expire() {
    clearInterval(timer);
    clearTimeout(expiryTimer);
    publish(beltaneeSession.requireSignIn());
  }

  async function refresh() {
    if (!lastResource) return;
    if (reader.status !== 'AUTHORIZED') { expire(); return; }
    if (refreshing || Date.now() < nextRefreshAt) return;
    const token = generation;
    refreshing = true;
    try {
      const result = await beltaneeSession.refresh(reader, lastResource, lastProfile);
      if (token !== generation) return;
      if (result.failure === 'GOOGLE_QUOTA' || result.failure === 'GOOGLE_PERMISSION_OR_QUOTA') nextRefreshAt = Date.now() + 5 * 60_000;
      publish(result);
    } finally {
      if (token === generation) refreshing = false;
    }
  }

  function disconnect() {
    generation++;
    clearInterval(timer);
    clearTimeout(expiryTimer);
    lastResource = undefined;
    lastClient = undefined;
    nextRefreshAt = 0;
    refreshing = false;
    reader.disconnect(oauth);
    beltaneeSession.clear();
    document.dispatchEvent(new Event('mw:beltanee-snapshot'));
    status.textContent = 'Локальный режим.';
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && lastResource && reader.status !== 'AUTHORIZED') expire();
  });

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
    const selectedProfile = profile.value;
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
      lastProfile = selectedProfile;
      try { localStorage.setItem('mw.unified.google', JSON.stringify({ client: clientId, resource: selected, profile: selectedProfile })); }
      catch { /* Uses the current session when persistence is unavailable. */ }
      expiryTimer = setTimeout(expire, Math.min(2147483647, Math.max(0, reader.expiresAt - Date.now())));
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
    if (!lastClient || reader.status !== 'AUTHORIZED') expire();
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
