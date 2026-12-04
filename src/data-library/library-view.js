import { detectSourceFile, sourceTitles } from './source-detection.js';
import { createLocalRuns, createRunLibraryLifecycle } from '../web-edition/run-storage.js';
import { WB_FBO_STOCK, WB_FBS_ORDERS } from '../web-edition/wb-reports.js';
import { mountReportPreview } from './report-preview.js';
import './library.css';
import { createIndexedDbStorage } from './indexeddb-storage.js';
import { createReportRegistry } from './report-registry.js';
import { PRODUCT_CATALOG } from '../product-catalog/catalog.js';
import { mountCatalogPreview } from '../product-catalog/catalog-view.js';
import { FBS_ZONE_STOCK, WB_FBS_STOCK, ZONE_NAMES, isStockReport, isWorkingZone } from '../fbs-stock/stock-report.js';
import { mountStockPreview } from '../fbs-stock/stock-view.js';

const STATUS = {
  ACCEPTED: 'Структурные проверки пройдены',
  PARTIAL: 'Неполная выгрузка',
  QUARANTINE: 'Критические ошибки',
};
const METRICS = {
  boxes: 'Ячейки',
  details: 'Детализированные ячейки',
  items: 'Записи изделий',
  stored: 'Записи stored',
  picked: 'Записи picked',
  replenishment: 'Ответы о пополнении',
};
const CATALOG_METRICS = {
  rows: 'Строки',
  unique_barcodes: 'Уникальные баркоды',
  unique_chrt_ids: 'Уникальные chrt_id',
  unique_seller_articles: 'Артикулы продавца',
  unique_nm_ids: 'Артикулы WB',
  duplicate_rows: 'Дубли связей',
  conflicts: 'Конфликтные строки',
  incomplete_rows: 'Неполные строки',
};
const STOCK_METRICS = {
  rows: 'Строки',
  unique_barcodes: 'Валидные баркоды',
  positive_rows: 'Положительные строки',
  zero_rows: 'Строки с явным нулём',
  duplicate_rows: 'Повторные баркоды',
  unknown_qty_rows: 'Неизвестные количества',
  unidentified_qty: 'Неидентифицированные единицы',
};
const ISSUE_LABEL = { error: 'Ошибка', incomplete: 'Неполнота', warning: 'Предупреждение' };
const number = new Intl.NumberFormat('ru-RU');
const localDate = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'medium', timeStyle: 'short' });
const sourceDate = new Intl.DateTimeFormat('ru-RU', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: 'UTC',
});

function node(tag, value, className) {
  const element = document.createElement(tag);
  if (value != null) element.textContent = value;
  if (className) element.className = className;
  return element;
}

function statusBadge(status) {
  const badge = node('span', status, 'library-badge');
  badge.dataset.status = status;
  return badge;
}

function date(value, source = false) {
  if (!value) return node('span', '—');
  const label = (source ? sourceDate : localDate).format(new Date(value)) + (source ? ' UTC' : '');
  const time = node('time', label);
  time.dateTime = value;
  time.title = value;
  return time;
}

function pair(label, value, className) {
  const group = node('div', null, className);
  const description = node('dd');
  description.append(value);
  group.append(node('dt', label), description);
  return group;
}

function showError(error, prefix) {
  if (error?.name === 'QuotaExceededError') return prefix + ' Недостаточно места в локальном хранилище браузера.';
  return prefix + ' ' + (error?.message || 'Хранилище недоступно.');
}

