import './web-view.css';
import { registry } from '../unified/local-sources.js';
import { selectSourceRevision } from '../data-library/source-selection.js';
import { WB_FBO_STOCK, WB_FBS_ORDERS } from './wb-reports.js';
import { evening, makeReconciliation } from './operations.js';
import { buildApprovedOutput, inspectOutputTemplate } from './output.js';
import { compareRunRows, createLocalRuns, createRunLibraryLifecycle, exportSummary, sha256, stringify, verifySummary } from './run-storage.js';
import { createGoogleReader, loadGoogleIdentity, loadGooglePicker } from './google-reader.js';

const SOURCES = [
  ['office', 'Остаток офиса', 'FBS_ZONE_STOCK', 'office'],
  ['warehouse2', 'Остаток склада №2', 'FBS_ZONE_STOCK', 'warehouse2'],
  ['orders', 'Задания WB FBS', WB_FBS_ORDERS],
  ['catalog', 'Каталог', 'PRODUCT_CATALOG'],
  ['wb', 'Заявленные остатки WB FBS', 'WB_FBS_STOCK'],
  ['scanner', 'Полный снимок Scanner JSON', 'FBS_INVENTORY'],
  ['fbo', 'WB FBO', WB_FBO_STOCK],
];
const CONFIRMATIONS = [
  ['morning', 'Утренняя сборка и списание завершены'], ['sorting', 'Подсорт и пополнение завершены'],
  ['coverage', 'Подтверждён полный охват обеих зон и заказов New'],
  ['missingMeansZero', 'По контракту полных выгрузок зон отсутствие строки означает ноль'],
  ['disjoint', 'Отчёты охватывают непересекающиеся зоны'],
  ['sameAccount', 'Подтверждён один кабинет для выбранных источников'],
  ['noPending', 'Перенесённых и ещё не списанных заказов нет'],
  ['cutoffStable', 'Отсечки согласованы; переходы, отмены и возвраты проверены'],
  ['catalog', 'Идентификация и охват каталога проверены'],
  ['zeros', 'Явные нули разрешены для принятого режима WB'],
  ['approvedTemplate', 'Подтверждаю актуальность выбранного шаблона и режима WB'],
  ['replaceCoverage', 'Для replace приложен подтверждённый полный целевой список баркодов'],
];
const MUST_CONFIRM = new Set(['office', 'warehouse2', 'orders', 'catalog', 'wb']);
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const localRuns = createLocalRuns();
const lifecycle = createRunLibraryLifecycle(registry, localRuns);

function el(tag, value, name) {
  const item = document.createElement(tag);
  if (value != null) item.textContent = value;
  if (name) item.className = name;
  return item;
}

function labeled(name, input) {
  const label = el('label', name);
  input.setAttribute('aria-label', name);
  label.append(input);
  return label;
}

function action(label, run) {
  const button = el('button', label, 'library-secondary');
  button.type = 'button';
  button.addEventListener('click', run);
  return button;
}

function download(name, bytes, type = 'application/json') {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const link = el('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function settings() {
  try {
    const current = JSON.parse(localStorage.getItem('mw.web.settings') ?? '{}') ?? {};
    return { critical: 5, legacyFbs: 10, legacyFbo: 7, ...current };
  } catch { return { critical: 5, legacyFbs: 10, legacyFbo: 7 }; }
}

const rulesVersion = 2;

function moscowIso(value) {
  return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value ?? '') ? value + ':00+03:00' : null;
}

function readLocal(key) {
  try { return JSON.parse(localStorage.getItem('mw.web.' + key) ?? 'null'); }
  catch { return null; }
}

function writeLocal(key, value) {
  localStorage.setItem('mw.web.' + key, JSON.stringify(value));
}

