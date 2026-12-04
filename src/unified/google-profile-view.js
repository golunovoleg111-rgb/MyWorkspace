import { workspaceUrl } from './scanner-channel.js';
import { googleSession, trustedGoogleWorkspace } from './google-session.js';

function element(tag, text) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  return node;
}

const messages = {
  NOT_CONFIGURED: 'Подключите закрытую книгу один раз, чтобы получать обновления.',
  READING: 'Читаем таблицу…',
  READ: 'Обновлено',
  PARTIAL: 'Недостаточный охват. Проверенные данные доступны.',
  STALE: 'Есть предыдущие данные. Новое чтение не удалось.',
  UNAVAILABLE: 'Таблица недоступна.',
};
const issues = {
  GOOGLE_SIGN_IN_REQUIRED: 'Войдите в Google снова.',
  GOOGLE_PERMISSION_OR_QUOTA: 'Проверьте доступ Google к книге или ограничение квоты, затем войдите снова.',
  GOOGLE_NOT_FOUND: 'Проверьте ссылку и доступ к книге.',
  GOOGLE_QUOTA: 'Google ограничил частоту запросов. Повтор запланирован.',
  GOOGLE_PROFILE_INCOMPLETE: 'Проверьте названия и наличие настроенных листов.',
};

export function googleProfile() {
  const panel = element('section');
  panel.className = 'analytics-panel unified-panel connection-card';
  panel.append(element('h2', 'Google Sheets · профиль Beltanee'),
    element('p', 'Сводная, ассортимент и история обновляются, пока приложение открыто и выполнен вход.'));
  if (!trustedGoogleWorkspace()) {
    const trusted = element('a', 'Открыть рабочий контур');
    trusted.href = workspaceUrl.href;
    trusted.className = 'analytics-link';
    panel.append(element('p', 'Войдите на выделенном рабочем адресе, чтобы читать закрытые книги Google.'), trusted);
    return panel;
  }
  const status = element('p');
  status.setAttribute('role', 'status');
  const times = element('p');
  const setup = element('details');
  const privateFile = element('input');
  privateFile.type = 'file';
  privateFile.accept = '.json,application/json';
  const fileLabel = element('label', 'Приватный профиль MyWorkspace');
  fileLabel.append(privateFile);
  setup.append(element('summary', 'Загрузить приватный профиль'), element('p', 'Выберите файл, который подготовил владелец рабочего контура.'), fileLabel);
  const connect = element('button', 'Войти через Google');
  connect.className = 'primary-action';
  const refresh = element('button', 'Обновить снимок');
  const disconnect = element('button', 'Отключить');
  const actions = element('div');
  actions.className = 'web-actions';
  actions.append(connect, refresh, disconnect);
  const warning = element('p');
  warning.setAttribute('role', 'alert');

  function render() {
    const state = googleSession.current;
    status.textContent = [state.status, messages[state.status], issues[state.failure] ?? (state.failure ? 'Проверьте состояние источника в диагностике.' : '')].filter(Boolean).join(' ');
    const when = date => new Date(date).toLocaleString('ru-RU');
    const parts = [];
    if (state.snapshot) parts.push(`Чтение ${when(state.snapshot.readAt)}`, state.snapshot.observedAt ? `Дата факта ${when(state.snapshot.observedAt)}` : 'Дата факта неизвестна');
    if (state.nextAt) parts.push(`Следующая попытка ${when(state.nextAt)}`);
    times.textContent = parts.join(' · ');
    connect.disabled = state.connecting || state.authorized;
    connect.textContent = state.failure === 'GOOGLE_SIGN_IN_REQUIRED' ? 'Войти снова' : 'Войти через Google';
    refresh.disabled = !state.authorized;
    disconnect.disabled = !state.authorized && !state.snapshot && !state.connecting;
  }

  const prepare = () => googleSession.prepare().catch(() => {
    warning.textContent = 'Не удалось подготовить вход Google. Попробуйте снова.';
  });
  privateFile.onchange = async () => {
    warning.textContent = '';
    const file = privateFile.files[0];
    privateFile.value = '';
    if (!file) return;
    try {
      if (file.size > 16384) throw new Error('Допустимый размер файла профиля — 16 КиБ.');
      googleSession.configure(JSON.parse(await file.text()));
      setup.open = false;
      await prepare();
    } catch (error) {
      warning.textContent = error instanceof SyntaxError ? 'Профиль должен быть корректным JSON.' : error.message;
    }
  };
  connect.onclick = async () => {
    warning.textContent = '';
    if (!googleSession.current.profile) { setup.open = true; privateFile.focus(); return; }
    try {
      if (!googleSession.current.prepared && !globalThis.google?.accounts?.oauth2) {
        await googleSession.prepare();
        warning.textContent = 'Вход подготовлен. Нажмите «Войти через Google» ещё раз.';
        return;
      }
      if (!googleSession.current.prepared) await googleSession.prepare();
      await googleSession.connect();
    } catch { warning.textContent = 'Вход Google не завершён. Проверьте согласие и настройки веб-клиента.'; }
  };
  refresh.onclick = () => googleSession.refresh();
  disconnect.onclick = () => googleSession.disconnect();
  if (googleSession.current.profile) prepare();
  panel.append(status, times, actions, setup, warning);
  document.addEventListener('mw:beltanee-snapshot', render);
  render();
  return panel;
}
