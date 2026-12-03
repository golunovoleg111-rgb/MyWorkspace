import './analytics.css';
import { createIndexedDbStorage } from '../data-library/indexeddb-storage.js';
import { createReportRegistry } from '../data-library/report-registry.js';
import { orderFbsReports, selectFbsReport } from './report-selection.js';
import { ZONES } from './snapshot.js';

const number = new Intl.NumberFormat('ru-RU');
const percent = new Intl.NumberFormat('ru-RU', { style: 'percent', maximumFractionDigits: 1 });
const date = new Intl.DateTimeFormat('ru-RU', {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC',
});

function element(tag, value, className) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  if (className) node.className = className;
  return node;
}

function quantity(value) {
  return value == null ? '—' : number.format(value);
}

function timestamp(value) {
  return Number.isFinite(Date.parse(value)) ? date.format(new Date(value)) + ' UTC' : '—';
}

function libraryLink() {
  const link = element('a', 'Перейти в библиотеку', 'analytics-link');
  link.href = '#library';
  return link;
}

function metric(label, value) {
  const group = element('div', null, 'analytics-metric');
  group.append(element('dt', label), element('dd', quantity(value)));
  return group;
}

function zoneTable(snapshot) {
  const wrap = element('div', null, 'analytics-table-wrap');
  const table = element('table', null, 'analytics-table');
  table.createCaption().textContent = 'Состояние складских зон';
  const header = table.createTHead().insertRow();
  for (const label of ['Зона', 'Ячейки', 'Заполненные', 'Пустые с историей', 'Без учтённых поступлений', 'Учётный остаток']) {
    const cell = element('th', label);
    cell.scope = 'col';
    header.append(cell);
  }
  const body = table.createTBody();
  for (const [index, zone] of snapshot.zones.entries()) {
    const row = body.insertRow();
    const name = element('th', ZONES[index].label);
    name.scope = 'row';
    row.append(name);
    for (const field of ['cell_count', 'filled', 'empty_with_history', 'no_recorded_history', 'remaining']) {
      row.insertCell().textContent = quantity(zone.remaining === null ? null : zone[field]);
    }
  }
  wrap.append(table);
  return wrap;
}

function overview(snapshot, metrics) {
  const dashboard = element('div', null, 'analytics-dashboard');
  const highlights = element('dl', null, 'analytics-highlights');
  highlights.append(
    metric('Рабочий остаток FBS', metrics.working_remaining),
    metric('Остаток резерва', metrics.reserve_remaining),
    metric('Общий учётный остаток FBS', metrics.total_remaining),
  );

  const zones = element('section', null, 'analytics-panel');
  zones.append(zoneTable(snapshot));
  zones.append(element('p', 'Без учтённых поступлений — по ячейке нет записей о поступлении. Физическая доступность ячейки требует проверки.', 'analytics-note'));

  const bottom = element('div', null, 'analytics-bottom');
  const fill = element('section', null, 'analytics-panel');
  fill.append(element('h2', 'Заполненность рабочих ячеек'));
  const ratio = metrics.working_fill_percent;
  if (ratio === null) {
    fill.append(element('p', 'Нет рабочих ячеек в снимке. Заполненность неизвестна.', 'analytics-note'));
  } else {
    const percentage = percent.format(ratio / 100);
    const progress = element('progress', percentage, 'analytics-progress');
    progress.max = 100;
    progress.value = ratio;
    progress.setAttribute('aria-label', 'Заполненность рабочих ячеек');
    fill.append(element('strong', percentage, 'analytics-percentage'), progress);
    if (snapshot.zones.some(zone => zone.id !== 'reserve' && zone.remaining === null)) fill.append(element('p', 'Рабочая зона отсутствует. Заполненность показана по части охвата.', 'analytics-note'));
    fill.append(element('p', `${quantity(metrics.filled_working_cells)} из ${quantity(metrics.working_cells)} рабочих ячеек в снимке. Резерв исключён.`, 'analytics-note'));
  }

  const records = element('section', null, 'analytics-panel');
  const recordMetrics = element('dl', null, 'analytics-records');
  recordMetrics.append(
    metric('Записи изделий', metrics.item_records),
    metric('Записи stored', metrics.stored),
    metric('Записи picked', metrics.picked),
  );
  records.append(element('h2', 'Учёт изделий'), recordMetrics);
  records.append(element('p', 'Picked — статус изъятия изделия из ячейки. Продажи подтверждаются отдельно.', 'analytics-note'));
  bottom.append(fill, records);

  const cells = element('dl', null, 'analytics-cell-totals');
  cells.append(
    metric('Всего ячеек', metrics.cells),
    metric('Рабочие', metrics.working_cells),
    metric('Резервные', metrics.reserve_cells),
    metric('Заполненные', metrics.filled_cells),
    metric('Пустые с историей', metrics.empty_with_history),
    metric('Без учтённых поступлений', metrics.no_recorded_history),
  );
  dashboard.append(highlights, cells, zones, bottom);

  if (snapshot.warnings.length) {
    const warnings = element('details', null, 'analytics-panel analytics-warnings');
    warnings.append(element('summary', 'Технические предупреждения'));
    const list = element('ul');
    for (const issue of snapshot.warnings) {
      list.append(element('li', issue.count ? `${issue.message} (${quantity(issue.count)})` : issue.message));
    }
    warnings.append(list);
    dashboard.append(warnings);
  }

  return dashboard;
}

