import { googleSession } from './google-session.js';
import { selectSourceRevision } from '../data-library/source-selection.js';
import { flagFields } from './data-center.js';
import { beltaneeSession } from './beltanee-sheet.js';
import { linkTo } from './routes.js';
import { inspect, registry, scannerSnapshot } from './local-sources.js';

const number = new Intl.NumberFormat('ru-RU');
const display = value => value == null ? '—' : typeof value === 'number' ? number.format(value) : String(value);
const normalized = value => String(value ?? '').toLocaleLowerCase('ru');

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value != null) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function link(label, id, params) {
  const element = node('a', label, 'analytics-link');
  element.href = linkTo(id, params);
  return element;
}

function panel(title, text, to, label) {
  const element = node('section', null, 'analytics-panel unified-panel');
  element.append(node('h2', title), node('p', text));
  if (to) element.append(link(label, to));
  return element;
}

function heading(root, title, description) {
  const header = node('header', null, 'page-heading');
  header.append(node('h1', title));
  if (description) header.append(node('p', description));
  root.replaceChildren(header);
}

function resultsTable(root, columns, rows, { query = '', search = true } = {}) {
  const input = node('input');
  input.type = 'search';
  input.placeholder = 'Найти в списке';
  input.setAttribute('aria-label', 'Поиск в списке');
  input.value = query;
  const wrapper = node('div', null, 'unified-scroll');
  const table = node('table', null, 'unified-table');
  const headers = table.createTHead().insertRow();
  for (const [label] of columns) {
    const cell = node('th', label);
    cell.scope = 'col';
    headers.append(cell);
  }
  const body = table.createTBody();
  wrapper.append(table);
  const pagination = node('div', null, 'unified-pagination');
  const count = node('span');
  count.setAttribute('role', 'status');
  const previous = node('button', 'Назад');
  const next = node('button', 'Далее');
  pagination.append(count, previous, next);
  if (search) root.append(input);
  root.append(wrapper, pagination);
  let page = 0;
  let filtered = rows;
  const pageSize = 25;

  function draw() {
    const start = page * pageSize;
    body.replaceChildren();
    for (const row of filtered.slice(start, start + pageSize)) {
      const record = body.insertRow();
      for (const [, accessor] of columns) {
        const rendered = accessor(row);
        const cell = record.insertCell();
        cell.append(rendered instanceof Node ? rendered : display(rendered));
      }
    }
    count.textContent = filtered.length ? `${start + 1}–${Math.min(start + pageSize, filtered.length)} из ${filtered.length}` : 'Записей нет';
    previous.disabled = !page;
    next.disabled = start + pageSize >= filtered.length;
  }

  function filter() {
    const tokens = normalized(input.value).trim().split(/\s+/).filter(Boolean);
    filtered = tokens.length ? rows.filter(row => {
      const searchable = normalized(Object.values(row).filter(value => typeof value === 'string' || typeof value === 'number' || Array.isArray(value)).join(' '));
      return tokens.every(token => searchable.includes(token));
    }) : rows;
    page = 0;
    draw();
  }

  input.oninput = filter;
  previous.onclick = () => { page--; draw(); };
  next.onclick = () => { page++; draw(); };
  filter();
}

async function sourceScreen(root, route, type, draw, missing) {
  const reportList = await registry.list();
  const requested = route.params.get('report');
  const comparable = selectSourceRevision(reportList, { type, allowUndated: true });
  const selected = requested ? reportList.find(report => report.report_id === requested && report.source_type === type
    && report.validation_status === 'ACCEPTED') : comparable.entry;
  const candidates = selected ? [selected] : [];
  if (!candidates.length) {
    root.append(panel('Подходящего источника пока нет', missing, 'library', 'Открыть библиотеку'));
    return;
  }
  const select = node('select');
  select.setAttribute('aria-label', 'Исходный файл');
  select.hidden = true;
  select.append(...candidates.map(report => new Option(report.file_name, report.report_id)));
  const section = node('section', null, 'analytics-panel unified-panel');
  const data = node('div');
  const detail = node('p', `${selected.file_name} · ${selected.as_of ?? 'Дата факта неизвестна'}`);
  section.append(detail, data, link('История файлов в библиотеке', 'library'), select);
  if (!requested && comparable.skipped) section.append(node('p', 'Более новая непроверенная ревизия не использована.'));
  root.append(section);
  let revision = 0;
  select.value = candidates.some(report => report.report_id === route.params.get('report')) ? route.params.get('report') : '';
  if (!select.value) select.selectedIndex = 0;
  async function render() {
    const token = ++revision;
    const entry = candidates.find(report => report.report_id === select.value);
    data.replaceChildren(node('p', 'Проверяем оригинал…'));
    try {
      const result = await inspect(entry);
      if (token !== revision) return;
      data.replaceChildren(node('p', 'Импорт · ' + new Date(entry.imported_at).toLocaleString('ru-RU') + ' · ' + result.report.validation_status));
      if (result.report.validation_status !== 'ACCEPTED') throw new Error('Оригинал не прошёл повторную проверку.');
      if (typeof draw === 'function') draw(data, result, entry);
    } catch (error) {
      if (token === revision) data.append(panel('Источник недоступен', error.message, 'library', 'Открыть библиотеку'));
    }
  }
  select.onchange = render;
  return render();
}

