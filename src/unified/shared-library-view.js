import { createGoogleReader, loadGoogleIdentity, loadGooglePicker } from '../web-edition/google-reader.js';
import { registry } from './local-sources.js';
import { googleSession } from './google-session.js';
import { makeSharedRecord, publishSharedRecord, readSharedRecord } from './shared-library.js';

const reader = createGoogleReader();
const storageKey = 'mw.shared-library';
const caps = {
  GOOGLE_SIGN_IN_REQUIRED: 'Войдите в Google Drive снова.', GOOGLE_FOLDER_UNVERIFIED: 'Выберите закрытую папку с подходящими правами.',
  GOOGLE_PRIVATE_ACL_UNVERIFIED: 'Не удалось подтвердить ограниченные права доступа. Проверьте настройки папки.',
  GOOGLE_PERMISSION_OR_QUOTA: 'Проверьте доступ Google или квоту.', GOOGLE_QUOTA: 'Google ограничил частоту. Повторите позднее.',
  GOOGLE_NOT_FOUND: 'Файл не предоставлен приложению. Выберите его в Google Picker.',
};

function node(tag, value) {
  const item = document.createElement(tag);
  if (value) item.textContent = value;
  return item;
}

function readConfig() {
  try { return JSON.parse(localStorage.getItem(storageKey)) ?? {}; }
  catch { return {}; }
}

