import './workspace.css';
import { renderStockCalculator } from './stock-calculator.js';
import { mountDataLibrary } from './data-library/library-view.js';
import { mountFbsAnalytics } from './fbs-snapshot/analytics-view.js';

const sections = [
  { id: 'home', title: 'Главная', icon: 'home' },
  { id: 'analytics', title: 'Beltanee Analytics', icon: 'chart' },
  { id: 'library', title: 'Библиотека', icon: 'folder' },
  { id: 'calculator', title: 'Калькулятор остатков', icon: 'calculator' },
  { id: 'apps', title: 'Приложения', icon: 'apps', description: 'Каталог корпоративных приложений и подключённых рабочих инструментов.' },
  { id: 'control', title: 'Центр управления', icon: 'control', description: 'Панель для наблюдения за рабочими процессами, фоновыми агентами и автоматизацией.' },
  { id: 'settings', title: 'Настройки', icon: 'settings', description: 'Параметры рабочей среды и пользовательские предпочтения.' },
];

const nav = document.querySelector('#workspace-nav');
const menu = document.querySelector('.menu-toggle');
const home = document.querySelector('#home');
const calculator = document.querySelector('#calculator');
const library = document.querySelector('#library');
const analytics = document.querySelector('#analytics');
const overview = document.querySelector('#section-overview');
const sectionLabel = document.querySelector('#current-section');
const overviewTitle = document.querySelector('#overview-title');
const overviewIcon = document.querySelector('#overview-icon');
const overviewDescription = document.querySelector('#overview-description');
const views = { home, calculator, library, analytics };
let calculatorReady = false;
let libraryReady = false;
let refreshAnalytics;
let activeView;

const navLinks = sections.map(({ id, title, icon }) => {
  const link = document.createElement('a');
  link.href = '#' + id;
  link.innerHTML = `<svg aria-hidden="true"><use href="#icon-${icon}"/></svg><span>${title}</span>`;
  nav.append(link);
  return link;
});

function setMenu(open) {
  menu.setAttribute('aria-expanded', String(open));
  nav.classList.toggle('is-open', open);
}

function showSection(focusHeading = false) {
  const id = window.location.hash.slice(1);
  const section = sections.find(item => item.id === id) ?? sections[0];
  const view = views[section.id] ?? overview;
  if (view === overview) {
    overviewTitle.textContent = section.title;
    overviewIcon.setAttribute('href', '#icon-' + section.icon);
    overviewDescription.textContent = section.description;
  }
  if (view === calculator && !calculatorReady) {
    renderStockCalculator();
    calculatorReady = true;
  }
  if (view === library && !libraryReady) {
    mountDataLibrary(library);
    libraryReady = true;
  }
  if (view === analytics && activeView !== analytics) {
    refreshAnalytics ??= mountFbsAnalytics(analytics);
    refreshAnalytics();
  }
  activeView = view;
  for (const candidate of [...Object.values(views), overview]) candidate.hidden = candidate !== view;
  for (const [index, link] of navLinks.entries()) {
    if (sections[index] === section) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  sectionLabel.textContent = section.title;
  document.title = `${section.title} · MyWorkspace`;
  setMenu(false);
  if (focusHeading) {
    const heading = view.querySelector('h1');
    heading.tabIndex = -1;
    heading.focus({ preventScroll: true });
    window.scrollTo(0, 0);
  }
}

menu.addEventListener('click', () => setMenu(menu.getAttribute('aria-expanded') !== 'true'));
nav.addEventListener('click', event => {
  if (event.target.closest('a')?.matches('[aria-current="page"]')) showSection(true);
});
window.addEventListener('hashchange', () => showSection(true));

const today = document.querySelector('#today');
today.textContent = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' }).format(new Date());

try {
  const profile = JSON.parse(localStorage.getItem('myworkspace.profile.v1'));
  if (typeof profile?.name === 'string' && profile.name.trim()) {
    document.querySelector('#home-heading').textContent = `Чем сегодня займёмся, ${profile.name.trim()}?`;
  }
} catch {
  // The workspace also works with storage disabled or an unreadable saved profile.
}

showSection();