const catalogColumns = [
  ['Артикул', row => row.seller_article], ['Размер', row => row.size_raw], ['Баркод', row => row.barcode],
  ['chrt_id', row => row.chrt_id], ['nmID', row => row.nm_id],
];
const cellColumns = [
  ['QR', row => row.qr_code], ['Ячейка', row => row.label],
  ['Зона', row => ({ office: 'Офис', warehouse2: 'Склад №2', reserve: 'Резерв' })[row.zone]],
  ['Остаток', row => row.remaining],
  ['Состояние', row => ({
    FILLED: 'Заполнена', EMPTY_WITH_HISTORY: 'Пустая с историей',
    EMPTY_NO_RECORDED_HISTORY: 'Без учтённых поступлений',
  })[row.state]],
];

function googleStatus(section, state, asOf) {
  const { status, failure, snapshot } = state;
  section.append(node('p', `${status} · Снимок ${asOf ?? 'без даты факта'} · Чтение ${snapshot.readAt}`));
  if (failure === 'GOOGLE_SIGN_IN_REQUIRED') {
    section.append(node('p', 'Срок входа истёк. Показан снимок до истечения доступа.'), link('Войти в Google', 'connections'));
  }
}

function historyPlot(rows) {
  if (rows.length < 2) return node('p', 'Для графика нужны наблюдения за две даты. Доступные значения приведены в таблице.');
  const chart = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  chart.setAttribute('viewBox', '0 0 640 190');
  chart.setAttribute('class', 'history-plot');
  chart.setAttribute('role', 'img');
  chart.setAttribute('aria-label', 'Динамика проверенных наблюдений. Точные значения в таблице ниже.');
  const time = rows.map(row => Date.parse(row.as_of));
  const start = time[0];
  const period = time.at(-1) - start;
  const max = rows.reduce((greatest, row) => Math.max(greatest, row.quantity), 0);
  const x = t => period ? 35 + (t - start) / period * 565 : 35;
  const y = v => max ? 158 - v / max * 126 : 158;
  const line = document.createElementNS(chart.namespaceURI, 'polyline');
  line.setAttribute('points', rows.map((row, i) => `${x(time[i])},${y(row.quantity)}`).join(' '));
  chart.append(line);
  for (const [index, row] of rows.entries()) {
    const dot = document.createElementNS(chart.namespaceURI, 'circle');
    dot.setAttribute('cx', x(time[index]));
    dot.setAttribute('cy', y(row.quantity));
    dot.setAttribute('r', '4');
    const label = document.createElementNS(chart.namespaceURI, 'title');
    label.textContent = `${row.as_of}: ${row.quantity}`;
    dot.append(label);
    chart.append(dot);
  }
  return chart;
}

function bar(label, value, max, route, params) {
  const row = node('div', null, 'unified-chart-row');
  const title = route ? link(label, route, params) : node('span', label);
  const meter = node('span', null, 'unified-chart-track');
  meter.setAttribute('aria-hidden', 'true');
  const fill = node('span');
  fill.style.width = `${max ? value / max * 100 : 0}%`;
  meter.append(fill);
  row.append(title, meter, node('strong', display(value)));
  return row;
}

function drawFlags(section, state) {
  const data = state.snapshot?.model?.assortment;
  if (!data) return;
  section.replaceChildren(node('h2', 'Проблемные позиции'));
  googleStatus(section, state, data.asOf);
  const counts = flagFields.map(([key, title]) => ({ key, title, count: data.rows.filter(row => row[key] === true).length }));
  section.append(node('p', data.retained ? 'Показана предыдущая подтверждённая ревизия.' : data.complete ? 'Количество наблюдаемых позиций по флагам.' : 'Охват неполный. Показаны подтверждённые записи.'));
  const scale = Math.max(...counts.map(row => row.count));
  for (const { key, title, count } of counts) section.append(bar(title, count, scale, 'assortment', { flag: key }));
}

