import { readXlsxWorkbook } from '../product-catalog/xlsx.js';
import { present, text, identifier, integerLexeme } from '../product-catalog/xlsx-values.js';
import { matchCatalog } from '../product-catalog/catalog.js';

export const WB_FBO_STOCK = 'WB_FBO_STOCK';
export const WB_FBS_ORDERS = 'WB_FBS_ORDERS';
export const FBO_HEADERS = [
  'Бренд', 'Предмет', 'Артикул продавца', 'Артикул WB', 'Объем, л', 'Баркод', 'Размер вещи',
  'В пути до получателей', 'В пути возвраты на склад WB', 'Всего находится на складах',
  ...['ДФО', 'СФО', 'УФО', 'СКФО', 'ЮФО', 'СЗФО', 'ПФО', 'ЦФО'].map(zone => 'Склад WB РФ ' + zone),
  'СЦ Бишкек Красный строитель', 'СЦ Ереван', 'СК Ереван', 'СК Великий Камень',
];
export const ORDER_HEADERS = [
  '№ задания', 'QR-код поставки', 'Стикер', 'Дата создания', 'Дата сканирования ШК ТТН',
  'Наименование', 'Размер', 'Цвет', 'Баркод', 'Стоимость', 'Валюта', 'Артикул Wildberries',
  'Артикул продавца', 'Склад продавца', 'Доставить на склад', 'Дата доставки клиенту',
  'Статус задания', 'Куда доставить', 'ФИО покупателя', 'Телефон покупателя',
  'Дата сканирования товара', 'Стоимость приёмки', 'Время с момента заказа',
  'Признак продажи юрлицу', 'Трек-номер кроссбордер заказа', 'Зона склада WB',
];

