import { cellOpportunities } from './cell-opportunities.js';
import { beltaneeSession } from './beltanee-sheet.js';
import { inspect, scannerSnapshot } from './local-sources.js';
import { pickWholeBoxes, previewDemand, replenishmentDecisions } from './warehouse-planning.js';
import { openPlanLedger } from './reservations.js';

const ledger = openPlanLedger();
const MAX_AGE = 24 * 60 * 60_000;
const MAX_SKEW = 60 * 60_000;
const format = new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 });
const blocked = {
  SOURCES_NOT_COMPARABLE: 'Кабинет, даты или сопоставимость источников не подтверждены.',
  COVERAGE_UNVERIFIED: 'Охват исходных таблиц не подтверждён.',
  TARGET_NOT_VERIFIED: 'Товар или вместимость целевой ячейки не подтверждены.',
  MIX_OR_RECOUNT: 'Требуется проверка микса или пересчёта.',
  ASSORTMENT_UNKNOWN_OR_WITHDRAWAL: 'Статус вывода товара требует проверки.',
  WB_CONNECTION_NOT_VERIFIED: 'Подключение товара к WB требует подтверждения.',
  TARGET_LOCATION_UNKNOWN: 'Не подтверждён физический адрес целевой ячейки.',
  EXACT_SOURCE_NOT_FOUND: 'Точный источник пополнения не найден.',
};

function node(tag, value) {
  const element = document.createElement(tag);
  if (value != null) element.textContent = value;
  return element;
}

function section(title, text) {
  const element = node('section');
  element.className = 'analytics-panel unified-panel';
  element.append(node('h2', title));
  if (text) element.append(node('p', text));
  return element;
}

function link(title, route) {
  const element = node('a', title);
  element.className = 'analytics-link';
  element.href = '#' + route;
  return element;
}

function field(parent, title, element) {
  const label = node('label', title);
  label.append(element);
  parent.append(label);
  return element;
}

function button(label, work, status) {
  const action = node('button', label);
  action.type = 'button';
  action.className = 'primary-action';
  action.onclick = async () => {
    action.disabled = true;
    try { await work(); }
    catch (error) { status.textContent = error.message; }
    finally { action.disabled = false; }
  };
  return action;
}

function currentGoogle() {
  const state = beltaneeSession.current;
  if (!state.snapshot?.model || !['READ', 'PARTIAL'].includes(state.status)) return null;
  return state.snapshot;
}

function fresh(dates) {
  const values = dates.map(Date.parse);
  const now = Date.now();
  return values.every(value => Number.isFinite(value) && value <= now && now - value <= MAX_AGE)
    && Math.max(...values) - Math.min(...values) <= MAX_SKEW;
}

async function currentFbs() {
  const google = currentGoogle();
  const result = await scannerSnapshot();
  if (!google || !result) return null;
  const { model } = google;
  const { data } = await inspect(result.entry);
  if (!data || !/^[\w-]+$/.test(model.account)) return null;
  const scope = 'STORAGE:' + model.account + ':';
  const comparable = data.boxes.every(box => box.qr_code.startsWith(scope)) &&
    model.assignments.rows.every(row => row.qr.startsWith(scope))
    && !result.skippedNewer && fresh([data.finished_at, model.assortment.asOf, model.boxes.asOf, model.assignments.asOf]);
  const source = `${google.fingerprint}:${result.entry.sha256}`;
  return { source, comparable, model, data, decisions: replenishmentDecisions(model, data, { comparable, source, scannerDate: data.finished_at, layoutDate: model.boxes.asOf }) };
}

function currentFbo() {
  const google = currentGoogle();
  if (!google?.model.boxes.complete || !fresh([google.model.boxes.asOf])) return null;
  return google;
}

function createDraft(ledger, source, lines) {
  return ledger.write({ event: 'DRAFT', id: crypto.randomUUID(), actor: 'local-browser', at: new Date().toISOString(), source, lines });
}