function drawDataCenter(content, route, state) {
  const { model } = state.snapshot;
  const { id, params } = route;
  if (id === 'store-overview') {
    const overview = node('section', null, 'analytics-panel unified-panel');
    drawFlags(overview, state);
    content.append(overview);
    return;
  }
  const key = id === 'trends' ? 'history' : id === 'placement' ? 'boxes' : 'assortment';
  const data = model[key];
  const section = node('section', null, 'analytics-panel unified-panel');
  googleStatus(section, state, data.asOf);
  if (data.retained) section.append(node('p', 'Показана последняя подтверждённая ревизия. Новая не прошла проверку.'));
  if (!data.complete) section.append(node('p', `Охват не подтверждён. Замечаний: ${data.issues.length}.`));
  if (id === 'trends') {
    const select = node('select');
    select.setAttribute('aria-label', 'Показатель истории');
    const metrics = [...new Set(data.rows.map(row => row.metric))];
    select.append(...metrics.map(metric => new Option(metric, metric)));
    const chart = node('div');
    const update = () => {
      chart.replaceChildren();
      const rows = data.rows.filter(row => row.metric === select.value).sort((a, b) => a.as_of.localeCompare(b.as_of));
      const points = rows.slice(-31);
      if (points.length) chart.append(node('p', `${points[0].as_of.slice(0, 10)} — ${points.at(-1).as_of.slice(0, 10)} · ${select.value}`));
      chart.append(historyPlot(points));
    };
    section.append(select, chart);
    select.onchange = update;
    update();
    resultsTable(section, [['Показатель', row => row.metric], ['Дата', row => row.as_of], ['Значение', row => row.quantity], ['Строка', row => row.row]], data.rows);
  } else if (id === 'placement') {
    resultsTable(section, [['BOX_ID', row => row.box_id], ['Адрес', row => row.address], ['Зона', row => row.zone],
      ['Тип', row => row.kind], ['Баркод', row => row.barcode], ['Количество', row => row.quantity], ['Заметка', row => row.note],
      ['Цвет', row => row.color]], data.rows, { query: params.get('q') ?? '' });
  } else {
    const flag = params.get('flag');
    const sku = params.get('sku');
    const activeFlag = flagFields.find(([key]) => key === flag);
    const rows = data.rows.filter(row => (!activeFlag || row[flag] === true) && (!sku || row.sku === sku));
    if (activeFlag) section.append(node('p', activeFlag[1]), link('Показать все позиции', 'assortment'));
    if (sku) {
      const byBarcode = new Set(rows.map(row => row.barcode));
      const boxes = model.boxes.rows.filter(row => byBarcode.has(row.barcode));
      section.append(node('h2', 'Размеры и товарные признаки'));
      resultsTable(section, [['Артикул', row => row.article], ['Размер', row => row.size], ['Баркод', row => row.barcode], ['Строка источника', row => row.row]], rows);
      section.append(node('h2', 'Физическое размещение'),
        node('p', `Дата факта размещения · ${model.boxes.asOf} · ${model.boxes.complete ? 'Охват подтверждён' : 'Охват не подтверждён'}`));
      resultsTable(section, [['BOX_ID', row => row.box_id], ['Адрес', row => row.address], ['Баркод', row => row.barcode],
        ['Наблюдаемое количество', row => row.quantity], ['Строка источника', row => row.row]], boxes);
    } else {
      resultsTable(section, [['Товар', row => link(row.article, 'product', { sku: row.sku, profile: 'data-center' })],
        ['Размер', row => row.size], ['Баркод', row => row.barcode], ...flagFields.map(([key, title]) =>
          [title, row => row[key] == null ? null : row[key] ? 'Да' : 'Нет'])], rows, { query: params.get('q') ?? '' });
    }
  }
  content.append(section);
}

