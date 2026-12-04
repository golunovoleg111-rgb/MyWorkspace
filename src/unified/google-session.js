import { createGoogleReader, loadGoogleIdentity } from '../web-edition/google-reader.js';
import { beltaneeSession } from './beltanee-sheet.js';

function storedProfile() {
  try { return JSON.parse(localStorage.getItem('mw.unified.google')); }
  catch { return null; }
}

export function googleConfig(value) {
  const client = String(value?.client ?? '').trim();
  let resource = String(value?.resource ?? '').trim();
  if (resource.includes('://')) {
    const url = new URL(resource);
    if (url.origin !== 'https://docs.google.com') throw new Error('Вставьте ссылку на книгу Google Sheets.');
    resource = /^\/spreadsheets\/d\/([\w-]+)(?:\/|$)/.exec(url.pathname)?.[1] ?? '';
  }
  if (!/^[\w.-]+\.apps\.googleusercontent\.com$/.test(client)) throw new Error('Укажите Client ID веб-приложения Google.');
  if (!/^[\w-]{8,200}$/.test(resource)) throw new Error('Укажите ссылку или ID закрытой книги.');
  const minutes = Number(value.minutes ?? 5);
  if (!Number.isInteger(minutes) || minutes < 2 || minutes > 60) throw new Error('Интервал обновления: от 2 до 60 минут.');
  return { client, resource, profile: value.profile === 'data-center' ? 'data-center' : 'beltanee', minutes };
}

export function createGoogleSession({
  reader = createGoogleReader(), snapshots = beltaneeSession, identity = loadGoogleIdentity,
  now = Date.now, visible = () => document.visibilityState === 'visible',
  schedule = setTimeout, cancel = clearTimeout, publish = () => {}, initial = storedProfile(),
  save = value => localStorage.setItem('mw.unified.google', JSON.stringify(value)),
} = {}) {
  let profile = null;
  try { profile = initial ? googleConfig(initial) : null; } catch { /* Older invalid preferences open setup. */ }
  let oauth;
  let pendingIdentity;
  let timer;
  let expiry;
  let active;
  let inFlight;
  let nextAt = null;
  let paused = false;
  let failures = 0;
  let revision = 0;
  let connecting = false;
  function notify() { publish(); }
  function stop() { cancel(timer); cancel(expiry); nextAt = null; }
  function expire() {
    stop();
    active = null;
    revision++;
    inFlight = undefined;
    snapshots.requireSignIn();
    notify();
  }
  function disconnect() {
    stop();
    active = null;
    inFlight = undefined;
    paused = false;
    connecting = false;
    failures = 0;
    revision++;
    reader.disconnect(oauth);
    snapshots.clear();
    notify();
  }
  function tick(delay) {
    cancel(timer);
    nextAt = now() + delay;
    timer = schedule(() => { if (visible()) refresh(); }, delay);
  }
  function refresh(manual = false) {
    if (!active || paused) return Promise.resolve(snapshots.current);
    if (reader.status !== 'AUTHORIZED') { expire(); return Promise.resolve(snapshots.current); }
    if (inFlight) return inFlight;
    if (nextAt && now() < nextAt && (!manual || failures)) return Promise.resolve(snapshots.current);
    const current = revision;
    const source = active;
    inFlight = (async () => {
      const result = await snapshots.refresh(reader, source.resource, source.profile);
      if (current !== revision) return snapshots.current;
      if (result.failure === 'GOOGLE_SIGN_IN_REQUIRED') { expire(); return result; }
      if (['GOOGLE_PERMISSION_OR_QUOTA', 'GOOGLE_NOT_FOUND'].includes(result.failure)) {
        paused = true;
        stop();
      } else {
        failures = result.failure ? failures + 1 : 0;
        tick(source.minutes * 60_000 * (2 ** Math.min(failures, 2)));
      }
      notify();
      return result;
    })().finally(() => { if (current === revision) inFlight = undefined; });
    notify();
    return inFlight;
  }
  return {
    get current() { return { profile, prepared: Boolean(oauth), connecting, authorized: Boolean(active) && reader.status === 'AUTHORIZED' && !paused, nextAt, ...snapshots.current }; },
    configure(value) {
      const validated = googleConfig(value);
      if (JSON.stringify(validated) !== JSON.stringify(profile)) disconnect();
      try { save(validated); } catch { /* The configuration stays available for this tab. */ }
      profile = validated;
      notify();
    },
    prepare() {
      if (oauth) return Promise.resolve();
      pendingIdentity ??= identity().then(value => { oauth = value; notify(); }).finally(() => { pendingIdentity = undefined; });
      return pendingIdentity;
    },
    async connect() {
      if (!profile || !oauth || connecting) return;
      disconnect();
      const current = revision;
      connecting = true;
      const selected = profile;
      notify();
      try {
        await reader.connect(oauth, selected.client, 'sheets');
        if (revision !== current) return;
        active = selected;
        expiry = schedule(expire, Math.min(2147483647, Math.max(0, reader.expiresAt - now())));
        await refresh(true);
      } finally {
        if (revision === current) { connecting = false; notify(); }
      }
    },
    refresh: () => refresh(true),
    visible() { if (visible()) refresh(); },
    disconnect,
  };
}

export const googleSession = createGoogleSession({
  publish: () => globalThis.document?.dispatchEvent(new Event('mw:beltanee-snapshot')),
});

if (globalThis.document) {
  document.addEventListener('visibilitychange', () => googleSession.visible());
  window.addEventListener('pageshow', () => googleSession.visible());
}