export function mountFbsAnalytics(root, registry = createReportRegistry(createIndexedDbStorage())) {
  root.insertAdjacentHTML('beforeend', `
    <div class="analytics-workspace">
      <header class="page-heading analytics-heading">
        <h1>Beltanee Analytics</h1>
        <p>Складской обзор FBS по сохранённой выгрузке.</p>
      </header>
      <section class="analytics-panel analytics-source" data-analytics-source aria-label="Исходный отчёт" hidden>
        <label for="analytics-report-picker">Отчёт FBS Scanner</label>
        <select id="analytics-report-picker" data-analytics-picker></select>
        <div data-analytics-metadata></div>
      </section>
      <div data-analytics-message role="status" aria-live="polite"></div>
      <div data-analytics-dashboard></div>
    </div>
  `);

  const find = name => root.querySelector(`[data-analytics-${name}]`);
  const source = find('source');
  const picker = find('picker');
  const metadata = find('metadata');
  const message = find('message');
  const dashboard = find('dashboard');
  const getOriginal = entry => registry.getOriginal(entry);
  let reports = [];
  let latestId = null;
  let preferredId = null;
  let revision = 0;

  function showMessage(title, text, diagnostics = [], link = true) {
    const panel = element('section', null, 'analytics-panel analytics-message');
    panel.append(element('h2', title), element('p', text));
    if (diagnostics.length) {
      const reasons = element('ul');
      for (const issue of diagnostics) reasons.append(element('li', issue.message));
      panel.append(reasons);
    }
    if (link) panel.append(libraryLink());
    message.replaceChildren(panel);
  }

  function showSelection(result) {
    metadata.replaceChildren();
    dashboard.replaceChildren();
    if (!result) {
      showMessage('Отчётов пока нет', 'Импортируйте JSON FBS Scanner в библиотеку, чтобы открыть складской обзор.');
      return;
    }
    picker.value = result.entry.report_id;
    const { entry, report, snapshot, metrics, error } = result;
    const title = element('strong', entry.file_name, 'analytics-filename');
    metadata.append(title);
    if (error) {
      showMessage('Оригинал недоступен', error.message || 'Не удалось прочитать файл из библиотеки.');
      return;
    }

    const status = element('span', report.validation_status, 'analytics-badge');
    status.dataset.status = report.validation_status;
    const interval = element('span', `Интервал выгрузки · ${timestamp(report.started_at)} — ${timestamp(report.finished_at)}`);
    const statusLine = element('div', null, 'analytics-status');
    statusLine.append(status, interval);
    metadata.append(statusLine);
    if (!snapshot) {
      const diagnostics = report.validation.diagnostics.filter(issue => issue.severity !== 'warning');
      const reason = report.validation_status === 'PARTIAL'
        ? 'Выгрузка неполная. Итоговые показатели недоступны.'
        : 'В выгрузке обнаружены критические ошибки. Итоговые показатели недоступны.';
      showMessage('Снимок недоступен для расчёта', reason, diagnostics);
      return;
    }

    const description = entry.report_id === latestId
      ? 'Последняя валидная выгрузка в библиотеке'
      : 'Исторический снимок';
    metadata.append(element('p', description + '. Показатели относятся к интервалу выгрузки.', 'analytics-note'));
    message.replaceChildren();
    if (result.skippedNewer) metadata.append(element('p', 'Более поздняя выгрузка не прошла проверку и пропущена.', 'analytics-note'));
    dashboard.append(overview(snapshot, metrics));
  }

  picker.addEventListener('change', async () => {
    preferredId = picker.value;
    const currentRevision = ++revision;
    metadata.replaceChildren();
    dashboard.replaceChildren();
    showMessage('Проверяем отчёт', 'Читаем оригинал из локальной библиотеки.', [], false);
    const result = await selectFbsReport(reports, getOriginal, preferredId);
    if (currentRevision === revision) showSelection(result);
  });

  return async function refresh() {
    const currentRevision = ++revision;
    dashboard.replaceChildren();
    source.hidden = true;
    showMessage('Загружаем отчёты', 'Проверяем локальную библиотеку.', [], false);
    try {
      const available = orderFbsReports(await registry.list());
      const latest = await selectFbsReport(available, getOriginal);
      let selected = latest;
      if (preferredId && preferredId !== latest?.entry.report_id) {
        selected = await selectFbsReport(available, getOriginal, preferredId) ?? latest;
      }
      if (currentRevision !== revision) return;
      reports = available;
      latestId = latest?.snapshot ? latest.entry.report_id : null;
      picker.replaceChildren(...reports.map(report => {
        const option = element('option', `${timestamp(report.finished_at)} · ${report.file_name}`);
        option.value = report.report_id;
        return option;
      }));
      source.hidden = reports.length === 0;
      showSelection(selected);
    } catch (error) {
      if (currentRevision !== revision) return;
      showMessage('Библиотека недоступна', error.message || 'Не удалось получить список файлов.');
    }
  };
}