async function home(root) {
  heading(root, 'Операционный обзор', 'Остатки, задачи и источники склада в одной рабочей области.');
  const hero = node('section', null, 'workspace-hero');
  const online = googleSession.current;
  const headline = node('div');
  headline.append(node('p', 'BELTANEE ANALYTICS'), node('h2', 'Рабочий день под контролем'),
    node('p', online.authorized ? 'Источники Google обновляются в этой вкладке.' : 'Подключите данные, чтобы увидеть актуальные задачи и наблюдения.'));
  const call = link(online.authorized ? 'Открыть решения' : 'Подключить Google', online.authorized ? 'decisions' : 'connections');
  call.className = 'primary-action';
  hero.append(headline, call);
  root.append(hero);
  const kpis = node('div', null, 'unified-kpis');
  const metrics = [
    ['Рабочий остаток FBS', 'working_remaining', 'analytics'], ['Резерв', 'reserve_remaining', 'reserve'],
    ['Рабочие ячейки', 'working_cells', 'cells'], ['Заполненность рабочих ячеек', 'working_fill_percent', 'cells'],
  ];
  const values = metrics.map(([label, , id]) => {
    const card = node('article', null, 'unified-kpi');
    const value = node('strong', '—');
    card.append(link(label, id), value);
    kpis.append(card);
    return value;
  });
  const primary = panel('Проблемные позиции', 'Для диаграммы нужен проверенный источник ассортимента.', 'store-overview', 'Открыть обзор магазина');
  const sourceState = beltaneeSession.current;
  if (sourceState.snapshot?.model) drawFlags(primary, sourceState);
  else primary.classList.add('unified-chart-empty');
  const routes = node('div', null, 'unified-decision-grid');
  routes.append(
    panel('Ячейки и пустоты', 'Откройте складской снимок и проверьте историю ячеек.', 'cells', 'Проверить ячейки'),
    panel('Пополнение', 'Сопоставьте доступный запас и подтверждённые источники.', 'decisions', 'Открыть центр решений'),
    panel('Поставки', 'Проверьте входные данные для подбора коробов.', 'supply-demand', 'Открыть потребность'),
  );
  const source = panel('Состояние источников', 'Читаем локальный реестр…', 'quality', 'Проверить качество');
  root.append(kpis, primary, routes, source);
  const [inventory, reports] = await Promise.allSettled([scannerSnapshot(), registry.list()]);
  if (inventory.status === 'fulfilled' && inventory.value) {
    const { metrics: current } = inventory.value;
    for (const [index, [, key]] of metrics.entries()) {
      const value = current[key];
      values[index].textContent = key === 'working_fill_percent' && value != null ? number.format(Math.round(value * 10) / 10) + '%' : display(value);
    }
    source.append(node('p', 'Складской снимок · ' + (inventory.value.snapshot.finished_at ?? 'дата выгрузки неизвестна')));
    if (inventory.value.skippedNewer) source.append(node('p', 'Более поздний снимок не прошёл проверку.'));
  }
  source.querySelector('p').textContent = reports.status === 'fulfilled'
    ? (reports.value.length ? `Отчётов в библиотеке: ${reports.value.length}.` : 'Локальная библиотека пока пуста.')
    : 'Не удалось прочитать локальный реестр.';
}

const prerequisites = {
  finance: ['Финансовый источник недоступен', 'Для расчёта нужны проверенные фактические показатели и утверждённые правила.', 'quality', 'Проверить источники'],
  movements: ['Движения недоступны', 'Нужен подтверждённый журнал движений или заявок.', 'quality', 'Проверить источники'],
  automation: ['Ручной режим', 'Утренний цикл 10:30 МСК и вечерний цикл 18:30 МСК запускает оператор.', 'evening', 'Открыть вечерний расчёт'],
  access: ['Локальный профиль', 'Рабочие данные доступны в этом профиле браузера. Общей записи и индивидуальных прав пока нет.', 'connections', 'Проверить подключения'],
};