export async function replenishmentPanel(root) {
  const card = section('Проверка ячеек A/B/C', 'Для черновика нужны точная привязка товара, адрес, подтверждённая вместимость и исходный запас.');
  root.append(card);
  const status = node('p', 'Проверяем источники…');
  status.setAttribute('role', 'status');
  const body = node('div');
  card.append(status, body);
  let revision = 0;
  async function render() {
    const current = ++revision;
    const source = await currentFbs();
    if (current !== revision) return;
    body.replaceChildren();
    if (!source) {
      status.textContent = 'Нужны принятый Scanner JSON и закрытая схема Data Center.';
      body.append(link('Подключения', 'connections'), link('Библиотека', 'library'));
      return;
    }
    const cells = source.decisions;
    status.textContent = `Проверено пустых рабочих ячеек: ${cells.length}. Кандидаты используют общий резерв.`;
    const select = node('select');
    select.append(...cells.map((row, index) => new Option(`${row.scenario} · ${row.qr} · ${row.article ?? 'Товар неизвестен'}`, String(index))));
    const selection = node('div');
    field(body, 'Целевая ячейка', select);
    body.append(selection, link('Открыть локальные планы', 'work-plan'));
    const draw = () => {
      selection.replaceChildren();
      const cell = cells[select.selectedIndex];
      if (!cell) return;
      selection.append(node('p', `Товар: ${cell.article ?? '—'} / ${cell.size ?? '—'}. Адрес: ${cell.targetAddress ?? '—'}.`));
      selection.append(node('p', cell.action));
      for (const reason of cell.blockers) selection.append(node('p', blocked[reason]));
      for (const line of cell.candidates) {
        selection.append(node('p', `${line.source} · ${line.address} · наблюдалось ${line.available} · для цели до ${line.limit}`));
        if (cell.blockers.length || !line.limit) continue;
        const count = field(selection, 'Количество из ' + line.source, node('input'));
        count.type = 'number';
        count.min = '1';
        count.max = String(line.limit);
        count.value = String(line.limit);
        selection.append(button('Сохранить черновик', async () => {
          const latest = await currentFbs();
          if (!latest || latest.source !== source.source || !latest.decisions.some(item => !item.blockers.length &&
            item.candidates.some(candidate => candidate.reference === line.reference))) throw new Error('Источники изменились. Обновите список.');
          await createDraft(ledger, source.source, [{ ...line, quantity: count.valueAsNumber }]);
          status.textContent = 'Локальный черновик сохранён. Зарезервируйте его из плана работ.';
        }, status));
      }
    };
    select.onchange = draw;
    draw();
  }
  const refresh = () => render().catch(error => { status.textContent = error.message; });
  document.addEventListener('mw:beltanee-snapshot', refresh);
  await refresh();
  return refresh;
}