function searchTable(where, values, fields) {
  where.replaceChildren();
  if (!values.length) {
    where.append(el('p', 'Нет записей для выбранных источников.'));
    return;
  }
  const input = el('input');
  input.type = 'search';
  const info = el('p');
  info.setAttribute('role', 'status');
  const wrapper = el('div', null, 'library-table-wrap');
  const table = el('table', null, 'library-table library-catalog-table');
  const heading = table.createTHead().insertRow();
  for (const [label] of fields) {
    const th = el('th', label);
    th.scope = 'col';
    heading.append(th);
  }
  const body = table.createTBody();
  wrapper.append(table);
  const pager = el('div', null, 'web-actions');
  let page = 0;
  let sort = null;
  const previous = action('Назад', () => { page--; render(); });
  const next = action('Далее', () => { page++; render(); });
  const sortBy = el('select');
  sortBy.append(new Option('Как в отчёте', ''));
  fields.forEach(([label], index) => sortBy.append(new Option(label, index)));
  pager.append(previous, next);
  where.append(labeled('Фильтр записей', input), labeled('Сортировка', sortBy), info, wrapper, pager);
  const tableRows = values.map(value => fields.map(([, get]) => get(value)));
  function render() {
    const query = input.value.toLocaleLowerCase('ru').trim();
    const filtered = tableRows.filter(row => row.some(value => String(value ?? '').toLocaleLowerCase('ru').includes(query)));
    if (sort !== null) filtered.sort((a, b) => String(a[sort] ?? '').localeCompare(String(b[sort] ?? ''), 'ru', { numeric: true }));
    previous.disabled = page === 0;
    next.disabled = (page + 1) * 25 >= filtered.length;
    body.replaceChildren();
    for (const row of filtered.slice(page * 25, (page + 1) * 25)) {
      const current = body.insertRow();
      for (const value of row) current.insertCell().textContent = value ?? '—';
    }
    info.textContent = filtered.length ? `Строки ${page * 25 + 1}–${Math.min((page + 1) * 25, filtered.length)} из ${filtered.length}` : 'Совпадений нет.';
  }
  input.addEventListener('input', () => { page = 0; render(); });
  sortBy.addEventListener('change', () => { sort = sortBy.value === '' ? null : Number(sortBy.value); page = 0; render(); });
  render();
}

function mountHistory(root) {
  const output = el('div', null, 'web-data');
  root.append(el('h2', 'История запусков'), output);
  return async () => {
    try {
      const runs = (await localRuns.list()).sort((a, b) => b.created_at.localeCompare(a.created_at));
      searchTable(output, runs, [
        ['Время', run => run.created_at], ['Результат', run => run.mode],
        ['Ревизия', run => run.id], ['Источников', run => Object.keys(run.sources).length],
        ['Строк', run => run.calculation.rows.length], ['Причины', run => run.calculation.checks.join(', ')],
      ]);
      const lastGood = runs.find(run => run.mode === 'READY');
      if (lastGood) output.prepend(el('p', `Последний подтверждённый расчёт: ${lastGood.created_at}`));
      if (runs.length > 1) {
        const first = el('select');
        const second = el('select');
        for (const run of runs) {
          const caption = `${run.created_at} · ${run.mode} · ${run.id.slice(0, 8)}`;
          first.append(new Option(caption, run.id));
          second.append(new Option(caption, run.id));
        }
        first.selectedIndex = 1;
        const delta = el('div', null, 'web-data');
        output.append(labeled('Предыдущая ревизия', first), labeled('Сравнить с ревизией', second), action('Сравнить сохранённые расчёты', () => {
          try {
            const before = runs.find(run => run.id === first.value);
            const after = runs.find(run => run.id === second.value);
            searchTable(delta, compareRunRows(before, after), [
              ['Баркод', row => row.barcode], ['Исходная разность', row => row.earlier],
              ['Сравниваемая разность', row => row.later], ['Изменение', row => row.delta],
            ]);
            const files = run => Object.entries(run.sources).map(([key, source]) => `${key} ${source.sha256}`).join(', ');
            delta.prepend(el('p', `Контрольные суммы исходной ревизии: ${files(before)}. Сравниваемой ревизии: ${files(after)}. Разность отражает два расчёта.`));
          } catch (error) { delta.textContent = error.message; }
        }), delta);
      }
      if (runs.length) output.append(action('Скачать последний манифест', () => {
        download('local-run-manifest.json', stringify(runs[0]));
      }));
    } catch (error) { output.textContent = error.message; }
  };
}

