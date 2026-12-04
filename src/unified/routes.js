export const groups = [
  ['home', 'Главная', 'home', [['home', 'Главная']]],
  ['analytics', 'Аналитический центр', 'chart', [
    ['store-overview', 'Обзор магазина'], ['analytics', 'FBS'], ['fbo', 'FBO'],
    ['size-grids', 'Размерные сетки'], ['trends', 'Динамика'], ['finance', 'Финансы'],
  ]],
  ['products', 'Товары', 'apps', [
    ['products', 'Каталог'], ['assortment', 'Управление ассортиментом'], ['product', 'Карточка товара'],
  ]],
  ['warehouse', 'Управление складом', 'scan', [
    ['cells', 'Ячейки и пустоты'], ['placement', 'Расстановка'], ['reserve', 'Резервы'], ['movements', 'Движения'],
  ]],
  ['replenishment', 'Пополнение', 'control', [
    ['decisions', 'Центр решений'], ['opportunities', 'Возможности'], ['work-plan', 'План работ'],
  ]],
  ['supplies', 'Поставки', 'folder', [
    ['supply-demand', 'Потребность'], ['supply-boxes', 'Подбор коробов'],
    ['supply-documents', 'Документы поставки'], ['supply-tracking', 'Контроль исполнения'],
  ]],
  ['assembly', 'Заказы и сборка', 'convert', [
    ['assembly', 'Сборочные задания'], ['converter', 'Конвертер'], ['calculator', 'Калькулятор остатков'],
  ]],
  ['data', 'Центр данных', 'table', [
    ['connections', 'Подключения'], ['library', 'Библиотека'], ['quality', 'Качество данных'],
  ]],
  ['settings', 'Настройки', 'settings', [
    ['settings', 'Рабочие правила'], ['appearance', 'Оформление'], ['automation', 'Автоматизация'], ['access', 'Доступ'],
  ]],
];

const aliases = { apps: 'assembly', control: 'evening' };
const routes = new Map(groups.flatMap((group) => group[3].map(([id, title]) => [id, { id, title, group }])));
routes.set('evening', { id: 'evening', title: 'Вечерний расчёт', group: groups[6] });

export function resolveRoute(hash, preferences = {}) {
  const [key, query] = hash.replace(/^#/, '').split('?', 2);
  const group = groups.find(([id]) => id === key);
  // A legacy hash for a screen always wins over a remembered group tab.
  const route = routes.get(Object.hasOwn(aliases, key) ? aliases[key] : key) ??
    routes.get(group?.[3].find(([id]) => id === preferences[key])?.[0] ?? group?.[3][0][0]) ??
    routes.get('home');
  return { ...route, params: new URLSearchParams(query) };
}

export function linkTo(id, params = {}) {
  const query = new URLSearchParams(params).toString();
  return '#' + id + (query ? '?' + query : '');
}