export function mountCellOpportunities(root) {
  const panel = section('Размеры без товара в ячейках', 'Подбор по точному артикулу и соседним размерам. Перед назначением подтвердите свободу и вместимость ячейки.');
  const status = node('p');
  status.setAttribute('role', 'status');
  const search = field(panel, 'Поиск по баркоду, артикулу или адресу', node('input'));
  search.type = 'search';
  const list = node('div', null, 'unified-scroll');
  const table = node('table');
  const header = node('tr');
  for (const label of ['Артикул / размер', 'Баркод', 'Место для проверки', 'Основание', 'Резерв по источникам']) {
    const th = node('th', label);
    th.scope = 'col';
    header.append(th);
  }
  const head = node('thead');
  const body = node('tbody');
  head.append(header);
  table.append(head, body);
  list.append(table);
  panel.append(status, list, link('Перейти к планированию пополнения', 'decisions'));
  root.append(panel);
  let rows = [];
  let revision = 0;
  let ready = false;

  function draw() {
    const query = search.value.toLocaleLowerCase('ru').trim();
    const filtered = rows.filter(row => [row.article, row.barcode, row.address, row.neighbor]
      .some(value => value?.toLocaleLowerCase('ru').includes(query)));
    body.replaceChildren();
    list.hidden = !filtered.length;
    if (ready) status.textContent = filtered.length ? `Найдено: ${filtered.length}. Показано до 100 строк.` : 'Подходящих позиций нет.';
    for (const entry of filtered.slice(0, 100)) {
      const row = node('tr');
      const reason = entry.reason === 'ASSIGNMENT' ? 'Подтверждённая привязка. Вместимость: ' + entry.capacity
        : entry.reason === 'NEIGHBOR' ? `Соседний размер ${entry.neighborSize} · ${entry.neighbor}. Вместимость неизвестна.`
          : 'Проверьте адрес и привязку вручную.';
      const sources = entry.sources.map(item => `${item.boxId} · ${item.address} · ${item.available} шт.`).join('; ');
      for (const value of [`${entry.article} / ${entry.size}`, entry.barcode, entry.address ?? '—', reason, sources]) {
        row.append(node('td', value));
      }
      body.append(row);
    }
  }

  search.oninput = draw;
  async function refresh() {
    const current = ++revision;
    ready = false;
    rows = [];
    draw();
    status.textContent = 'Проверяем источники…';
    try {
      const incoming = await currentFbs();
      if (revision !== current) return;
      if (!incoming?.comparable || ![incoming.model.assortment, incoming.model.boxes, incoming.model.assignments].every(dataset => dataset.complete)) {
        status.textContent = 'Нужны свежие согласованные снимки Scanner и Data Center с подтверждённым охватом.';
        return;
      }
      const { records } = await ledger.read();
      if (revision !== current) return;
      const held = records.filter(record => ['FROZEN', 'VERIFIED', 'DRAFT'].includes(record.status))
        .flatMap(record => record.status === 'DRAFT'
          ? record.lines.filter(line => line.kind === 'FBS').map(line => ({ ...line, quantity: 0 }))
          : record.lines);
      rows = cellOpportunities(incoming.model, incoming.data, held);
      ready = true;
      draw();
    } catch (error) {
      if (revision === current) status.textContent = error.message;
    }
  }

  for (const event of ['mw:beltanee-snapshot', 'mw:scanner-import']) {
    document.addEventListener(event, () => { if (!root.hidden) refresh(); });
  }
  return refresh;
}

function supplyForm(root) {
  const card = section('Предварительная потребность FBO', 'Введите два завершённых периода по семь дней и подтверждённое доступное количество FBO. Итог требует согласования.');
  root.append(card);
  const controls = {};
  for (const [key, title, initial] of [
    ['currentOrders', 'Заказы за последнюю неделю'], ['previousOrders', 'Заказы за предыдущую неделю'],
    ['currentBuyouts', 'Выкупы за последнюю неделю'], ['previousBuyouts', 'Выкупы за предыдущую неделю'],
    ['available', 'Доступный остаток FBO'], ['days', 'Горизонт, дней', 14],
    ['weight', 'Вес последней недели, %', 70], ['maximum', 'Верхний предел на SKU', 100],
  ]) {
    const input = field(card, title, node('input'));
    input.type = 'number';
    input.min = '0';
    if (initial != null) input.value = String(initial);
    controls[key] = input;
  }
  const status = node('p');
  status.setAttribute('role', 'status');
  card.append(button('Рассчитать потребность', () => {
    const inputs = Object.fromEntries(Object.entries(controls).map(([name, entry]) => [name, entry.valueAsNumber]));
    const result = previewDemand(inputs, { days: inputs.days, currentWeight: inputs.weight / 100, maximum: inputs.maximum });
    status.textContent = result ? `Оценка: ${format.format(result.dailyDemand)} шт./день · цель ${result.target} · потребность ${result.need}.`
      : 'Проверьте исходные количества. При отсутствии заказов коэффициент выкупа неизвестен.';
  }, status), status, link('Подбор физических коробов', 'supply-boxes'));
}