const trimmed = cell => text(cell)?.trim() ?? null;
const size = cell => cell?.type === 'n' && !cell.formula ? integerLexeme(cell.value?.trim() ?? '') : trimmed(cell);
const barcode = cell => identifier(cell)?.match(/^\d{13}$/)?.[0] ?? null;
const exact = values => values.reduce((total, value) => total + BigInt(value), 0n);
function numeric(cell) {
  if (!present(cell) || cell.formula || cell.type !== 'n') return null;
  const value = integerLexeme(cell.value.trim(), 16);
  return value !== null && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

function civil(value) {
  const match = /^(\d\d):(\d\d):(\d\d) (\d\d)\.(\d\d)\.(\d{4})$/.exec(value ?? '');
  if (!match) return null;
  const [, h, m, s, d, month, year] = match;
  const date = new Date(`${year}-${month}-${d}T00:00:00Z`);
  if (date.getUTCDate() !== Number(d) || +h > 23 || +m > 59 || +s > 59) return null;
  return `${year}-${month}-${d}T${h}:${m}:${s}`;
}

export function inspectWbWorkbook(bytes, type, entry = {}) {
  const orders = type === WB_FBS_ORDERS;
  if (!orders && type !== WB_FBO_STOCK) throw new TypeError('Неизвестный профиль WB.');
  const headers = orders ? ORDER_HEADERS : FBO_HEADERS;
  const stats = { rows: 0, accepted_rows: 0 };
  const diagnostics = new Map();
  const observations = [];
  let sheet = null;

  function add(severity, code, message, address) {
    if (!diagnostics.has(code)) diagnostics.set(code, { severity, code, message, count: 0, samples: [] });
    const issue = diagnostics.get(code);
    issue.count++;
    if (address && issue.samples.length < 6) issue.samples.push(address);
  }

  function result() {
    const issues = [...diagnostics.values()];
    const count = severity => issues.reduce((acc, item) => acc + (item.severity === severity ? item.count : 0), 0);
    const error_count = count('error');
    const incomplete_count = count('incomplete');
    const status = error_count ? 'QUARANTINE' : incomplete_count ? 'PARTIAL' : 'ACCEPTED';
    const report = {
      format_version: '1', schema_version: 1, started_at: null, finished_at: null, as_of: null, scope: null,
      validation_status: status, validation: { stats, error_count, incomplete_count, warning_count: count('warning'), diagnostics: issues },
    };
    return { report, snapshot: status === 'ACCEPTED' ? {
      report_id: entry.report_id ?? null, source_hash: entry.sha256 ?? null, source_type: type,
      received_at: entry.imported_at ?? null, schema_version: 1, scope: null, as_of: null, sheet, rows: observations,
    } : null };
  }

  let layouts;
  try {
    layouts = readXlsxWorkbook(bytes).filter(candidate => candidate.visible).map(candidate => {
      const byName = new Map();
      const unexpected = [];
      const repeated = [];
      for (const [col, cell] of candidate.rows.get(1) ?? []) {
        if (!present(cell)) continue;
        const label = text(cell);
        if (!headers.includes(label)) unexpected.push(cell.address);
        else if (byName.has(label)) repeated.push(cell.address);
        else byName.set(label, col);
      }
      return { candidate, byName, unexpected, repeated };
    });
  } catch {
    add('error', 'INVALID_XLSX', 'Не удалось прочитать книгу XLSX в пределах поддерживаемого формата и лимитов.');
    return result();
  }
  const matches = layouts.filter(layout => layout.byName.size === headers.length);
  if (matches.length !== 1) {
    const best = layouts.reduce((prior, layout) => !prior || layout.byName.size > prior.byName.size ? layout : prior, null);
    add('error', matches.length ? 'MULTIPLE_SHEETS' : 'MISSING_HEADERS', 'Должен быть один видимый лист со всеми обязательными заголовками.');
    if (best?.unexpected.length) add('error', 'SCHEMA_DRIFT', 'Есть неожиданные колонки.', best.unexpected.join(' '));
    if (best?.repeated.length) add('error', 'DUPLICATE_HEADER', 'Повторяющийся заголовок.', best.repeated.join(' '));
    return result();
  }
  const { candidate, byName, unexpected, repeated } = matches[0];
  const columns = headers.map(header => byName.get(header));
  const recognized = new Set(columns);
  if (unexpected.length) add('error', 'SCHEMA_DRIFT', 'Есть неожиданные колонки.', unexpected.join(' '));
  if (repeated.length) add('error', 'DUPLICATE_HEADER', 'Повторяющийся заголовок.', repeated.join(' '));
  if (candidate.merges.some(range => {
    const single = /^([A-Z]+)1:\1\x31$/.exec(range);
    return orders || !single || !recognized.has(single[1]);
  })) add('error', 'UNSUPPORTED_MERGE', 'Неподдерживаемое объединение ячеек.');
  if (diagnostics.size) return result();

  sheet = orders ? 'Сборочные задания' : candidate.name;
  const seen = new Map();
  const relevant = orders ? [0, 3, 6, 8, 11, 12, 13, 16, 20] : headers.map((_, i) => i);
  for (const [row, cells] of candidate.rows) {
    if (row === 1 || ![...cells.values()].some(present)) continue;
    stats.rows++;
    const c = index => cells.get(columns[index]);
    const address = index => columns[index] + row;
    if ([...cells].some(([col, cell]) => !recognized.has(col) && present(cell))) {
      add('error', 'SCHEMA_DRIFT', 'Данные вне колонок профиля.', String(row));
      continue;
    }
    const keyIndices = orders ? relevant : [2, 3, 5, 6, ...Array.from({ length: 15 }, (_, i) => i + 7)];
    if (keyIndices.some(index => c(index)?.formula || c(index)?.type === 'e')) {
      add('error', 'INVALID_KEY_CELL', 'Формула или ошибка в обязательных данных.', String(row));
      continue;
    }
    const provenance = Object.fromEntries(relevant.map(index => [headers[index], { address: address(index), type: c(index)?.type ?? null }]));
    let item;
    let key;
    if (orders) {
      key = identifier(c(0));
      const created = civil(trimmed(c(3)));
      const scannedRaw = trimmed(c(20));
      const scanned = scannedRaw && scannedRaw !== '-' ? civil(scannedRaw) : null;
      const direct = barcode(c(8));
      const nm = identifier(c(11));
      const article = trimmed(c(12));
      const sizeRaw = trimmed(c(6));
      const warehouse = trimmed(c(13));
      const state = trimmed(c(16));
      if (!key || !created || (scannedRaw && scannedRaw !== '-' && !scanned) || (scanned && scanned < created)
        || (present(c(8)) && !direct) || !nm || !article || !sizeRaw || !warehouse || !state) {
        add('incomplete', 'INVALID_ORDER_ROW', 'Неизвестные обязательные значения или некорректная дата задания.', String(row));
        continue;
      }
      item = { task_id: key, created_at: created, scanned_at: scanned, barcode_raw: direct, nm_id: nm,
        seller_article: article, size_raw: sizeRaw, seller_warehouse: warehouse, status_raw: state, scope: null, qty: 1 };
    } else {
      key = barcode(c(5));
      const article = trimmed(c(2));
      const nm = identifier(c(3));
      const sizeRaw = size(c(6));
      const quantities = Array.from({ length: 15 }, (_, i) => numeric(c(i + 7)));
      if (!key || !article || !nm || !sizeRaw || quantities[2] === null
        || quantities.some((value, i) => value === null && present(c(i + 7)))) {
        add('incomplete', 'INVALID_FBO_ROW', 'Некорректный ключ или количество FBO.', String(row));
        continue;
      }
      const [toCustomer, toWarehouse, control, ...regions] = quantities;
      if (exact(regions.map(value => value ?? 0)) !== BigInt(control)) {
        add('error', 'FBO_CONTROL_MISMATCH', 'Сумма складов не совпала с контрольной колонкой.', address(9));
        continue;
      }
      const rf = exact(regions.slice(0, 8).map(value => value ?? 0));
      if (regions.some(value => value === null)) add('warning', 'INFERRED_SPARSE_ZERO', 'Пропуски складов условно нулевые после проверки J.', String(row));
      if (toCustomer === null || toWarehouse === null) add('warning', 'SEMANTICS_PENDING', 'Дата и семантика пустого транзита требуют подтверждения.', String(row));
      item = { barcode: key, seller_article: article, nm_id: nm, size_raw: sizeRaw,
        rf_qty: rf.toString(), transit_customer: toCustomer, transit_return: toWarehouse,
        tracked_qty: (rf + BigInt(toCustomer ?? 0) + BigInt(toWarehouse ?? 0)).toString(),
        excluded_qty: exact(regions.slice(8).map(value => value ?? 0)).toString(), control_qty: control,
        regions, conditional: regions.some(value => value === null) || toCustomer === null || toWarehouse === null };
    }
    const signature = JSON.stringify(item);
    const prior = seen.get(key);
    if (prior) {
      if (signature !== prior.signature) add('error', 'CONFLICTING_KEY', 'Один ключ имеет разные значения.', `${prior.row} / ${row}`);
      else add(orders ? 'warning' : 'incomplete', 'DUPLICATE_KEY', 'Повтор записи учтён один раз.', `${prior.row} / ${row}`);
      continue;
    }
    seen.set(key, { signature, row });
    observations.push({ ...item, sheet, row, provenance });
  }
  stats.accepted_rows = observations.length;
  if (!orders && !stats.rows) add('incomplete', 'EMPTY_FBO', 'Пустой лист не подтверждает нулевые остатки.');
  if (orders && !stats.rows) add('warning', 'EMPTY_ORDERS_UNCONFIRMED', 'Пустой лист требует подтверждения полного охвата.');
  return result();
}

export function matchOrder(order, catalog) {
  const source = { nm_id: order.nm_id, seller_article: order.seller_article, size_raw: order.size_raw };
  if (!catalog) return { status: 'UNTRUSTED_CATALOG', barcode: null };
  if (!order.barcode_raw && (!source.nm_id || !source.seller_article || !source.size_raw)) return { status: 'NOT_FOUND', barcode: null };
  const result = matchCatalog(catalog, { ...source, barcode: order.barcode_raw });
  return { status: result.status === 'SKU_MATCHED_BARCODE_AMBIGUOUS' ? 'AMBIGUOUS' : result.status, barcode: result.barcode ?? null };
}
