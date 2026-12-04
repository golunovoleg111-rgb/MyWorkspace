import './workspace.css';
import './fbs-snapshot/analytics.css';
import './data-library/library.css';
import './unified/unified.css';
import { groups, resolveRoute } from './unified/routes.js';
import { mountScreen, mountSearch } from './unified/screens.js';

const find = id => document.getElementById(id);
const nav = find('workspace-nav');
const tabs = find('module-tabs');
const menu = document.querySelector('.menu-toggle');
const sidebarToggle = find('sidebar-toggle');
const theme = find('theme-toggle');
const main = find('workspace-main');
const views = new Map();
const lastTab = {};
let active;
let appearance = {};

try {
  appearance = JSON.parse(localStorage.getItem('mw.unified.appearance')) ?? {};
} catch { /* Defaults also work when storage is disabled. */ }

function setAppearance(patch = {}) {
  appearance = { ...appearance, ...patch };
  const dark = appearance.theme === 'dark';
  const compact = appearance.collapsed === true;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.sidebar = compact ? 'compact' : 'wide';
  document.documentElement.dataset.density = appearance.density === 'compact' ? 'compact' : 'normal';
  theme.setAttribute('aria-pressed', String(dark));
  sidebarToggle.setAttribute('aria-pressed', String(compact));
  sidebarToggle.setAttribute('aria-label', compact ? 'Развернуть меню' : 'Свернуть меню');
  sidebarToggle.textContent = compact ? '»' : 'Свернуть меню';
  try { localStorage.setItem('mw.unified.appearance', JSON.stringify(appearance)); }
  catch { /* The change still applies to the current session. */ }
}

const links = groups.map(group => {
  const [id, title, icon] = group;
  const link = document.createElement('a');
  link.href = '#' + group[3][0][0];
  link.title = title;
  link.dataset.group = id;
  link.innerHTML = `<svg aria-hidden="true"><use href="#icon-${icon}"/></svg><span>${title}</span>`;
  nav.append(link);
  return link;
});

function setMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  nav.classList.toggle('is-open', open);
}

async function navigate(focus = true) {
  const route = resolveRoute(location.hash, lastTab);
  const [groupId, groupTitle, , screens] = route.group;
  if (route.id !== 'evening') lastTab[groupId] = route.id;
  for (const [index, link] of links.entries()) {
    const group = groups[index];
    link.href = '#' + (lastTab[group[0]] ?? group[3][0][0]);
    if (group[0] === groupId) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  tabs.hidden = screens.length < 2;
  tabs.replaceChildren(...screens.map(([id, title]) => {
    const link = document.createElement('a');
    link.href = '#' + id;
    link.textContent = title;
    if (id === route.id) link.setAttribute('aria-current', 'page');
    return link;
  }));
  find('current-section').textContent = groupTitle;
  document.title = route.title + ' · MyWorkspace';
  setMenu(false);

  let entry = views.get(route.id);
  if (!entry) {
    const root = document.createElement('section');
    root.className = 'workspace-view';
    root.id = route.id === 'evening' ? 'control' : route.id;
    root.setAttribute('aria-label', route.title);
    find('workspace-views').append(root);
    entry = { root };
    views.set(route.id, entry);
    entry.ready = Promise.resolve(mountScreen(root, route, { setAppearance, getAppearance: () => appearance }))
      .then(refresh => { entry.refresh = refresh; })
      .catch(() => { root.textContent = 'Не удалось открыть экран. Обновите страницу для повторной попытки.'; });
  }
  active = route;
  for (const view of views.values()) view.root.hidden = view !== entry;
  await entry.ready;
  if (active !== route) return;
  await entry.refresh?.(route);
  if (active !== route) return;
  if (focus) {
    const heading = entry.root.querySelector('h1') ?? main;
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

menu.onclick = () => setMenu(menu.getAttribute('aria-expanded') !== 'true');
sidebarToggle.onclick = () => setAppearance({ collapsed: !appearance.collapsed });
theme.onclick = () => {
  setAppearance({ theme: appearance.theme === 'dark' ? 'light' : 'dark' });
  if (active?.id === 'appearance') views.get('appearance').refresh?.(active);
};
document.addEventListener('keydown', event => { if (event.key === 'Escape') setMenu(false); });
document.querySelector('.skip-link').onclick = event => {
  event.preventDefault();
  main.focus();
};
window.addEventListener('hashchange', () => navigate());
setAppearance();
mountSearch(find('search-open'));
navigate(false);