export async function mountScreen(root, route, settings) {
  const { id } = route;
  if (id === 'home') {
    const refresh = () => { if (!root.hidden) home(root); };
    document.addEventListener('mw:beltanee-snapshot', refresh);
    document.addEventListener('mw:scanner-import', refresh);
    document.addEventListener('mw:source-change', refresh);
    return () => home(root);
  }
  if (id === 'library') {
    const { mountDataLibrary } = await import('../data-library/library-view.js');
    mountDataLibrary(root, registry);
    const { sharedLibraryPanel } = await import('./shared-library-view.js');
    root.append(sharedLibraryPanel());
    return;
  }
  if (id === 'calculator') {
    const { renderStockCalculator } = await import('../stock-calculator.js');
    const workspace = node('div');
    workspace.id = 'stockCalculatorWorkspace';
    root.append(link('Из библиотеки · вечерний расчёт', 'evening'), workspace);
    renderStockCalculator();
    return;
  }
  if (['work-plan', 'supply-demand', 'supply-boxes', 'supply-documents', 'supply-tracking'].includes(id)) {
    heading(root, route.title);
    const { mountPlanning } = await import('./planning-view.js');
    return mountPlanning(root, id);
  }
  if (id === 'analytics' || id === 'opportunities' || id === 'decisions' || id === 'evening' || id === 'settings' || id === 'connections') {
    const { mountOperations, mountControl, mountWebSettings } = await import('../web-edition/web-view.js');
    if (id === 'evening') return mountControl(root);
    if (id === 'settings') return mountWebSettings(root, 'rules');
    if (id === 'connections') {
      const { googleProfile } = await import('./google-profile-view.js');
      const { scannerChannelPanel } = await import('./scanner-channel-view.js');
      heading(root, route.title, 'Настройте источники один раз. Файлы и даты проверки можно открыть из библиотеки.');
      const grid = node('div', null, 'connection-grid');
      const library = panel('Библиотека отчётов', 'Загрузите WB New перед вечерним расчётом. Номенклатуру и другие отчёты обновляйте по необходимости.', 'library', 'Открыть библиотеку');
      library.classList.add('connection-card');
      grid.append(googleProfile(), scannerChannelPanel(), library);
      root.append(grid);
      return;
    }
    if (id === 'decisions' || id === 'opportunities') {
      heading(root, route.title, 'Кандидаты на пополнение из проверенных наблюдений.');
      const { replenishmentPanel } = await import('./planning-view.js');
      const refreshPlan = await replenishmentPanel(root);
      return refreshPlan;
    }
    const { mountFbsAnalytics } = await import('../fbs-snapshot/analytics-view.js');
    const refresh = mountFbsAnalytics(root, registry);
    const diagnostics = node('details', null, 'unified-panel');
    diagnostics.append(node('summary', 'Расширенная сверка отчётов'));
    root.append(diagnostics);
    const refreshOperations = mountOperations(diagnostics);
    return () => { refresh(); refreshOperations(); };
  }
  if (id === 'appearance') {
    const render = () => {
      heading(root, route.title, 'Тема и плотность сохраняются в этом браузере.');
      const options = node('section', null, 'analytics-panel unified-panel');
      for (const [name, label, values] of [
        ['theme', 'Тема', [['light', 'Светлая'], ['dark', 'Тёмная']]],
        ['density', 'Плотность таблиц', [['normal', 'Обычная'], ['compact', 'Компактная']]],
      ]) {
        const field = node('label', label);
        const select = node('select');
        select.append(...values.map(([value, name]) => new Option(name, value)));
        select.value = settings.getAppearance()[name] ?? values[0][0];
        select.onchange = () => settings.setAppearance({ [name]: select.value });
        field.append(select);
        options.append(field);
      }
      root.append(options);
    };
    return render;
  }

  if (id === 'converter') {
    heading(root, route.title, 'Объединение CSV кодов маркировки в порядке выбора файлов.');
    const { mergeMarkingCsv, MAX_CSV_BYTES } = await import('./marking-csv.js');
    const card = panel('Коды маркировки', 'Каждая непустая строка сохраняется побайтно. Дубликаты остаются в файле.');
    const picker = node('input');
    picker.type = 'file';
    picker.accept = '.csv';
    picker.multiple = true;
    picker.setAttribute('aria-label', 'CSV кодов маркировки');
    const status = node('p');
    status.setAttribute('role', 'status');
    const button = node('button', 'Объединить и скачать', 'primary-action');
    button.onclick = async () => {
      button.disabled = true;
      picker.disabled = true;
      try {
        const files = Array.from(picker.files);
        if (!files.length || files.some(file => !/\.csv$/i.test(file.name))) throw new Error('Выберите CSV-файлы.');
        if (files.reduce((sum, file) => sum + file.size, 0) > MAX_CSV_BYTES) throw new Error('Общий размер CSV превышает 100 МБ.');
        const bytes = await Promise.all(files.map(async file => new Uint8Array(await file.arrayBuffer())));
        const result = mergeMarkingCsv(bytes);
        const objectUrl = URL.createObjectURL(new Blob([result.bytes], { type: 'text/csv' }));
        const download = node('a');
        download.href = objectUrl;
        download.download = 'marking-codes.csv';
        download.click();
        setTimeout(() => URL.revokeObjectURL(objectUrl), 1000);
        status.textContent = `Строк: ${result.rows}. Повторов: ${result.duplicates}.`;
      } catch (error) {
        status.textContent = error.message;
      } finally {
        button.disabled = false;
        picker.disabled = false;
      }
    };
    card.append(picker, button, status);
    const fallback = node('a', 'Открыть автономный FBS Конвертер', 'analytics-link');
    fallback.href = 'https://golunovoleg111-rgb.github.io/FBS-CONVERTER/';
    fallback.rel = 'noopener noreferrer';
    fallback.target = '_blank';
    const print = panel('Сборочный лист XLS / XLSX', 'Формат D:G, до 30 МБ. Подготовьте PDF A4 или распечатайте лист.');
    const workbook = node('input');
    workbook.type = 'file';
    workbook.accept = '.xls,.xlsx';
    workbook.setAttribute('aria-label', 'Сборочный XLS / XLSX');
    const order = node('textarea');
    order.rows = 3;
    const orderLabel = node('label', 'Порядок артикулов · один префикс на строку');
    orderLabel.append(order);
    const preview = node('section', null, 'unified-picking-print');
    const report = node('p');
    report.setAttribute('role', 'status');
    const prepare = node('button', 'Подготовить лист A4', 'primary-action');
    prepare.onclick = async () => {
      prepare.disabled = true;
      preview.replaceChildren();
      try {
        const selected = workbook.files[0];
        if (!selected || !/\.xlsx?$/i.test(selected.name) || selected.size > 30_000_000) throw new Error('Выберите XLS или XLSX до 30 МБ.');
        const bytes = new Uint8Array(await selected.arrayBuffer());
        const route = order.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        const result = /\.xls$/i.test(selected.name)
          ? (await import('./picking-xls.js')).groupLegacyPickingSheet(bytes, route)
          : (await import('./picking-sheet.js')).groupPickingSheet(bytes, route);
        const layout = node('select');
        layout.setAttribute('aria-label', 'Разбивка сборочного листа');
        layout.append(new Option('Общий лист', 'all'));
        if (result.canSplit) layout.append(...result.brands.map(item => new Option(item.name, item.name)));
        const selection = () => result.brands.find(item => item.name === layout.value) ?? result;
        const draw = () => {
          const selected = selection();
          preview.replaceChildren(node('h2', 'Сборочное задание FBS' + (selected.name ? ' · ' + selected.name : '')),
            node('p', `Изделий: ${selected.total}. Позиций: ${selected.rows.length}.`));
          const table = node('table', null, 'unified-table');
          const headers = table.createTHead().insertRow();
          for (const title of ['Наименование', 'Размер', 'Цвет', 'Артикул продавца', 'Количество']) headers.append(node('th', title));
          const body = table.createTBody();
          for (const row of selected.rows) {
            const line = body.insertRow();
            for (const cell of [...row.fields, String(row.quantity)]) line.insertCell().textContent = cell;
          }
          preview.append(table);
        };
        layout.onchange = draw;
        const output = node('button', 'Печать / Сохранить PDF');
        output.onclick = () => window.print();
        const pdf = node('button', 'Скачать PDF A4');
        pdf.onclick = async () => {
          pdf.disabled = true;
          try {
            const selected = selection();
            const { makePickingPdf } = await import('./picking-pdf.js');
            const address = URL.createObjectURL(await makePickingPdf(selected));
            const anchor = node('a');
            anchor.href = address;
            anchor.download = 'fbs-picking.pdf';
            anchor.click();
            setTimeout(() => URL.revokeObjectURL(address), 1000);
          } catch (error) { report.textContent = error.message; }
          finally { pdf.disabled = false; }
        };
        commands.replaceChildren(layout, output, pdf);
        report.textContent = 'Сборочный лист подготовлен.';
        draw();
      } catch (error) {
        commands.replaceChildren();
        report.textContent = error.message;
      } finally {
        prepare.disabled = false;
      }
    };
    const commands = node('div', null, 'web-actions');
    const scroll = node('div', null, 'unified-scroll');
    scroll.append(preview);
    print.append(workbook, orderLabel, prepare, commands, report, scroll, fallback);
    root.append(card, print);
    return;
  }
  if (prerequisites[id]) {
    heading(root, route.title);
    root.append(panel(...prerequisites[id]));
    return;
  }

  const render = async current => {
    heading(root, current.title);
    const content = node('div');
    root.append(content);
    try {
      const google = beltaneeSession.current;
      if (google.snapshot?.model && (['store-overview', 'trends', 'assortment', 'placement'].includes(id)
        || (id === 'product' && current.params.get('profile') === 'data-center'))) {
        drawDataCenter(content, current, google);
      } else if (id === 'placement' || (id === 'product' && current.params.get('profile') === 'data-center')) {
        content.append(panel('Профиль Data Center недоступен', 'Подключите закрытый источник с подтверждённой схемой.', 'connections', 'Открыть подключения'));
      } else if (id === 'store-overview' || id === 'trends') {
        const { snapshot, status, failure } = google;
        if (!snapshot) {
          content.append(panel('Снимок Google недоступен', 'Подключите закрытую таблицу профиля Beltanee.', 'connections', 'Открыть подключения'));
          return;
        }
        const data = snapshot.datasets[id === 'trends' ? 'history' : 'overview'];
        const section = node('section', null, 'analytics-panel unified-panel');
        section.append(node('p', `${data.range} · ${status} · Чтение ${snapshot.readAt}`),
          node('p', 'Дата наблюдения берётся из строк источника. Пропуски и ошибки показаны как «—».'),
          node('p', `Ячеек с ошибками Google: ${data.faults.length}`));
        const firstRow = Number(data.range.match(/![A-Z]+(\d+)/)[1]);
        const rows = data.rows.map((values, index) => ({ values, index: firstRow + index })).filter(row => row.values.some(value => value != null));
        const columns = [['Строка', row => row.index], ...Array.from({ length: data.rows[0].length }, (_, index) =>
          [String.fromCharCode(65 + index), row => row.values[index]])];
        if (failure === 'GOOGLE_SIGN_IN_REQUIRED') section.append(
          node('p', 'Срок входа истёк. Показан снимок до истечения доступа.'), link('Войти в Google', 'connections'));
        resultsTable(section, columns, rows);
        content.append(section);
      } else if (id === 'quality') {
        const reports = await registry.list();
        const section = node('section', null, 'analytics-panel unified-panel');
        section.append(node('p', 'Статус при импорте. Для повторной проверки и просмотра оригинала откройте отчёт в библиотеке.'));
        if (!reports.length) section.append(link('Импортировать отчёт', 'library'));
        resultsTable(section, [['Файл', row => row.file_name], ['Тип', row => row.source_type],
          ['Статус', row => row.validation_status], ['Дата выгрузки', row => row.finished_at],
          ['Дата импорта', row => row.imported_at], ['SHA-256', row => row.sha256]], reports);
        content.append(section);
      } else if (['cells', 'reserve'].includes(id)) {
        const result = await scannerSnapshot();
        if (!result) {
          content.append(panel('Складской снимок недоступен', 'Выберите принятую выгрузку FBS Scanner.', 'library', 'Открыть библиотеку'));
          return;
        }
        const section = node('section', null, 'analytics-panel unified-panel');
        section.append(node('p', 'Снимок · ' + (result.snapshot.finished_at ?? 'дата выгрузки неизвестна')));
        if (result.skippedNewer) section.append(node('p', 'Более поздний снимок не прошёл проверку.'));
        const rows = result.snapshot.cells.filter(row => id !== 'reserve' || row.zone === 'reserve');
        resultsTable(section, cellColumns, rows, { query: current.params.get('q') ?? '' });
        content.append(section);
      } else if (id === 'fbo') {
        await sourceScreen(content, current, 'WB_FBO_STOCK', (host, result) => {
          host.append(node('p', 'Семантика итогового остатка требует подтверждения. Транзит отображается отдельно.'));
          resultsTable(host, [['Артикул', row => row.seller_article], ['Размер', row => row.size_raw],
            ['Баркод', row => row.barcode], ['РФ', row => row.rf_qty], ['К клиенту', row => row.transit_customer],
            ['Возврат', row => row.transit_return], ['Качество', row => row.stock_quality]], result.snapshot.rows);
        }, 'Импортируйте XLSX отчёт WB FBO.');
      } else if (id === 'assembly') {
        await sourceScreen(content, current, 'WB_FBS_ORDERS', (host, result) => {
          resultsTable(host, [['Задание', row => row.task_id], ['Артикул', row => row.seller_article],
            ['Размер', row => row.size_raw], ['Склад', row => row.seller_warehouse], ['Статус', row => row.status_raw]],
          result.snapshot.rows, { query: current.params.get('q') ?? '' });
        }, 'Импортируйте XLSX заданий WB FBS. Вечерний расчёт доступен отдельно.');
        content.append(link('Проверить вечерний расчёт', 'evening'));
      } else {
        await sourceScreen(content, current, 'PRODUCT_CATALOG', (host, result, entry) => {
          const key = current.params.get('sku');
          if (id === 'assortment') host.append(node('p', 'Доступны записи каталога. Подтверждённые статусы ассортимента требуют отдельного источника.'));
          if (id === 'size-grids') host.append(node('p', 'Размеры из каталога. Полнота запаса по размерам здесь не подтверждена.'));
          const rows = id === 'product' && key ? result.catalog.rows.filter(row => row.chrt_id === key) : result.catalog.rows;
          const columns = [['Карточка', row => link(row.chrt_id, 'product', { sku: row.chrt_id, report: entry.report_id })], ...catalogColumns];
          resultsTable(host, id === 'product' && key ? catalogColumns : columns, rows, { query: current.params.get('q') ?? '' });
        }, 'Импортируйте проверенную выгрузку каталога.');
      }
    } catch (error) {
      content.replaceChildren(panel('Чтение источников недоступно', error.message, 'library', 'Открыть библиотеку'));
    }
  };
  if (['store-overview', 'trends', 'assortment', 'placement', 'product'].includes(id)) {
    let currentRoute = route;
    document.addEventListener('mw:beltanee-snapshot', () => render(currentRoute));
    return current => {
      currentRoute = current;
      return render(current);
    };
  }
  return render;
}