export function mountOperations(root, control = false) {
  const panel = el('section', null, 'analytics-panel web-operation');
  root.append(panel);
  const settingsForRun = () => settings();
  panel.append(el('h2', control ? '1. Данные готовы?' : 'Выбор набора источников'),
    el('p', control ? 'Нужны рабочие остатки офиса и склада №2, WB New, каталог и контрольный отчёт WB.' : 'Дата импорта помогает найти файл. Дату наблюдения и охват подтверждает оператор.'));
  const readiness = el('div', null, 'source-readiness');
  const selection = el('details');
  const optionalSources = el('details');
  optionalSources.append(el('summary', 'Дополнительные отчёты для сверки'));
  if (control) {
    const library = el('a', 'Загрузить недостающие файлы', 'analytics-link');
    library.href = '#library';
    selection.append(el('summary', 'Уточнить источники и отсечки'));
    panel.append(readiness, library, selection);
  }
  const selectors = el('div', null, 'web-grid');
  const form = el('form');
  const ops = el('div', null, 'web-grid');
  form.append(ops);
  const sourceControls = new Map();
  for (const [key, label] of SOURCES) {
    const select = el('select');
    select.append(new Option('Выберите отчёт', ''));
    const container = el('div', null, 'web-source');
    const status = el('small', 'Источник не выбран.');
    container.append(labeled(label, select), status);
    if (control && (key === 'scanner' || key === 'fbo')) optionalSources.append(container);
    else selectors.append(container);
    let account = null;
    let observed = null;
    if (MUST_CONFIRM.has(key)) {
      account = el('input');
      account.placeholder = 'Внутренняя отметка кабинета';
      observed = el('input');
      observed.type = 'datetime-local';
      if (control) {
        container.append(labeled('Подтверждённый кабинет источника', account));
        if (key !== 'catalog') container.append(labeled('Фактическая дата источника (МСК)', observed));
      }
      if (!control && (key === 'office' || key === 'warehouse2')) container.append(labeled('Фактическая дата источника (МСК)', observed));
    }
    sourceControls.set(key, { select, account, observed, status });
  }
  if (control) selection.append(selectors, optionalSources);
  else panel.append(selectors);

  function input(label, type = 'text') {
    const entry = el('input');
    entry.type = type;
    ops.append(labeled(label, entry));
    return entry;
  }
  const scope = input('Кабинет выбранного набора');
  const sellerWarehouse = input('Склад продавца в заданиях');
  const maxSkew = input('Допустимый разрыв, мин', 'number');
  const maxAge = input('Допустимый возраст, мин', 'number');
  const actor = input('Отметка оператора');
  const reason = input('Основание подтверждений');
  const template = input('Актуальный XLSX-шаблон WB', 'file');
  template.accept = '.xlsx';
  const replacement = input('Целевые баркоды для replace (TXT, один на строку)', 'file');
  replacement.accept = '.txt';
  const mode = el('select');
  mode.append(new Option('Выберите режим WB', ''), new Option('Частичное обновление', 'patch'), new Option('Замена полного охвата', 'replace'));
  ops.append(labeled('Режим WB', mode));
  const checkboxes = [];
  for (const [key, label] of CONFIRMATIONS) {
    const field = el('input');
    field.type = 'checkbox';
    ops.append(labeled(label, field));
    checkboxes.push([key, field]);
  }
  const poolFields = new Map(checkboxes.filter(([key]) => ['coverage', 'missingMeansZero', 'disjoint', 'sameAccount', 'cutoffStable'].includes(key)));
  if (control) {
    const saved = readLocal('operator-profile');
    scope.value = saved?.scope ?? '';
    sellerWarehouse.value = saved?.warehouse ?? '';
    maxSkew.value = saved?.maxSkew ?? '';
    maxAge.value = saved?.maxAge ?? '';
    mode.value = saved?.mode ?? '';
    const apply = action('Сохранить профиль и применить кабинет к выбранным источникам', () => {
      if (!scope.value.trim() || !sellerWarehouse.value.trim()) {
        summary.textContent = 'Укажите кабинет и склад продавца.';
        return;
      }
      try {
        writeLocal('operator-profile', { scope: scope.value.trim(), warehouse: sellerWarehouse.value.trim(), maxSkew: maxSkew.value, maxAge: maxAge.value, mode: mode.value });
        for (const source of sourceControls.values()) if (source.account && source.select.value) source.account.value = scope.value.trim();
        invalidate();
        summary.textContent = 'Кабинет внесён в выбранные отчёты. Отсечки и условия подтверждаются отдельно.';
      } catch (error) { summary.textContent = error.message; }
    });
    ops.prepend(apply);
    const rules = el('details');
    rules.append(el('summary', 'Кабинет, шаблон и правила WB'), ops);
    const daily = el('div', null, 'web-pool');
    function move(input) { daily.append(input.parentElement); }
    move(actor);
    move(reason);
    for (const [key, input] of checkboxes) {
      if (!['zeros', 'approvedTemplate', 'replaceCoverage'].includes(key)) move(input);
    }
    form.append(daily, rules);
    panel.append(el('h2', '2. Склад закончил работу?'), form, el('h2', '3. Результат и проверка'));
  } else {
    panel.append(el('p', 'Рабочая сумма и нули появятся после подтверждения области двух выгрузок.'));
    const controls = el('fieldset', null, 'web-pool');
    controls.append(el('legend', 'Подтверждения рабочего пула'), labeled('Кабинет выбранного набора', scope), labeled('Допустимый разрыв, мин', maxSkew));
    for (const control of poolFields.values()) controls.append(control.parentElement);
    controls.addEventListener('input', () => invalidate());
    panel.append(controls);
  }
  const summary = el('p', null, 'web-status');
  summary.setAttribute('role', 'status');
  const command = el('div', null, 'web-actions');
  const tools = el('div', null, 'web-actions');
  const content = el('div', null, 'web-data');
  const historyArea = el('section', null, 'analytics-panel web-operation');
  const history = control ? mountHistory(historyArea) : null;
  panel.append(command, summary, content);
  if (control) panel.append(el('h2', '4. Скачать Excel'));
  panel.append(tools);
  if (control) root.append(historyArea);
  let entries = new Map();
  let revision = 0;
  let busy = false;

  function invalidate(clearConfirmations = false) {
    revision++;
    tools.replaceChildren();
    content.replaceChildren();
    summary.textContent = '';
    if (clearConfirmations) {
      for (const [, field] of checkboxes) field.checked = false;
      for (const control of sourceControls.values()) {
        if (control.account) control.account.value = '';
        if (control.observed) control.observed.value = '';
      }
    }
  }
  form.addEventListener('input', () => invalidate());
  const changeSource = event => {
    invalidate(event.target.tagName === 'SELECT');
    showReadiness();
    if (event.target.tagName === 'SELECT') {
      const report = entries.get(event.target.value);
      event.target.parentElement.nextElementSibling.textContent = report ? `Записанный статус ${report.validation_status}. Оригинал будет перепроверен.` : 'Источник не выбран.';
    }
  };
  selectors.addEventListener('input', changeSource);
  optionalSources.addEventListener('input', changeSource);

  function showReadiness() {
    if (!control) return;
    readiness.replaceChildren();
    for (const [key, label] of SOURCES.filter(([id]) => MUST_CONFIRM.has(id))) {
      const current = sourceControls.get(key);
      const entry = entries.get(current.select.value);
      const observation = entry?.as_of ? new Date(entry.as_of).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }) + ' МСК' : 'Дата факта требует проверки';
      const quality = !entry ? 'Нужен подтверждённый файл' : entry.validation_status === 'PARTIAL' ? 'Недостаточный охват'
        : entry.validation_status === 'QUARANTINE' ? 'Ошибка данных' : observation;
      readiness.append(el('p', `${label}: ${entry ? entry.file_name + ' · ' : ''}${quality}`));
    }
  }

  async function refresh() {
    try {
      const reports = await registry.list();
      entries = new Map(reports.map(entry => [entry.report_id, entry]));
      for (const [key, , type, zone] of SOURCES) {
        const { select, account, observed } = sourceControls.get(key);
        const previous = select.value;
        select.replaceChildren(new Option('Выберите отчёт', ''), ...reports
          .filter(entry => entry.source_type === type && (!zone || entry.zone === zone))
          .map(entry => new Option(`${entry.file_name} · импорт ${entry.imported_at.slice(0, 16)} · ${entry.validation_status}`, entry.report_id)));
        if ([...select.options].some(option => option.value === previous)) select.value = previous;
        else if (previous) select.dispatchEvent(new Event('input', { bubbles: true }));
        else if (control && MUST_CONFIRM.has(key) && scope.value.trim()) {
          const result = selectSourceRevision(reports, { type, zone, account: scope.value.trim() });
          if (result.entry) {
            select.value = result.entry.report_id;
            account.value = result.entry.account;
            if (observed && key !== 'catalog') observed.value = new Date(Date.parse(result.entry.as_of) + 10800000).toISOString().slice(0, 16);
          }
        }
      }
      showReadiness();
    } catch (error) { summary.textContent = error.message; }
  }

  async function load() {
    const selected = new Map([...sourceControls].map(([key, source]) => [key, entries.get(source.select.value)]).filter(([, entry]) => entry));
    const inputData = {};
    const manifest = {};
    for (const [key, entry] of selected) {
      manifest[key] = { report_id: entry.report_id, sha256: entry.sha256, type: entry.source_type, zone: entry.zone ?? null, as_of: entry.as_of ?? null, started_at: entry.started_at ?? null, finished_at: entry.finished_at ?? null, received_at: entry.imported_at };
      const source = sourceControls.get(key);
      try {
        const verified = await registry.inspect(entry);
        source.status.textContent = `Проверка оригинала ${verified.report.validation_status} · формат ${verified.report.format_version ?? '—'}.`;
        const model = verified.snapshot ?? verified.data ?? verified.catalog ?? null;
        if (model) inputData[key] = model;
        else manifest[key].blocked = verified.report.validation_status;
      } catch {
        manifest[key].blocked = 'ORIGINAL_UNAVAILABLE';
        source.status.textContent = 'Оригинал недоступен или хэш не совпал.';
      }
    }
    return { inputData, manifest };
  }

  function showAnalytics(model, diagnostic) {
    const main = [
      ['Баркод', row => row.barcode], ['Артикул', row => row.article], ['Размер', row => row.size],
      ['Офис', row => row.office], ['Склад №2', row => row.warehouse], ['Рабочий', row => row.work],
      ['WB FBS', row => row.wb], ['РФ FBO', row => row.fbo?.rf_qty], ['К получателям', row => row.fbo?.transit_customer],
      ['Возвраты', row => row.fbo?.transit_return], ['Условный итог FBO', row => row.fbo?.tracked_qty],
      ['New', row => row.order], ['Качество', row => [row.condition, row.workQuality, ...row.issues].join(', ')],
      ['Порог FBS / FBO', row => row.thresholds],
      ['Строки XLSX офис / склад №2 / WB', row => Object.values(row.evidence).map(n => n ?? '—').join(' / ')],
      ['QR Scanner / резерв', row => [...row.scanner, ...row.reserve].map(item => item.qr).join(', ')],
    ];
    const zoneEvidence = model.rows.flatMap(row => Object.entries(row.zoneComparison)
      .filter(([, value]) => value.difference !== 'BOTH_ABSENT').map(([zone, value]) => ({ barcode: row.barcode, zone, ...value })));
    const tabs = [
      ['Сверка FBS', model.rows, main],
      ['Остатки FBO', model.rows.filter(row => row.fbo), [
        ['Баркод', row => row.barcode], ['Артикул', row => row.article], ['РФ', row => row.fbo.rf_qty],
        ['К получателям', row => row.fbo.transit_customer], ['Возвраты', row => row.fbo.transit_return],
        ['Условный итог FBO', row => row.fbo.tracked_qty], ['Качество склада', row => row.fbo.stock_quality], ['Контроль J', row => row.fbo.control_quality],
        ['Качество транзита', row => row.fbo.transit_quality], ['Строка XLSX', row => row.fbo.row],
      ]],
      ['Scanner JSON / XLSX', zoneEvidence, [
        ['Баркод', row => row.barcode], ['Зона', row => row.zone], ['JSON', row => row.json],
        ['XLSX', row => row.excel], ['Конец JSON', row => row.jsonAt], ['Отсечка XLSX', row => row.excelAt],
        ['Наблюдение', row => row.difference],
      ]],
      ['Неизвестные коды Scanner', [...model.unknownCodes], [['Исходный код', row => row[0]], ['Единиц', row => row[1]]]],
      ['Задания', model.matches, [['Строка XLSX', row => row.row], ['Сопоставление', row => row.status], ['Баркод', row => row.barcode]]],
      ['Ячейки и пустоты', model.cells, [['QR', row => row.qr], ['Зона', row => row.zone], ['Состояние', row => row.state === 'EMPTY_NO_RECORDED_HISTORY' ? 'Без учтённых поступлений' : row.state], ['Остаток', row => row.remaining], ['Микс заявлен', row => row.mixDeclared ? 'Да' : '—'], ['Микс наблюдается', row => row.mixObserved ? 'Да' : '—'],
        ['Пересчёт', row => row.recount === null ? '—' : row.recount ? 'Да' : 'Нет'],
        ['Кандидат', row => row.candidate.barcode], ['Поступление', row => row.candidate.lastAddedAt], ['Основание', row => row.candidate.reason]]],
      ['Размерные сетки', model.grids, [['Артикул', row => row.article], ['Размер', row => row.size], ['Баркоды', row => row.barcodes.join(', ')], ['Рабочие XLSX', row => row.work], ['Резерв JSON', row => row.reserve],
        ['WB FBS', row => row.wb], ['РФ FBO', row => row.rf], ['К получателям', row => row.transitCustomer],
        ['Возвраты', row => row.transitReturn], ['Условный итог', row => row.tracked], ['New', row => row.order], ['Охват', row => row.quality]]],
      ['Кандидаты пополнения', model.candidates, [['Цель QR', row => row.target], ['Источник QR', row => row.source], ['Баркод', row => row.barcode], ['Резерв', row => row.actual], ['Подсказка', row => row.reported], ['Расхождение', row => row.discrepancy ? 'Есть' : '—'], ['Флаг вывода', row => row.withdrawal ?? 'UNKNOWN']]],
    ];
    if (diagnostic) tabs.push(['Вечерний расчёт', diagnostic.rows, [
      ['Баркод', row => row.barcode], ['Артикул', row => row.article], ['Рабочий остаток', row => row.work],
      ['New', row => row.demand], ['Разность', row => row.signed], ['Покрыто', row => row.covered],
      ['Непокрыто', row => row.uncovered], ['Остаток', row => row.remaining],
    ]]);
    const links = el('div', null, 'web-actions');
    const output = el('section');
    for (const [label, rows, fields] of tabs) {
      links.append(action(label, () => {
        searchTable(output, rows, fields);
        if (label === 'Остатки FBO' && model.fboSummary) {
          const s = model.fboSummary;
          output.prepend(el('p', `РФ по строкам с проверкой: ${s.rf_known}. J пуст: ${s.blank_control_rows}, неизвестный контроль: ${s.unknown_control_rows}. К получателям: ${s.transit_customer.observed}, пропусков: ${s.transit_customer.blanks}. Возвраты: ${s.transit_return.observed}, пропусков: ${s.transit_return.blanks}. Условный итог: ${s.conditional_tracked ?? 'неизвестен'}. SEMANTICS_PENDING.`));
        }
        if (label === 'Кандидаты пополнения' && rows.length) output.prepend(el('p',
          `Единицы уникального резерва в кандидатах: ${model.uniqueCandidateReserve}. Нужны подтверждения ассортимента, спроса и вместимости.`));
      }));
    }
    const cards = el('div', null, 'web-actions');
    for (const [state, label] of [['ZERO', 'Нули'], ['CRITICAL', 'Критические'], ['POSITIVE', 'Выше порога'], ['UNKNOWN', 'Неизвестно']]) {
      const filtered = model.rows.filter(row => row.condition === state);
      cards.append(action(`${label}: ${filtered.length}`, () => searchTable(output, filtered, main)));
    }
    content.replaceChildren(cards, links, output);
    searchTable(output, diagnostic ? diagnostic.rows : model.rows, diagnostic ? tabs.at(-1)[2] : main);
  }

  command.append(action('Обновить список файлов', refresh));
  const setKey = control ? 'evening-selection' : 'analytics-selection';
  command.append(action('Сохранить набор источников', () => {
    try {
      writeLocal(setKey, Object.fromEntries([...sourceControls].map(([key, source]) => [key, source.select.value])));
      summary.textContent = 'Выбор файлов сохранён. Подтверждения в набор не входят.';
    } catch (error) { summary.textContent = error.message; }
  }));
  command.append(action('Восстановить набор', () => {
    const saved = readLocal(setKey);
    if (!saved) { summary.textContent = 'Сохранённого набора пока нет.'; return; }
    for (const [key, source] of sourceControls) {
      source.select.value = [...source.select.options].some(option => option.value === saved[key]) ? saved[key] : '';
      source.select.dispatchEvent(new Event('input', { bubbles: true }));
    }
    summary.textContent = 'Выбор восстановлен. Проверьте доступность файлов и подтвердите условия заново.';
  }));
  const calculate = action(control ? 'Проверить вечерний расчёт' : 'Построить диагностический обзор', async () => {
    if (busy) return;
    busy = true;
    calculate.disabled = true;
    const runRevision = ++revision;
    tools.replaceChildren();
    content.replaceChildren();
    summary.textContent = 'Перепроверяем оригиналы…';
    try {
      const { inputData, manifest } = await load();
      const confirmation = {
        ...Object.fromEntries(checkboxes.map(([key, field]) => [key, field.checked])),
        observed: Object.fromEntries([...sourceControls].map(([key, value]) => [key, moscowIso(value.observed?.value)])),
        sourceScopes: Object.fromEntries([...sourceControls].map(([key, value]) => [key, value.account?.value.trim()])),
        scope: scope.value, sellerWarehouse: sellerWarehouse.value.trim(), actor: actor.value.trim(),
        reason: reason.value.trim(), maxSkewMinutes: Number(maxSkew.value), maxAgeMinutes: Number(maxAge.value), mode: mode.value,
      };
      if (control && template.files[0]) {
        if (template.files[0].size > 16 * 1024 * 1024) throw new Error('Шаблон превышает 16 МиБ.');
        confirmation.templateHash = await inspectOutputTemplate(await template.files[0].arrayBuffer());
      }
      if (control && confirmation.mode === 'replace' && replacement.files[0]) {
        const file = replacement.files[0];
        if (file.size > 2 * 1024 * 1024) throw new Error('Список replace превышает 2 МиБ.');
        const bytes = await file.arrayBuffer();
        const values = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim().split(/\r?\n/);
        if (!values.every(value => /^\d{13}$/.test(value))) throw new Error('Ожидаются 13 цифр на каждой строке списка replace.');
        confirmation.replaceBarcodes = values;
        confirmation.replaceHash = await sha256(bytes);
      }
      if (runRevision !== revision) return;
      const preferences = settingsForRun();
      const savedWithdrawal = readLocal('withdrawal') ?? {};
      const currentScope = scope.value.trim();
      if (!currentScope) confirmation.sameAccount = false;
      const model = makeReconciliation(inputData, { ...preferences, pool: confirmation,
        withdrawal: savedWithdrawal.byScope?.[currentScope] ?? {} });
      if (!control) {
        summary.textContent = Object.keys(manifest).length
          ? 'Диагностика по выбранным наблюдениям. При неизвестном охвате рабочая сумма не выводится.'
          : 'Выберите хотя бы один источник.';
        showAnalytics(model);
        return;
      }
      const result = evening(inputData, confirmation);
      summary.textContent = result.ready ? 'Готовность подтверждена оператором. Загрузка на WB выполняется вручную.'
        : 'НЕ ДЛЯ WB · ' + result.checks.join(', ');
      const manifestRecord = {
        id: crypto.randomUUID(), created_at: new Date().toISOString(), sources: manifest,
        rules_version: rulesVersion, mode: result.ready ? 'READY' : 'DIAGNOSTIC', confirmation, calculation: result,
      };
      showAnalytics(model, result);
      tools.append(action('Скачать диагностику — НЕ ДЛЯ WB', () => download('diagnostic-not-for-wb.json', stringify(manifestRecord))));
      tools.append(action('Сохранить запуск', async event => {
        const button = event.currentTarget;
        button.disabled = true;
        try { await lifecycle.add(manifestRecord); await history(); }
        catch (error) { summary.textContent = error.message; button.disabled = false; }
      }));
      tools.append(action('Скачать обезличенную сводку', async () => {
        const bundle = await exportSummary({
          sources: Object.keys(manifest).length, matched: model.matches.filter(row => row.status === 'UNIQUE').length,
          diagnosticRows: result.rows.length, underflowRows: result.rows.filter(row => row.signed < 0n).length,
        });
        download('anonymous-summary.json', stringify(bundle));
      }));
      if (result.ready) tools.append(action('Подтвердить скачивание XLSX WB', async () => {
        if (runRevision !== revision || !window.confirm('Скачать файл для ручной загрузки в подтверждённый кабинет?')) return;
        try {
          const hashes = new Map((await registry.list()).map(report => [report.report_id, report.sha256]));
          if (runRevision !== revision || Object.values(manifest).some(source => hashes.get(source.report_id) !== source.sha256)) {
            throw new Error('Состав исходников изменился. Повторите проверку.');
          }
          download('wb-fbs-stock.xlsx', buildApprovedOutput(evening(inputData, confirmation)), XLSX);
        } catch (error) { summary.textContent = error.message; }
      }));
    } catch (error) { if (runRevision === revision) summary.textContent = error.message; }
    finally { busy = false; calculate.disabled = false; }
  });
  command.append(calculate);
  refresh();
  if (control) document.addEventListener('mw:source-change', refresh);
  history?.();
  return refresh;
}