export function mountDataLibrary(root, registry = createReportRegistry(createIndexedDbStorage())) {
  root.insertAdjacentHTML('beforeend', `
    <div class="library-workspace">
      <header class="page-heading library-heading">
        <div><h1>Библиотека</h1><p>Импорт и проверка складских отчётов и каталогов номенклатуры.</p></div>
        <div class="library-import">
          <label for="library-source-type">Тип импорта</label>
          <select id="library-source-type" data-library-source-type>
            <option value="auto" selected>Распознать по содержимому</option>
            <option value="FBS_INVENTORY">FBS Scanner (.json)</option>
            <option value="PRODUCT_CATALOG">Номенклатура (.xlsx)</option>
            <option value="FBS_ZONE_STOCK">Остаток зоны Scanner (.xlsx)</option>
            <option value="WB_FBS_STOCK">Заявленный остаток WB FBS (.xlsx)</option>
            <option value="WB_FBO_STOCK">Остатки WB FBO (.xlsx)</option>
            <option value="WB_FBS_ORDERS">Сборочные задания WB FBS (.xlsx)</option>
          </select>
          <div class="library-zone" data-library-zone-control hidden>
            <label for="library-stock-zone">Рабочая зона</label>
            <select id="library-stock-zone" data-library-zone required>
              <option value="">Выберите зону</option>
              <option value="office">Офис</option>
              <option value="warehouse2">Склад №2</option>
            </select>
          </div>
          <button type="button" class="primary-action" data-library-import disabled>Обновить данные</button>
          <div class="library-drop" data-library-drop>Перетащите JSON или XLSX</div>
          <div data-library-draft hidden></div>
          <input type="file" accept=".json,application/json" hidden aria-label="Исходный файл отчёта" data-library-file>
        </div>
      </header>
      <section class="library-panel source-guide" aria-label="Регламент обновления">
        <h2>Что обновлять и когда</h2>
        <dl><div><dt>Google</dt><dd>Сводная, ассортимент и история обновляются из подключённой книги.</dd></div>
        <div><dt>Scanner</dt><dd>Для ячеек запускайте полный сбор заранее, когда нужен свежий снимок. Вечером для расчёта достаточно подтверждённых остатков двух рабочих зон.</dd></div>
        <div><dt>WB New</dt><dd>Загрузите новый оригинал один раз перед вечерним расчётом, после сборки и подсорта.</dd></div>
        <div><dt>WB FBS, FBO и каталог</dt><dd>Добавляйте при изменении источника или отсутствии нужных полей. Пригодную выгрузку повторно загружать не нужно.</dd></div></dl>
      </section>
      <p class="library-local"><svg aria-hidden="true"><use href="#icon-folder"/></svg>
        <span><strong>Локальное хранилище</strong> Оригиналы и результаты проверок доступны в этом браузере. Очистка данных сайта удалит файлы.</span>
      </p>
      <p class="library-feedback" data-library-feedback role="status" hidden></p>
      <p class="library-feedback library-error" data-library-error role="alert" hidden></p>
      <section class="library-panel" aria-labelledby="library-reports-title">
        <div class="library-panel-heading">
          <div><h2 id="library-reports-title">Импортированные отчёты</h2><p data-library-count></p></div>
          <div class="library-filters">
            <label>Имя файла<input type="search" placeholder="Поиск по имени" data-library-search></label>
            <label><span id="library-filter-type-label">Тип источника</span><select data-library-filter-type aria-labelledby="library-filter-type-label">
              <option value="">Все источники</option>
              <option>FBS_INVENTORY</option><option>PRODUCT_CATALOG</option><option>FBS_ZONE_STOCK</option>
              <option>WB_FBS_STOCK</option><option>WB_FBO_STOCK</option><option>WB_FBS_ORDERS</option>
            </select></label>
            <label><span id="library-filter-zone-label">Зона</span><select data-library-filter-zone aria-labelledby="library-filter-zone-label">
              <option value="">Все зоны</option><option value="office">Офис</option><option value="warehouse2">Склад №2</option>
            </select></label>
            <label><span id="library-filter-label">Статус проверки</span><select data-library-filter aria-labelledby="library-filter-label">
              <option value="">Все статусы</option>
              <option value="ACCEPTED">ACCEPTED</option>
              <option value="PARTIAL">PARTIAL</option>
              <option value="QUARANTINE">QUARANTINE</option>
            </select></label>
          </div>
        </div>
        <button type="button" class="library-secondary" data-library-export-register disabled>Скачать обезличенный реестр</button>
        <div data-library-list aria-busy="true"></div>
        <div data-library-pages class="web-actions" hidden></div>
      </section>
      <article class="library-panel library-report" id="library-report-card" data-library-report aria-labelledby="library-report-title" hidden></article>
    </div>
  `);

  const lifecycle = createRunLibraryLifecycle(registry, createLocalRuns());
  const find = name => root.querySelector(`[data-library-${name}]`);
  const picker = find('file');
  const importButton = find('import');
  const sourceType = find('source-type');
  const zone = find('zone');
  const zoneControl = find('zone-control');
  const list = find('list');
  const count = find('count');
  const search = find('search');
  const filter = find('filter');
  const filterType = find('filter-type');
  const filterZone = find('filter-zone');
  const card = find('report');
  const feedback = find('feedback');
  const pages = find('pages');
  const register = find('export-register');
  const pageSize = 25;
  let page = 0;
  const alert = find('error');
  let reports = [];
  let activeReport;
  let loadFailed = false;
  let importing = false;

  function message(target, value) {
    target.textContent = value;
    target.hidden = !value;
  }

  function filteredReports() {
    const query = search.value.trim().toLocaleLowerCase('ru-RU');
    return reports.filter(report => report.file_name.toLocaleLowerCase('ru-RU').includes(query)
      && (!filter.value || report.validation_status === filter.value)
      && (!filterType.value || report.source_type === filterType.value)
      && (!filterZone.value || report.zone === filterZone.value));
  }

  function renderList() {
    const filtered = filteredReports();
    const lastPage = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
    page = Math.min(page, lastPage);
    pages.hidden = lastPage === 0;
    pages.replaceChildren();
    register.disabled = !filtered.length;
    if (lastPage) {
      for (const [label, delta, disabled] of [['Назад', -1, page === 0], ['Далее', 1, page === lastPage]]) {
        const button = node('button', label, 'library-secondary');
        button.type = 'button';
        button.disabled = disabled;
        button.addEventListener('click', () => { page += delta; renderList(); pages.querySelector('button:not(:disabled)')?.focus(); });
        pages.append(button);
      }
    }
    count.textContent = loadFailed ? '' : `Показано ${number.format(filtered.length)} из ${number.format(reports.length)}`;
    list.replaceChildren();
    if (!filtered.length) {
      let empty = 'Отчётов пока нет. Выберите тип импорта и загрузите файл.';
      if (loadFailed) empty = 'Список отчётов недоступен.';
      else if (search.value.trim() || filter.value || filterType.value || filterZone.value) empty = 'По заданным условиям отчёты не найдены.';
      list.append(node('p', empty, 'library-empty'));
      return;
    }

    const wrap = node('div', null, 'library-table-wrap');
    const table = node('table', null, 'library-table');
    const head = table.createTHead().insertRow();
    for (const label of ['Файл', 'Статус проверки', 'Импорт', 'Начало выгрузки']) {
      const header = node('th', label);
      header.scope = 'col';
      head.append(header);
    }
    const body = table.createTBody();
    for (const report of filtered.slice(page * pageSize, (page + 1) * pageSize)) {
      const row = body.insertRow();
      const open = node('button', report.file_name, 'library-open');
      open.type = 'button';
      open.setAttribute('aria-controls', 'library-report-card');
      if (report.report_id === activeReport?.report_id) row.classList.add('is-selected');
      open.addEventListener('click', () => {
        selectReport(report);
        card.querySelector('h2').focus();
        registry.inspect(report).then(verified => {
          if (activeReport !== report) return;
          if (verified.report.validation_status === report.validation_status
              && JSON.stringify(verified.report.validation) === JSON.stringify(report.validation)) {
            card.querySelector('.library-facts').append(pair('Проверка оригинала', 'Текущая редакция · правила Web 1'));
          } else selectReport({ ...report, ...verified.report, validator_checked: true });
        }).catch(() => {
          if (activeReport !== report) return;
          card.append(node('p', 'Повторная проверка не завершена. Проверьте доступность и хэш оригинала.', 'library-error'));
        });
      });
      const name = row.insertCell();
      name.append(open, node('small', report.source_type, 'library-source'));
      row.insertCell().append(statusBadge(report.validation_status));
      row.insertCell().append(date(report.imported_at));
      row.insertCell().append((report.source_type !== 'FBS_INVENTORY')
        ? node('span', 'Дата исходных данных неизвестна')
        : date(report.started_at, true));
    }
    wrap.append(table);
    list.append(wrap);
  }

  async function download(report) {
    const original = await registry.getOriginal(report);
    const url = URL.createObjectURL(original);
    const link = node('a');
    link.href = url;
    link.download = report.file_name;
    root.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function selectReport(report) {
    activeReport = report;
    renderList();
    const heading = node('div', null, 'library-report-heading');
    const title = node('h2', report.file_name);
    title.id = 'library-report-title';
    title.tabIndex = -1;
    const info = node('div', null, 'library-report-name');
    info.append(statusBadge(report.validation_status), title, node('p', STATUS[report.validation_status]));
    const original = node('button', 'Скачать оригинал', 'library-secondary');
    original.type = 'button';
    const downloadError = node('p', null, 'library-feedback library-error');
    downloadError.setAttribute('role', 'alert');
    downloadError.hidden = true;
    original.addEventListener('click', async () => {
      original.disabled = true;
      message(downloadError, '');
      try {
        await download(report);
      } catch (error) {
        message(downloadError, showError(error, 'Не удалось скачать оригинал.'));
      } finally {
        original.disabled = false;
      }
    });
    const actions = node('div', null, 'web-actions');
    const remove = node('button', 'Удалить локальный отчёт', 'library-secondary');
    remove.type = 'button';
    remove.addEventListener('click', async () => {
      if (!window.confirm('Удалить исходный файл и его карточку из этого браузера?')) return;
      remove.disabled = true;
      try {
        await lifecycle.remove(report.report_id);
        reports = reports.filter(item => item.report_id !== report.report_id);
        if (activeReport?.report_id === report.report_id) {
          activeReport = null;
          card.replaceChildren();
          card.hidden = true;
          importButton.focus();
        }
        renderList();
        message(feedback, 'Локальный отчёт удалён.');
      } catch (error) { message(downloadError, error.message); }
      finally { remove.disabled = false; }
    });
    actions.append(original, remove);
    heading.append(info, actions);

    const isCatalog = report.source_type === PRODUCT_CATALOG;
    const isStock = isStockReport(report.source_type);
    const isOrders = report.source_type === WB_FBS_ORDERS;
    const isFbo = report.source_type === WB_FBO_STOCK;
    const isWb = isOrders || isFbo;
    const isZoneStock = report.source_type === FBS_ZONE_STOCK;
    const facts = node('dl', null, 'library-facts');
    facts.append(
      pair('Источник', report.source_type),
      pair('Версия формата', report.format_version ?? '—'),
      ...(report.validator_checked ? [pair('Проверка оригинала', 'Текущая редакция · правила Web 1')] : []),
      pair('Размер', `${number.format(report.size_bytes)} байт`),
      pair('Дата импорта', date(report.imported_at)),
      ...(isCatalog || isStock || isWb ? [pair('Исходные данные', 'Дата исходных данных неизвестна')] : [
        pair('Начало выгрузки', date(report.started_at, true)),
        pair('Завершение выгрузки', date(report.finished_at, true)),
      ]),
      ...(isZoneStock ? [
        pair('Рабочая зона', ZONE_NAMES[report.zone] ?? '—'),
        pair('Основание назначения', report.zone_assignment === 'user_confirmed' ? 'Подтверждена пользователем' : '—'),
      ] : []),
      ...(isStock ? [pair('Охват', isZoneStock ? 'Полнота данных по зоне неизвестна' : 'Склад продавца и кабинет не подтверждены')] : []),
      pair('ID отчёта', report.report_id, 'library-identity'),
      pair('SHA-256', report.sha256, 'library-identity'),
    );

    const { validation } = report;
    const metrics = node('dl', null, 'library-metrics');
    if (isStock && report.validation_status === 'ACCEPTED') {
      const total = validation.stats.total_qty;
      metrics.append(pair(isZoneStock ? 'Учётный остаток зоны' : 'Заявленный остаток WB FBS',
        number.format(typeof total === 'string' ? BigInt(total) : total)));
    }
    const metricLabels = isStock ? STOCK_METRICS : isCatalog ? CATALOG_METRICS : isWb ? { rows: 'Строки', accepted_rows: 'Распознано' } : METRICS;
    for (const [field, label] of Object.entries(metricLabels)) {
      const value = validation.stats[field];
      metrics.append(pair(label, value == null ? '—' : number.format(typeof value === 'string' ? BigInt(value) : value)));
    }

    const results = node('section', null, 'library-results');
    results.append(node('h3', 'Результаты проверки'));
    const summary = node('dl', null, 'library-diagnostic-counts');
    summary.append(
      pair('Критические ошибки', number.format(validation.error_count)),
      pair('Признаки неполноты', number.format(validation.incomplete_count)),
      pair('Предупреждения', number.format(validation.warning_count)),
    );
    results.append(summary);
    if (validation.diagnostics.length) {
      const diagnostics = node('ul', null, 'library-diagnostics');
      for (const issue of validation.diagnostics) {
        const item = node('li');
        const type = node('strong', ISSUE_LABEL[issue.severity], 'library-issue-type');
        type.dataset.severity = issue.severity;
        item.append(type, node('span', `${issue.message} (${number.format(issue.count)})`));
        if (issue.samples.length) item.append(node('small', issue.samples.join(' · ')));
        diagnostics.append(item);
      }
      results.append(diagnostics);
    }
    if (isWb) {
      results.append(node('p', isOrders
        ? 'Исходный файл заказов остаётся в локальной библиотеке. Обзор показывает только учётные поля.'
        : 'Остаток РФ и транзиты показаны отдельно. Заявленные числа не подтверждают доступность продажи.', 'library-note'));
    } else if (isStock) {
      results.append(node('p', isZoneStock
        ? 'ACCEPTED подтверждает структуру отчёта. Полнота, актуальность и доступность продажи неизвестны.'
        : 'ACCEPTED подтверждает структуру отчёта. Остатки заявлены на WB. Физический запас и активность листинга требуют отдельного подтверждения.', 'library-note'));
    } else results.append(node('p', isCatalog
      ? 'ACCEPTED подтверждает структуру каталога. Полнота и свежесть ассортимента, активность карточек и доступность продажи требуют отдельного подтверждения.'
      : 'ACCEPTED подтверждает прохождение структурных проверок. Актуальность остатков, физическая ревизия и возможность обновления Wildberries требуют отдельного подтверждения.', 'library-note'));
    card.replaceChildren(heading, downloadError, facts, metrics, results);
    card.hidden = false;
    if ((isCatalog || isStock || isWb) && report.validation_status === 'ACCEPTED') {
      const preview = node('section', null, 'library-catalog-preview');
      card.append(preview);
      if (isCatalog) mountCatalogPreview(preview, report, registry);
      else if (isStock) mountStockPreview(preview, report, registry);
      else mountReportPreview(preview, {
        title: isOrders ? 'Учётные данные заданий' : 'Строки WB FBO', searchLabel: 'Поиск в отчёте',
        placeholder: 'Артикул или размер', searchFields: ['seller_article', 'size_raw'],
        columns: isOrders
          ? [['seller_article', 'Артикул'], ['size_raw', 'Размер'], ['status_raw', 'Статус'], ['row', 'Строка XLSX']]
          : [['barcode', 'Баркод'], ['seller_article', 'Артикул'], ['rf_qty', 'РФ'], ['transit_customer', 'К получателям'],
            ['transit_return', 'Возвраты'], ['tracked_qty', 'Условный итог'], ['excluded_qty', 'Вне РФ'], ['stock_quality', 'Качество склада'], ['control_quality', 'Контроль J'], ['row', 'Строка XLSX']],
        async load() { return (await registry.inspect(report)).snapshot; },
      });
    }
  }

  function updateFileType() {
    zoneControl.hidden = sourceType.value !== FBS_ZONE_STOCK;
    if (zoneControl.hidden) zone.value = '';
    picker.accept = sourceType.value === 'auto' ? '.json,.xlsx' : sourceType.value !== 'FBS_INVENTORY'
      ? '.xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      : '.json,application/json';
  }

  sourceType.addEventListener('change', updateFileType);
  updateFileType();
  importButton.addEventListener('click', () => {
    if (sourceType.value === FBS_ZONE_STOCK && !isWorkingZone(zone.value)) {
      message(alert, 'Перед импортом выберите рабочую зону.');
      zone.focus();
      return;
    }
    picker.click();
  });
  const draft = find('draft');
  const drop = find('drop');
  let fileRevision = 0;
  async function prepare(file) {
    if (!file || importing) return;
    if (sourceType.value !== 'auto') { await importFile(file); return; }
    const token = ++fileRevision;
    draft.hidden = false;
    draft.replaceChildren(node('p', 'Определяем тип файла…'));
    let type;
    try { type = await detectSourceFile(file); }
    catch (error) {
      if (token === fileRevision) draft.replaceChildren(node('p', showError(error, 'Не удалось прочитать файл.')));
      return;
    }
    if (token !== fileRevision) return;
    const types = node('select');
    types.setAttribute('aria-label', 'Тип выбранного файла');
    types.append(new Option('Укажите тип', ''), ...Object.entries(sourceTitles).map(([key, title]) => new Option(title, key)));
    types.value = type ?? '';
    const area = node('select');
    area.setAttribute('aria-label', 'Зона выбранного файла');
    area.append(new Option('Укажите рабочую зону', ''), new Option('Офис', 'office'), new Option('Склад №2', 'warehouse2'));
    const account = node('input');
    account.setAttribute('aria-label', 'Кабинет выбранного файла');
    account.placeholder = 'Кабинет, если подтверждён';
    const date = node('input');
    date.type = 'datetime-local';
    date.setAttribute('aria-label', 'Дата наблюдения файла МСК');
    const details = node('details');
    details.append(node('summary', 'Подтверждённый кабинет и дата наблюдения'), account, date,
      node('p', 'Дата указывается по Москве. Без подтверждения оставьте поля пустыми.'));
    const confirm = node('button', 'Проверить и сохранить');
    confirm.className = 'primary-action';
    const configure = () => { area.hidden = types.value !== FBS_ZONE_STOCK; confirm.disabled = !types.value || (!area.hidden && !area.value); };
    types.onchange = area.onchange = configure;
    confirm.onclick = async () => {
      confirm.disabled = true;
      const saved = await importFile(file, types.value, area.value, {
        account: account.value.trim(), observedAt: date.value ? date.value + ':00+03:00' : null,
      });
      if (saved && token === fileRevision) { draft.hidden = true; draft.replaceChildren(); }
      else configure();
    };
    draft.replaceChildren(node('strong', file.name), node('p', type ? 'Тип определён по структуре. Проверьте перед сохранением.' : 'Формат неоднозначен. Выберите тип для проверки.'), types, area, details, confirm);
    configure();
  }
  picker.addEventListener('change', () => {
    const [file] = picker.files;
    picker.value = '';
    prepare(file);
  });
  drop.addEventListener('dragover', event => { event.preventDefault(); });
  drop.addEventListener('drop', event => {
    event.preventDefault();
    if (event.dataTransfer.files.length !== 1) { message(alert, 'Перетащите один отчёт за раз.'); return; }
    prepare(event.dataTransfer.files[0]);
  });
  async function importFile(file, type = sourceType.value, area = zone.value, metadata = {}) {
    if (!file || importing) return;
    importing = true;
    importButton.disabled = true;
    sourceType.disabled = true;
    zone.disabled = true;
    message(alert, '');
    message(feedback, 'Проверяем файл и сохраняем оригинал…');
    try {
      const { report, duplicate } = await registry.importFile(file, type, { zone: area, ...metadata });
      if (loadFailed) {
        try {
          reports = await registry.list();
          loadFailed = false;
        } catch (error) {
          message(alert, showError(error, 'Не удалось прочитать весь список отчётов.'));
        }
      }
      if (!reports.some(existing => existing.report_id === report.report_id)) reports.unshift(report);
      selectReport(report);
      message(feedback, duplicate ? 'Этот файл уже импортирован. Открыта существующая карточка.' : 'Оригинал сохранён и проверен.');
      document.dispatchEvent(new Event('mw:source-change'));
      return true;
    } catch (error) {
      message(feedback, '');
      message(alert, showError(error, 'Не удалось импортировать файл.'));
    } finally {
      importing = false;
      sourceType.disabled = false;
      zone.disabled = false;
      importButton.disabled = false;
    }
  }

  function resetPage() { page = 0; renderList(); }
  search.addEventListener('input', resetPage);
  filter.addEventListener('change', resetPage);
  filterType.addEventListener('change', resetPage);
  filterZone.addEventListener('change', resetPage);
  register.addEventListener('click', () => {
    const statuses = ['ACCEPTED', 'PARTIAL', 'QUARANTINE'];
    const types = ['FBS_INVENTORY', 'PRODUCT_CATALOG', 'FBS_ZONE_STOCK', 'WB_FBS_STOCK', 'WB_FBO_STOCK', 'WB_FBS_ORDERS'];
    const rows = filteredReports().map(report => ({
      type: types.includes(report.source_type) ? report.source_type : 'UNKNOWN',
      zone: isWorkingZone(report.zone) ? report.zone : null,
      status: statuses.includes(report.validation_status) ? report.validation_status : 'UNKNOWN',
      errors: Number(report.validation?.error_count) || 0,
      warnings: Number(report.validation?.warning_count) || 0,
      incomplete: Number(report.validation?.incomplete_count) || 0,
    }));
    const address = URL.createObjectURL(new Blob([JSON.stringify({ version: 1, rows }, null, 2)], { type: 'application/json' }));
    const link = node('a');
    link.href = address;
    link.download = 'anonymous-report-register.json';
    root.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(address), 1000);
  });
  list.textContent = 'Загрузка отчётов…';
  const refresh = () => registry.list().then(loaded => {
    loadFailed = false;
    reports = loaded;
  }).catch(error => {
    loadFailed = true;
    message(alert, showError(error, 'Не удалось загрузить список отчётов.'));
  }).finally(() => {
    renderList();
    list.setAttribute('aria-busy', 'false');
    importButton.disabled = false;
  });
  document.addEventListener('mw:scanner-import', refresh);
  document.addEventListener('mw:source-change', refresh);
  refresh();
}