export function mountSearch(trigger) {
  const dialog = node('dialog', null, 'unified-search');
  dialog.setAttribute('aria-labelledby', 'search-title');
  const title = node('h2', 'Поиск по рабочей области');
  title.id = 'search-title';
  const form = node('form');
  const query = node('input');
  query.type = 'search';
  query.required = true;
  query.placeholder = 'Артикул, баркод, QR или задание';
  query.setAttribute('aria-label', 'Поисковый запрос');
  const submit = node('button', 'Найти');
  const close = node('button', 'Закрыть');
  close.type = 'button';
  close.onclick = () => dialog.close();
  form.append(query, submit, close);
  const output = node('div');
  dialog.append(title, form, output);
  document.body.append(dialog);
  trigger.onclick = () => { dialog.showModal(); query.focus(); };
  dialog.addEventListener('click', event => { if (event.target.closest('a')) dialog.close(); });
  let revision = 0;
  document.addEventListener('mw:beltanee-snapshot', () => {
    revision++;
    output.replaceChildren();
  });
  form.onsubmit = async event => {
    event.preventDefault();
    const term = query.value.trim();
    if (!term) return;
    const token = ++revision;
    output.replaceChildren(node('p', 'Проверяем локальные источники…'));
    try {
      const reports = await registry.list();
      const results = [];
      const available = reports.filter(row => row.validation_status === 'ACCEPTED');
      for (const [source, id] of [['PRODUCT_CATALOG', 'products'], ['WB_FBS_ORDERS', 'assembly']]) {
        const entry = available.find(row => row.source_type === source);
        if (!entry) continue;
        const inspected = await inspect(entry);
        const rows = inspected.catalog?.rows ?? inspected.snapshot?.rows ?? [];
        for (const row of rows.filter(row => [row.barcode, row.barcode_raw, row.seller_article, row.task_id, row.chrt_id, row.size_raw]
          .some(value => normalized(value).includes(normalized(term))))) {
          results.push({ label: [row.seller_article, row.size_raw, row.task_id ?? row.barcode].filter(Boolean).join(' · '),
            id: row.chrt_id ? 'product' : id, params: row.chrt_id ? { sku: row.chrt_id, report: entry.report_id } : { q: term, report: entry.report_id } });
        }
      }
      const center = beltaneeSession.current.snapshot?.model;
      for (const row of center?.assortment.rows ?? []) {
        if ([row.sku, row.barcode, row.article, row.size].some(value => normalized(value).includes(normalized(term)))) {
          results.push({ label: `${row.article} · ${row.size} · ${row.barcode} · Data Center`,
            id: 'product', params: { sku: row.sku, profile: 'data-center' } });
        }
      }
      for (const row of center?.boxes.rows ?? []) {
        if ([row.box_id, row.address, row.barcode].some(value => normalized(value).includes(normalized(term)))) {
          results.push({ label: `${row.box_id} · ${row.address} · ${row.barcode}`,
            id: 'placement', params: { q: row.box_id } });
        }
      }
      const scanner = await scannerSnapshot();
      for (const cell of scanner?.snapshot.cells ?? []) {
        if (normalized([cell.qr_code, cell.label, cell.zone].join(' ')).includes(normalized(term))) {
          results.push({ label: [cell.label, cell.qr_code].join(' · '), id: 'cells', params: { q: cell.qr_code } });
        }
      }
      if (token !== revision) return;
      output.replaceChildren();
      resultsTable(output, [['Результат', row => link(row.label, row.id, row.params)]], results, { search: false });
    } catch (error) {
      if (token === revision) output.replaceChildren(node('p', 'Поиск недоступен. ' + error.message));
    }
  };
}
