import { readXlsxWorkbook } from '../product-catalog/xlsx.js';
import { identifier, integerLexeme, present, text } from '../product-catalog/xlsx-values.js';

export const FBS_ZONE_STOCK = 'FBS_ZONE_STOCK';
export const WB_FBS_STOCK = 'WB_FBS_STOCK';
export const ZONE_NAMES = Object.freeze({ office: 'Офис', warehouse2: 'Склад №2' });

const SCHEMA_VERSION = 1;
const KEY_FIELDS = new Set(['barcode', 'qty', 'reported_qty']);
const SERVICE_LABEL = /^(?:итого(?:\s+по\s+.+)?|всего|итог|total|grand total)[:.]?$/iu;
const PROFILES = new Map([
  [FBS_ZONE_STOCK, {
    kind: 'ACCOUNTING_WORKING', amount: 'qty',
    headers: new Map([['Баркод', 'barcode'], ['Количество', 'qty']]),
  }],
  [WB_FBS_STOCK, {
    kind: 'WB_REPORTED_FBS', amount: 'reported_qty',
    headers: new Map([
      ['Баркод', 'barcode'], ['Количество', 'reported_qty'], ['Предмет', 'subject'],
      ['Бренд', 'brand'], ['Наименование', 'product_name'], ['Размер', 'size_raw'],
      ['Артикул продавца', 'seller_article'],
    ]),
  }],
]);

export function isStockReport(sourceType) {
  return PROFILES.has(sourceType);
}

export function isWorkingZone(zone) {
  return typeof zone === 'string' && Object.hasOwn(ZONE_NAMES, zone);
}

function layoutFor(sheet, headers) {
  const columns = new Map();
  const duplicates = [];
  const unknown = [];
  for (const [column, cell] of sheet.rows.get(1) ?? []) {
    if (!present(cell)) continue;
    const field = headers.get(text(cell));
    if (!field) unknown.push(cell.address);
    else if (columns.has(field)) duplicates.push(cell.address);
    else columns.set(field, column);
  }
  return { sheet, columns, duplicates, unknown, missing: [...headers].filter(([, field]) => !columns.has(field)).map(([label]) => label) };
}

