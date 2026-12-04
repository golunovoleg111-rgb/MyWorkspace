import { googleSession } from './google-session.js';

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
  const status = element('p');
  status.setAttribute('role', 'status');
  const times = element('p');
  const setup = element('details');
  setup.append(element('summary', 'Настройка Google для администратора'),
    element('p', 'Укажите веб-клиент для этого адреса и закрытую книгу. Доступ проверяет Google.'));
  const client = element('input');
  const resource = element('input');
  const profile = element('select');
  const minutes = element('input');
  minutes.type = 'number';
  minutes.min = '2';
  minutes.max = '60';
  profile.append(new Option('Beltanee · прямое чтение', 'beltanee'), new Option('Data Center · проверяемая схема', 'data-center'));
  const config = googleSession.current.profile;
  client.value = config?.client ?? '';
  resource.value = config?.resource ?? '';
  profile.value = config?.profile ?? 'beltanee';
  minutes.value = String(config?.minutes ?? 5);
  for (const [label, field] of [['OAuth Client ID', client], ['Ссылка или ID закрытой таблицы', resource], ['Схема источника', profile], ['Интервал обновления, мин', minutes]]) {
    const wrapper = element('label', label);
    wrapper.append(field);
    setup.append(wrapper);
  }
  const cloud = element('a', 'Открыть Google Cloud');
  cloud.href = 'https://console.cloud.google.com/apis/credentials';
  cloud.target = '_blank';
  cloud.rel = 'noopener noreferrer';
  const save = element('button', 'Сохранить параметры');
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
    status.textContent = [messages[state.status], issues[state.failure] ?? (state.failure ? 'Проверьте состояние источника в диагностике.' : '')].filter(Boolean).join(' ');
    const when = date => new Date(date).toLocaleString('ru-RU');
    const parts = [];
    if (state.snapshot) parts.push(`Чтение ${when(state.snapshot.readAt)}`, state.snapshot.observedAt ? `Дата факта ${when(state.snapshot.observedAt)}` : 'Дата факта неизвестна');
    if (state.nextAt) parts.push(`Следующая попытка ${when(state.nextAt)}`);
    times.textContent = parts.join(' · ');
    connect.disabled = state.connecting || state.authorized;
    refresh.disabled = !state.authorized;
    disconnect.disabled = !state.authorized && !state.snapshot && !state.connecting;
  }

  save.onclick = () => {
    warning.textContent = '';
    try {
      googleSession.configure({ client: client.value, resource: resource.value, profile: profile.value, minutes: minutes.value });
      setup.open = false;
      googleSession.prepare().catch(() => { warning.textContent = 'Не удалось загрузить вход Google. Попробуйте снова.'; });
    } catch (error) { warning.textContent = error.message; }
  };
  connect.onclick = async () => {
    warning.textContent = '';
    if (!googleSession.current.profile) { setup.open = true; client.focus(); return; }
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
  setup.append(save, cloud);
  panel.append(status, times, actions, setup, warning);
  document.addEventListener('mw:beltanee-snapshot', render);
  render();
  return panel;
}