function supplyBoxes(root) {
  const card = section('Диагностический подбор коробов', 'Задайте подтверждённую потребность по баркодам. Черновики и документы помечаются NOT_FOR_WB.');
  root.append(card);
  const input = field(card, 'Баркод и количество · одна пара через запятую на строку', node('textarea'));
  const boxLimit = field(card, 'Максимум коробов', node('input'));
  const quantityLimit = field(card, 'Максимум изделий', node('input'));
  for (const [entry, value] of [[boxLimit, '20'], [quantityLimit, '100']]) { entry.type = 'number'; entry.value = value; }
  const allowMix = field(card, 'Разрешить целые MIX-короба, включая лишние позиции', node('input'));
  allowMix.type = 'checkbox';
  const status = node('p');
  status.setAttribute('role', 'status');
  const preview = node('div');
  card.append(button('Проверить подбор', async () => {
    preview.replaceChildren();
    const google = currentFbo();
    if (!google) throw new Error('Требуется свежая полная расстановка Data Center.');
    const demand = Object.create(null);
    for (const entry of input.value.trim().split(/\r?\n/)) {
      const match = /^(\d{13}),\s*(\d{1,9})$/.exec(entry.trim());
      if (!match || Object.hasOwn(demand, match[1])) throw new Error('Проверьте формат и дубли баркодов в потребности.');
      demand[match[1]] = Number(match[2]);
    }
    const held = (await ledger.read()).records.filter(row => ['FROZEN', 'VERIFIED'].includes(row.status)).flatMap(row => row.lines)
      .filter(row => row.account === google.model.account).map(row => row.source);
    const selection = pickWholeBoxes(google.model.boxes.rows, demand, {
      boxLimit: boxLimit.valueAsNumber, quantityLimit: quantityLimit.valueAsNumber, allowMix: allowMix.checked, excluded: held,
    });
    status.textContent = `Коробов: ${selection.selected.length}. Изделий: ${selection.units}. Позиции с дефицитом: ${Object.keys(selection.pending).length}.`;
    for (const box of selection.selected) {
      preview.append(node('h3', `${box.boxId} · ${box.address} · ${box.kind}`));
      for (const row of box.lines) preview.append(node('p', `${row.barcode} · ${row.quantity} шт. · сверх потребности ${row.excess}`));
    }
    if (selection.selected.length) preview.append(button('Сохранить черновик FBO', async () => {
      if (currentFbo()?.fingerprint !== google.fingerprint) throw new Error('Расстановка изменилась.');
      const lines = selection.selected.flatMap(box => box.lines.map(row => ({
        account: google.model.account, kind: 'FBO', source: box.boxId, address: box.address, barcode: row.barcode,
        quantity: row.quantity, available: row.quantity, excess: row.excess, sourceRow: row.row, boxKind: box.kind,
        pallet: box.pallet, boxCode: box.boxCode,
      })));
      await createDraft(ledger, google.fingerprint, lines);
      status.textContent = 'Черновик FBO сохранён. Зарезервируйте его из плана работ.';
    }, status));
  }, status), status, preview, link('Открыть локальные планы', 'work-plan'));
}