function quantity(cell) {
  if (!present(cell) || cell.formula) return null;
  const value = cell.type === 'n' ? integerLexeme(cell.value.trim(), 16) : text(cell)?.trim();
  if (!value || !/^\+?\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function exactTotal(value) {
  return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value.toString();
}

export function inspectStockReport(bytes, sourceType, entry = {}) {
  const profile = PROFILES.get(sourceType);
  if (!profile) throw new TypeError('Неизвестный профиль остатков.');
  const scope = sourceType === FBS_ZONE_STOCK && isWorkingZone(entry.zone)
    ? { zone: entry.zone, zone_assignment: 'user_confirmed' } : null;
  const diagnostics = new Map();
  const stats = {
    rows: null, unique_barcodes: null, positive_rows: null, zero_rows: null,
    duplicate_rows: null, unknown_qty_rows: null, unidentified_qty: null, total_qty: null,
  };
  const observations = [];
  let sheetName = null;
  let unidentified = 0n;
  let total = 0n;

  function add(severity, code, message, path) {
    if (!diagnostics.has(code)) diagnostics.set(code, { severity, code, message, count: 0, samples: [] });
    const issue = diagnostics.get(code);
    issue.count++;
    if (path && issue.samples.length < 6) issue.samples.push(path);
  }

  function result() {
    const issues = [...diagnostics.values()];
    const count = severity => issues.reduce((sum, item) => sum + (item.severity === severity ? item.count : 0), 0);
    const error_count = count('error');
    const incomplete_count = count('incomplete');
    const status = error_count ? 'QUARANTINE' : incomplete_count ? 'PARTIAL' : 'ACCEPTED';
    if (status === 'ACCEPTED') stats.total_qty = exactTotal(total);
    return {
      report: {
        schema_version: SCHEMA_VERSION, format_version: String(SCHEMA_VERSION),
        started_at: null, finished_at: null, as_of: null, scope,
        ...(scope ?? {}), validation_status: status,
        validation: { stats, error_count, incomplete_count, warning_count: count('warning'), diagnostics: issues },
      },
      snapshot: status === 'ACCEPTED' ? {
        report_id: entry.report_id ?? null, source_hash: entry.sha256 ?? null,
        source_type: sourceType, schema_version: SCHEMA_VERSION, as_of: null,
        sheet: sheetName, kind: profile.kind, scope, rows: observations,
      } : null,
    };
  }

  if (sourceType === FBS_ZONE_STOCK && !scope) {
    add('error', 'UNKNOWN_ZONE', 'Укажите рабочую зону офиса или склада №2.');
    return result();
  }

  let layouts;
  try {
    layouts = readXlsxWorkbook(bytes).map(sheet => layoutFor(sheet, profile.headers));
  } catch (error) {
    add('error', 'INVALID_XLSX', error.message || 'Не удалось прочитать книгу XLSX.');
    return result();
  }
  const candidates = layouts.filter(layout => !layout.missing.length);
  if (candidates.length > 1) {
    add('error', 'MULTIPLE_STOCK_SHEETS', 'Найдено несколько листов с заголовками профиля.');
    return result();
  }
  if (!candidates.length) {
    const best = layouts.reduce((a, b) => a.missing.length <= b.missing.length ? a : b);
    add('error', 'MISSING_HEADERS', 'Не найдены обязательные заголовки профиля.', best.missing.join(', '));
    if (best.duplicates.length) add('error', 'DUPLICATE_HEADER', 'Повторяется заголовок профиля.', best.duplicates.join(', '));
    if (best.unknown.length) add('error', 'SCHEMA_DRIFT', 'Обнаружены неожиданные колонки.', best.unknown.join(', '));
    return result();
  }

  const { sheet, columns, duplicates, unknown } = candidates[0];
  sheetName = sheet.name;
  if (duplicates.length) add('error', 'DUPLICATE_HEADER', 'Повторяется заголовок профиля.', duplicates.join(', '));
  if (unknown.length) add('error', 'SCHEMA_DRIFT', 'Обнаружены неожиданные колонки.', unknown.join(', '));
  if (sheet.merged) add('error', 'MERGED_STOCK_CELLS', 'В профиле остатка объединённые ячейки не поддерживаются.', sheetName);
  if (duplicates.length || unknown.length || sheet.merged) return result();

  const allowed = new Set(columns.values());
  const byBarcode = new Map();
  stats.rows = stats.positive_rows = stats.zero_rows = stats.duplicate_rows = stats.unknown_qty_rows = 0;
  for (const [rowNumber, cells] of [...sheet.rows].sort((a, b) => a[0] - b[0])) {
    if (rowNumber === 1 || ![...cells.values()].some(present)) continue;
    stats.rows++;
    const rowPath = `${sheetName}!${rowNumber}`;
    for (const [column, cell] of cells) {
      if (!allowed.has(column) && present(cell)) add('error', 'SCHEMA_DRIFT', 'Обнаружены данные в неожиданной колонке.', `${sheetName}!${cell.address}`);
    }

    const barcodeColumn = columns.get('barcode');
    const amountColumn = columns.get(profile.amount);
    const barcodeCell = cells.get(barcodeColumn);
    const amountCell = cells.get(amountColumn);
    const barcodePath = `${sheetName}!${barcodeColumn}${rowNumber}`;
    const qtyPath = `${sheetName}!${amountColumn}${rowNumber}`;
    if (barcodeCell?.formula || amountCell?.formula) {
      add('error', 'KEY_FORMULA', 'В баркоде или количестве обнаружена формула.', barcodeCell?.formula ? barcodePath : qtyPath);
    }
    if (text(barcodeCell)?.trim() === 'Баркод' && text(amountCell)?.trim() === 'Количество') {
      add('incomplete', 'REPEATED_HEADER', 'В строках данных повторяется заголовок.', rowPath);
      continue;
    }

    const key = identifier(barcodeCell);
    const barcode = key?.length === 13 ? key : null;
    if (!barcode && [...cells.values()].some(cell => SERVICE_LABEL.test(text(cell)?.trim() ?? ''))) {
      add('incomplete', 'SERVICE_ROW', 'Обнаружена служебная строка или итог.', rowPath);
      continue;
    }
    const qty = quantity(amountCell);
    if (qty === null) {
      stats.unknown_qty_rows++;
      add('incomplete', 'UNKNOWN_QUANTITY', 'Требуется точное неотрицательное целое количество.', qtyPath);
    } else if (qty === 0) stats.zero_rows++;
    else stats.positive_rows++;

    if (!barcode) {
      if (qty !== null) unidentified += BigInt(qty);
      add('incomplete', 'INVALID_BARCODE', 'Требуется исходный баркод из 13 цифр.', qty === null ? barcodePath : `${barcodePath} · количество ${qty}`);
    } else {
      const known = byBarcode.get(barcode);
      if (known) {
        stats.duplicate_rows++;
        const context = `${known.path} / ${barcodePath}`;
        if (known.qty !== null && qty !== null && known.qty !== qty) {
          add('error', 'STOCK_QUANTITY_CONFLICT', 'Один баркод имеет разные количества в одном отчёте.', context);
        } else {
          add('incomplete', 'DUPLICATE_BARCODE_CANDIDATE', 'В отчёте повторяется баркод. Строки не суммируются.', context);
        }
        if (known.qty === null && qty !== null) byBarcode.set(barcode, { qty, path: barcodePath });
      } else {
        byBarcode.set(barcode, { qty, path: barcodePath });
        if (qty !== null) total += BigInt(qty);
      }
    }

    const observation = {
      sheet: sheetName, row: rowNumber, barcode, [profile.amount]: qty,
      kind: profile.kind, ...(scope ? { zone: scope.zone } : { scope: null }),
      coordinates: {}, cell_types: {},
    };
    for (const [field, column] of columns) {
      const cell = cells.get(column);
      observation.coordinates[field] = column + rowNumber;
      observation.cell_types[field] = cell?.type ?? null;
      if (KEY_FIELDS.has(field)) continue;
      observation[field] = text(cell);
      if (observation[field] === null) {
        add('warning', 'MISSING_WB_METADATA', 'Описание номенклатуры отсутствует или имеет неподдерживаемый тип.', `${sheetName}!${column}${rowNumber}`);
      }
    }
    if (barcode && qty !== null) observations.push(observation);
  }

  stats.unique_barcodes = byBarcode.size;
  stats.unidentified_qty = exactTotal(unidentified);
  if (!stats.rows) add('incomplete', 'EMPTY_STOCK_REPORT', 'Пустая таблица не подтверждает нулевой остаток.', sheetName);
  return result();
}