export function mountControl(root) {
  root.append(el('h1', 'Центр управления'), el('p', 'Утренний цикл 10:30 МСК · Вечерний цикл 18:30 МСК. Циклы запускаются оператором.'));
  return mountOperations(root, true);
}

export function mountWebSettings(root, screen) {
  root.append(el('h1', screen === 'connections' ? 'Подключения' : 'Рабочие правила'));
  if (screen !== 'connections') {
    const storage = el('section', null, 'analytics-panel web-operation');
    root.append(storage);
    storage.append(el('h2', 'Локальные параметры'));
    for (const [key, label] of [['critical', 'Критический остаток FBS'], ['legacyFbs', 'Порог представления FBS >'], ['legacyFbo', 'Порог представления FBO ≥']]) {
      const input = el('input');
      input.type = 'number';
      input.min = '0';
      input.value = settings()[key];
      input.addEventListener('change', () => {
        if (!Number.isSafeInteger(input.valueAsNumber) || input.valueAsNumber < 0) return;
        try { localStorage.setItem('mw.web.settings', JSON.stringify({ ...settings(), [key]: input.valueAsNumber })); }
        catch { input.setCustomValidity('Не удалось сохранить настройку.'); }
      });
      storage.append(labeled(label, input));
    }
    const flags = el('section', null, 'analytics-panel web-operation');
    const flagScope = el('input');
    flagScope.value = readLocal('withdrawal')?.selectedScope ?? '';
    const flagBarcode = el('input');
    flagBarcode.inputMode = 'numeric';
    const flagState = el('select');
    flagState.append(new Option('UNKNOWN', 'UNKNOWN'), new Option('Выводится', 'WITHDRAWAL'));
    const flagReason = el('input');
    const flagStatus = el('p');
    flags.append(el('h2', 'Локальные флаги ассортимента'), labeled('Кабинет флагов', flagScope),
      labeled('Баркод флага', flagBarcode), labeled('Статус вывода', flagState), labeled('Основание флага', flagReason),
      action('Сохранить локальную отметку', () => {
        const key = flagScope.value.trim();
        const barcode = flagBarcode.value.trim();
        const reason = flagReason.value.trim();
        if (!key || !/^\d{13}$/.test(barcode) || !reason) {
          flagStatus.textContent = 'Укажите кабинет, 13-значный баркод и основание.';
          return;
        }
        try {
          const previous = readLocal('withdrawal') ?? {};
          const scoped = previous.byScope?.[key] ?? {};
          writeLocal('withdrawal', {
            selectedScope: key, byScope: { ...previous.byScope, [key]: {
              ...scoped, [barcode]: { state: flagState.value, reason, at: new Date().toISOString(), version: (scoped[barcode]?.version ?? 0) + 1 },
            } },
          });
          flagStatus.textContent = 'Ручная отметка сохранена для выбранного кабинета.';
        } catch (error) { flagStatus.textContent = error.message; }
      }), flagStatus);
    root.append(flags);
    return;
  }
  const scanner = el('section', null, 'analytics-panel web-operation');
  const scannerLink = el('a', 'Открыть FBS Scanner', 'analytics-link');
  scannerLink.href = 'https://fbswb.tiovskiy.ru/';
  scannerLink.target = '_blank';
  scannerLink.rel = 'noopener noreferrer';
  const libraryLink = el('a', 'Импортировать выгрузку', 'analytics-link');
  libraryLink.href = '#library';
  scanner.append(el('h2', 'Scanner Bridge'), el('p', 'Рабочий режим: сохраните JSON в расширении, затем импортируйте его локально.'), scannerLink, libraryLink);
  root.append(scanner);
  const google = el('section', null, 'analytics-panel web-operation');
  const reader = createGoogleReader();
  const client = el('input');
  const resource = el('select');
  resource.append(new Option('Диапазон Sheets', 'sheets'), new Option('Закрытый пакет Drive', 'drive'));
  const file = el('input');
  const pickerKey = el('input');
  const pickerProject = el('input');
  const range = el('input');
  const output = el('div', null, 'web-data');
  const states = el('p', 'NOT_CONFIGURED · Локальный режим.');
  google.append(el('h2', 'Google · только чтение'), labeled('OAuth Client ID', client), labeled('Ресурс', resource), labeled('ID выбранного файла', file), labeled('Диапазон Sheets', range), states);
  let oauth;
  let connectedScope;
  async function perform(task) {
    try { await task(); } catch (error) { states.textContent = error.message; }
  }
  google.append(action('Подготовить Google OAuth', () => perform(async () => {
    if (!client.value.trim()) throw new Error('GOOGLE_NOT_CONFIGURED');
    oauth = await loadGoogleIdentity();
    states.textContent = 'Клиент загружен. Нажмите «Войти в Google».';
  })));
  google.append(action('Войти в Google', () => perform(async () => {
    const type = resource.value;
    await reader.connect(oauth, client.value.trim(), type);
    connectedScope = type;
    states.textContent = 'Google подтвердил доступ OAuth. Проверьте права на выбранный ресурс.';
  })));
  const pickerOptions = el('details');
  pickerOptions.append(el('summary', 'Предоставить файл Drive приложению'),
    el('p', 'Для Picker нужны номер проекта и API key с ограничением по origin. Введите их только в этой вкладке.'),
    labeled('Номер проекта Google', pickerProject), labeled('Ограниченный API key Picker', pickerKey),
    action('Выбрать закрытый JSON в Google Picker', () => perform(async () => {
      if (connectedScope !== 'drive') throw new Error('Войдите в Google с ресурсом «Закрытый пакет Drive».');
      const picker = await loadGooglePicker();
      const selected = await reader.pickPrivateFile(picker, pickerKey.value.trim(), pickerProject.value.trim(), location.origin);
      if (selected) {
        file.value = selected;
        states.textContent = 'Файл выбран. Нажмите «Прочитать», чтобы проверить ACL и пакет.';
      }
    })));
  google.append(pickerOptions);
  google.append(action('Прочитать', () => perform(async () => {
    if (connectedScope !== resource.value) throw new Error('Выберите права для этого ресурса.');
    if (connectedScope === 'sheets') {
      const payload = await reader.readSheet(file.value.trim(), range.value.trim());
      const rows = payload.values ?? [];
      states.textContent = `Прочитано строк: ${rows.length}. Данные не добавлены к складскому пулу.`;
      searchTable(output, rows.slice(0, 200), [['Предпросмотр диапазона', row => row.join(' · ')]]);
    } else {
      const payload = await reader.readPrivateBundle(file.value.trim());
      const summary = await verifySummary(payload);
      output.textContent = stringify(summary);
      states.textContent = 'Контрольная сумма пакета подтверждена.';
    }
  })));
  google.append(action('Выйти', () => {
    reader.disconnect(oauth);
    connectedScope = undefined;
    pickerKey.value = '';
    file.value = '';
    states.textContent = 'Локальный режим.';
    output.replaceChildren();
  }), output);
  const bundle = el('input');
  bundle.type = 'file';
  bundle.accept = '.json';
  bundle.onchange = () => perform(async () => {
    const selected = bundle.files[0];
    if (!selected || selected.size > 65536) throw new Error('Выберите обезличенный JSON-пакет до 64 КиБ.');
    output.textContent = stringify(await verifySummary(JSON.parse(await selected.text())));
    states.textContent = 'Локальный пакет проверен. Складские данные не изменены.';
  });
  google.append(labeled('Проверить локальный пакет', bundle));
  const advanced = el('details', null, 'analytics-panel web-operation');
  advanced.append(el('summary', 'Дополнительная диагностика Google и Drive'), google);
  root.append(advanced);
}