function download(bytes, name, mime) {
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const anchor = node('a');
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function plans(root, documents, tracking) {
  const card = section(documents ? 'Документы из замороженной заявки' : tracking ? 'Сверка исполнения FBO' : 'Локальные черновики и резервирования',
    'Локальный профиль браузера. Операции не обновляют учётные остатки и не передают данные в WB.');
  root.append(card);
  const status = node('p');
  status.setAttribute('role', 'status');
  status.setAttribute('role', 'status');
  const rows = node('div');
  card.append(status, rows);
  async function draw() {
    const state = await ledger.read();
    rows.replaceChildren();
    const active = documents || tracking ? state.records.filter(record => ['FROZEN', 'VERIFIED'].includes(record.status) && record.lines[0].kind === 'FBO') : state.records;
    if (!active.length) rows.append(node('p', 'Записей пока нет.'));
    for (const record of active) {
      const block = section(record.lines[0].kind + ' · ' + record.status, `${record.id} · ревизия ${record.revision}`);
      for (const line of record.lines) block.append(node('p', `${line.source} · ${line.address} → ${line.targetAddress ?? 'поставка'} · ${line.barcode} · ${line.quantity} шт.`));
      if (documents) {
        for (const [mode, title] of [
          ['assembly', 'Скачать сборочный XLSX · NOT_FOR_WB'], ['template', 'Скачать сводку Template · NOT_FOR_WB'],
          ['shk', 'Скачать список ШК · NOT_FOR_WB'], ['pallet', 'Скачать листы палет · NOT_FOR_WB'],
        ]) block.append(button(title, async () => {
          const latest = (await ledger.read()).records.find(item => item.id === record.id);
          const { draftWorkbook, palletPrint } = await import('./supply-documents.js');
          if (mode === 'pallet') download(palletPrint(latest), `NOT_FOR_WB-${record.id}.html`, 'text/html');
          else download(draftWorkbook(latest, mode), `NOT_FOR_WB-${mode}-${record.id}.xlsx`, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        }, status));
      } else if (tracking) {
        if (record.verification) block.append(node('p', `План: ${record.verification.planned} · факт: ${record.verification.observed} · разница: ${record.verification.difference}.`));
        else {
          const observed = field(block, 'Подтверждённое количество изделий', node('input'));
          observed.type = 'number';
          observed.min = '0';
          const note = field(block, 'Документ или основание сверки', node('input'));
          block.append(button('Зафиксировать факт исполнения', async () => {
            await ledger.write({ event: 'VERIFY', id: record.id, revision: record.revision, actor: 'local-browser',
              at: new Date().toISOString(), observed: observed.valueAsNumber, note: note.value.trim() });
            status.textContent = 'Сверка сохранена. Резерв остаётся учтённым.';
            await draw();
          }, status));
        }
      } else if (['DRAFT', 'FROZEN'].includes(record.status)) {
        const note = field(block, 'Основание подтверждения или снятия', node('input'));
        async function action(event) {
          if (!note.value.trim()) throw new Error('Укажите основание.');
          let check;
          if (event === 'FREEZE') {
            if (record.lines[0].kind === 'FBS') {
              const latest = await currentFbs();
              if (latest?.source === record.source && record.lines.every(line => latest.decisions.some(item =>
                !item.blockers.length && item.candidates.some(candidate => candidate.reference === line.reference && line.quantity <= candidate.limit)))) check = latest.source;
            } else check = currentFbo()?.fingerprint;
          }
          await ledger.write({ event, id: record.id, revision: record.revision, actor: 'local-browser', at: new Date().toISOString(), check, note: note.value.trim() });
          status.textContent = event === 'FREEZE' ? 'Резервирование подтверждено.' : 'Резервирование снято.';
          await draw();
        }
        if (record.status === 'DRAFT') block.append(button('Заморозить после проверки', () => action('FREEZE'), status));
        block.append(button('Снять черновик или резервирование', () => action('RELEASE'), status));
      }
      rows.append(block);
    }
    if (!documents && state.journal.length) {
      const log = node('details');
      log.append(node('summary', 'Журнал операций'));
      for (const entry of state.journal.slice().reverse()) log.append(node('p', `${entry.at} · ${entry.event} · ${entry.id} · ${entry.note ?? '—'}`));
      rows.append(log, link('Документы поставки', 'supply-documents'));
    }
  }
  const refresh = () => draw().catch(error => { status.textContent = error.message; });
  await refresh();
  return refresh;
}

export function mountPlanning(root, id) {
  if (id === 'supply-demand') return supplyForm(root);
  if (id === 'supply-boxes') return supplyBoxes(root);
  return plans(root, id === 'supply-documents', id === 'supply-tracking');
}