export function sharedLibraryPanel() {
  const panel = node('section');
  panel.className = 'library-panel source-guide';
  panel.append(node('h2', 'Общая библиотека Google Drive'),
    node('p', 'После настройки закрытой папки здесь доступны проверенные публикации. Локальные файлы хранятся отдельно.'));
  const status = node('p');
  status.setAttribute('role', 'status');
  const controls = node('div');
  controls.className = 'web-actions';
  const results = node('div');
  const settings = node('details');
  settings.append(node('summary', 'Добавить закрытую папку и параметры Google Picker'));
  const preferences = readConfig();
  const apiKey = node('input');
  const project = node('input');
  apiKey.value = preferences.key ?? '';
  project.value = preferences.project ?? '';
  for (const [title, input] of [['Ограниченный ключ Picker', apiKey], ['Номер проекта Google', project]]) {
    const label = node('label', title);
    label.append(input);
    settings.append(label);
  }
  let folder = preferences.folder;
  let oauth;
  let authRevision = 0;
  let busy = false;
  const reportSelect = node('select');
  reportSelect.setAttribute('aria-label', 'Оригинал для общей публикации');
  const local = node('details');
  local.append(node('summary', 'Явная публикация оператором'), node('p', 'Публикация передаёт исходный файл целиком. Проверьте содержимое и ACL прежде чем продолжить. WB New исключён. Лимит 2,9 МБ.'), reportSelect);
  function button(label, work, host = controls) {
    const control = node('button', label);
    control.type = 'button';
    control.onclick = async () => {
      if (busy) return;
      busy = control.disabled = true;
      const token = authRevision;
      try { await work(token); }
      catch (error) {
        if (token === authRevision) status.textContent = caps[error.message] ?? error.message;
      } finally { busy = control.disabled = false; }
    };
    host.append(control);
    return control;
  }
  function ensure(token) {
    if (token !== authRevision || reader.status !== 'AUTHORIZED') throw new Error('GOOGLE_SIGN_IN_REQUIRED');
  }
  async function pick(token, chooseFolder = false) {
    ensure(token);
    const picker = await loadGooglePicker();
    ensure(token);
    const key = apiKey.value.trim();
    const number = project.value.trim();
    const selected = await reader.pickPrivateFile(picker, key, number, location.origin, chooseFolder);
    ensure(token);
    return selected;
  }
  async function draw(token) {
    ensure(token);
    if (!folder) { status.textContent = 'Выберите закрытую папку через Google Picker.'; return; }
    const selected = folder;
    const items = await reader.listLibrary(selected);
    ensure(token);
    results.replaceChildren();
    for (const file of items) {
      button('Получить · ' + file.name, async session => {
        await readSharedRecord(reader, registry, selected, file.id, () => ensure(session));
        ensure(session);
        document.dispatchEvent(new Event('mw:source-change'));
        status.textContent = 'Общий оригинал перепроверен и доступен в локальной библиотеке.';
      }, results);
    }
    status.textContent = items.length ? `Подтверждённых публикаций: ${items.length}.` : 'Публикаций с доступом для этой сессии пока нет.';
  }
  button('Войти для работы с Drive', async token => {
    const configured = googleSession.current.profile;
    if (!configured) throw new Error('Сначала сохраните веб-клиент Google в разделе «Подключения».');
    if (!oauth && !globalThis.google?.accounts?.oauth2) {
      oauth = await loadGoogleIdentity();
      status.textContent = 'Вход подготовлен. Нажмите «Войти для работы с Drive» ещё раз.';
      return;
    }
    oauth ??= await loadGoogleIdentity();
    await reader.connect(oauth, configured.client, 'drive');
    ensure(token);
    await draw(token);
  });
  button('Выбрать закрытую папку', async token => {
    const selected = await pick(token, true);
    if (!selected) return;
    await reader.verifyLibraryFolder(selected);
    ensure(token);
    folder = selected;
    localStorage.setItem(storageKey, JSON.stringify({ folder, key: apiKey.value.trim(), project: project.value.trim() }));
    settings.open = false;
    await draw(token);
  }, settings);
  button('Обновить общий список', draw);
  button('Предоставить доступ к опубликованному файлу', async token => {
    if (!folder) throw new Error('Сначала выберите согласованную папку.');
    const selected = await pick(token);
    if (selected) {
      await readSharedRecord(reader, registry, folder, selected, () => ensure(token));
      ensure(token);
      document.dispatchEvent(new Event('mw:source-change'));
      await draw(token);
    }
  });
  const signOut = node('button', 'Отключить Drive');
  function disconnect() {
    authRevision++;
    reader.disconnect(oauth);
    results.replaceChildren();
    status.textContent = 'Подключение Drive завершено. Локальный кеш доступен.';
  }
  signOut.onclick = disconnect;
  let profile = googleSession.current.profile;
  let googleWasConnected = googleSession.current.authorized;
  document.addEventListener('mw:beltanee-snapshot', () => {
    const state = googleSession.current;
    if (profile !== state.profile || (googleWasConnected && state.status === 'NOT_CONFIGURED')) disconnect();
    profile = state.profile;
    googleWasConnected = state.authorized;
  });
  controls.append(signOut);
  const localRefresh = async () => {
    const previous = reportSelect.value;
    reportSelect.replaceChildren(new Option('Выберите оригинал', ''));
    for (const report of (await registry.list()).filter(item => item.validation_status === 'ACCEPTED' && item.source_type !== 'WB_FBS_ORDERS')) {
      reportSelect.append(new Option(report.file_name, report.report_id));
    }
    if ([...reportSelect.options].some(option => option.value === previous)) reportSelect.value = previous;
  };
  local.addEventListener('toggle', () => {
    if (local.open) localRefresh().catch(error => { status.textContent = error.message; });
  });
  button('Проверить и опубликовать', async token => {
    ensure(token);
    if (!folder || !reportSelect.value) throw new Error('Выберите закрытую папку и проверенный оригинал.');
    if (!globalThis.navigator?.locks) throw new Error('Для публикации требуется браузер с блокировкой операций между вкладками.');
    const selected = (await registry.list()).find(item => item.report_id === reportSelect.value);
    if (!selected) throw new Error('Оригинал больше недоступен.');
    if (!window.confirm('Передать полный оригинал в согласованную закрытую папку? Подтвердите проверку содержимого и прав Google.')) return;
    const envelope = await makeSharedRecord(selected, await registry.getOriginal(selected));
    const selectedFolder = folder;
    const key = digest => 'mw.drive-pending:' + selectedFolder + ':' + digest;
    const pending = {
      read: digest => localStorage.getItem(key(digest)),
      save: (digest, id) => localStorage.setItem(key(digest), id),
      remove: digest => localStorage.removeItem(key(digest)),
    };
    const published = await navigator.locks.request('mw-drive-publish:' + selectedFolder, async () => {
      ensure(token);
      return publishSharedRecord(reader, selectedFolder, envelope, pending);
    });
    ensure(token);
    await draw(token);
    status.textContent = published.duplicate ? 'Эта ревизия уже опубликована.' : 'Общий оригинал опубликован и проверен.';
  }, local);
  status.textContent = folder ? 'Папка сохранена. Войдите для проверки доступа.' : 'Общая папка пока не настроена.';
  panel.append(status, controls, settings, local, results);
  return panel;
}
