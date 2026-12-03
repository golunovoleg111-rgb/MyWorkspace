import { readCatalogWorkbook } from './xlsx.js';

export const PRODUCT_CATALOG = 'PRODUCT_CATALOG';
const SCHEMA_VERSION = 1;
const HEADERS = new Map([
  ['Бренд', 'brand'], ['Предмет', 'subject'], ['Код размера (chrt_id)', 'chrt_id'],
  ['Артикул продавца', 'seller_article'], ['Артикул WB', 'nm_id'], ['Размер', 'size_raw'],
  ['Баркод', 'barcode'], ['Объем, л.', 'volume_l'], ['Состав', 'composition'],
]);
const REQUIRED = [...HEADERS.values()].slice(0, 7);
const KEYS = new Set(['chrt_id', 'seller_article', 'nm_id', 'size_raw', 'barcode']);
const TEXT_TYPES = new Set(['str', 's', 'inlineStr']);
const IDENTITY_FIELDS = ['brand', 'subject', 'seller_article', 'nm_id', 'size_raw'];

function present(cell) {
  return cell && (cell.formula || (cell.value !== null && cell.value.trim() !== ''));
}

function text(cell) {
  return present(cell) && !cell.formula && TEXT_TYPES.has(cell.type) ? cell.value : null;
}

// Excel numbers are XML lexemes. Accept only integers that can be recovered
// exactly without relying on Number or on a formatted cell display value.
function integerLexeme(value) {
  const match = /^\+?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(value);
  if (!match) return null;
  const fraction = match[2] ?? match[3] ?? '';
  const digits = ((match[1] ?? '') + fraction).replace(/^0+/, '');
  const exponent = Number(match[4] ?? 0);
  if (!digits) return '0';
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1024) return null;
  const shift = exponent - fraction.length;
  if (shift >= 0) return digits.length + shift <= 15 ? digits + '0'.repeat(shift) : null;
  const end = digits.length + shift;
  if (end < 1 || end > 15 || /[^0]/.test(digits.slice(end))) return null;
  return digits.slice(0, end);
}

function identifier(cell) {
  if (!present(cell) || cell.formula) return null;
  if (cell.type === 'n') return integerLexeme(cell.value.trim());
  const value = text(cell)?.trim();
  return value && /^\d+$/.test(value) ? value : null;
}

function readValue(field, cell) {
  if (field === 'chrt_id' || field === 'nm_id') return identifier(cell);
  if (field === 'barcode') {
    const value = identifier(cell);
    return value?.length === 13 ? value : null;
  }
  if (field === 'volume_l') {
    if (!present(cell) || cell.formula || cell.type !== 'n'
        || !/^\+?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(cell.value.trim())) return null;
    const value = Number(cell.value);
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  return KEYS.has(field) ? text(cell)?.trim() ?? null : text(cell);
}

function headersFor(sheet) {
  const fields = new Map();
  const duplicates = [];
  for (const [column, cell] of sheet.rows.get(1) ?? []) {
    const field = HEADERS.get(text(cell));
    if (!field) continue;
    if (fields.has(field)) duplicates.push(cell.address);
    else fields.set(field, column);
  }
  return { sheet, fields, duplicates, missing: REQUIRED.filter(field => !fields.has(field)) };
}

function composite(first, second) {
  return JSON.stringify([first, second]);
}

function addCandidate(index, key, id) {
  if (!index.has(key)) index.set(key, new Set());
  index.get(key).add(id);
}

export function inspectProductCatalog(bytes, entry = {}) {
  const diagnostics = new Map();
  const stats = {
    rows: null, unique_barcodes: null, unique_chrt_ids: null, unique_seller_articles: null,
    unique_nm_ids: null, duplicate_rows: 0, conflicts: 0, incomplete_rows: 0,
  };
  const rows = [];
  const indexes = { barcodes: new Map(), skus: new Map(), nmSizes: new Map(), sellerSizes: new Map() };
  let sheetName = null;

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
    return {
      report: {
        format_version: String(SCHEMA_VERSION), started_at: null, finished_at: null, as_of: null,
        validation_status: status, validation: { stats, error_count, incomplete_count, warning_count: count('warning'), diagnostics: issues },
      },
      catalog: status === 'ACCEPTED' ? {
        report_id: entry.report_id ?? null, sha256: entry.sha256 ?? null, schema_version: SCHEMA_VERSION,
        sheet: sheetName, rows, indexes,
      } : null,
    };
  }

  let layouts;
  try {
    layouts = readCatalogWorkbook(bytes).map(headersFor);
  } catch (error) {
    add('error', 'INVALID_XLSX', error.message || 'Не удалось прочитать книгу XLSX.');
    return result();
  }
  const candidates = layouts.filter(layout => layout.missing.length === 0);
  if (candidates.length > 1) {
    add('error', 'MULTIPLE_CATALOG_SHEETS', 'В книге найдено несколько подходящих листов.');
    return result();
  }
  if (!candidates.length) {
    const best = layouts.reduce((a, b) => a.missing.length <= b.missing.length ? a : b);
    add('error', 'MISSING_HEADERS', 'Не найдены обязательные заголовки каталога в строке 1.', best.missing.join(', '));
    if (best.duplicates.length) add('error', 'DUPLICATE_HEADER', 'В строке заголовков повторяется поле каталога.', best.duplicates.join(', '));
    return result();
  }

  const { sheet, fields, duplicates } = candidates[0];
  sheetName = sheet.name;
  if (duplicates.length) {
    add('error', 'DUPLICATE_HEADER', 'В строке заголовков повторяется поле каталога.', duplicates.join(', '));
    return result();
  }
  if (sheet.merged) {
    add('error', 'MERGED_CATALOG_CELLS', 'Лист каталога содержит объединённые ячейки.', sheetName);
    return result();
  }

  const observed = { barcodes: new Set(), chrtIds: new Set(), sellerArticles: new Set(), nmIds: new Set() };
  const seenBarcodes = new Map();
  const seenSkus = new Map();
  stats.rows = 0;
  for (const [number, cells] of [...sheet.rows].sort((a, b) => a[0] - b[0])) {
    if (number === 1 || ![...cells.values()].some(present)) continue;
    stats.rows++;
    const row = { sheet: sheetName, row: number, coordinates: {}, cell_types: {} };
    let valid = true;
    for (const field of HEADERS.values()) {
      const column = fields.get(field);
      const cell = cells.get(column);
      const address = column ? column + number : null;
      const path = address ? `${sheetName}!${address}` : sheetName;
      row.coordinates[field] = address;
      row.cell_types[field] = cell?.type ?? null;
      row[field] = readValue(field, cell);
      if (cell?.formula && KEYS.has(field)) {
        add('error', 'KEY_FORMULA', 'Формула в ключевом поле. Требуется исходное значение.', path);
      }
      if (REQUIRED.includes(field) && row[field] === null) {
        valid = false;
        add('incomplete', field === 'barcode' ? 'INVALID_BARCODE' : 'INVALID_REQUIRED_FIELD',
          field === 'barcode' ? 'Требуется исходный баркод из 13 цифр.' : 'Обязательное значение отсутствует или имеет неподдерживаемый тип.', path);
      } else if (row[field] === null && present(cell)) {
        add('warning', 'INVALID_OPTIONAL_FIELD', 'Не удалось прочитать необязательное значение.', path);
      }
    }
    if (!valid) stats.incomplete_rows++;
    if (row.barcode) observed.barcodes.add(row.barcode);
    if (row.chrt_id) observed.chrtIds.add(row.chrt_id);
    if (row.seller_article) observed.sellerArticles.add(row.seller_article);
    if (row.nm_id) observed.nmIds.add(row.nm_id);

    const rowPath = `${sheetName}!${number}`;
    const knownBarcodeId = seenBarcodes.get(row.barcode);
    const incompatibleBarcode = knownBarcodeId && row.chrt_id && knownBarcodeId !== row.chrt_id;
    if (row.barcode && row.chrt_id && !knownBarcodeId) seenBarcodes.set(row.barcode, row.chrt_id);
    let incompatibleSku = false;
    if (row.chrt_id) {
      if (!seenSkus.has(row.chrt_id)) seenSkus.set(row.chrt_id, new Map());
      const known = seenSkus.get(row.chrt_id);
      for (const field of IDENTITY_FIELDS) {
        if (row[field] === null) continue;
        if (!known.has(field)) known.set(field, row[field]);
        else if (known.get(field) !== row[field]) incompatibleSku = true;
      }
    }
    if (incompatibleSku || incompatibleBarcode) {
      stats.conflicts++;
      if (incompatibleSku) add('error', 'SKU_ATTRIBUTE_CONFLICT', 'У одного chrt_id несовместимые атрибуты.', rowPath);
      if (incompatibleBarcode) add('error', 'BARCODE_CONFLICT', 'Один баркод относится к нескольким chrt_id.', rowPath);
    }
    if (!valid || incompatibleSku || incompatibleBarcode) continue;

    rows.push(row);
    const previous = indexes.barcodes.get(row.barcode);
    const sku = indexes.skus.get(row.chrt_id);
    if (previous) {
      stats.duplicate_rows++;
      add('warning', 'DUPLICATE_ASSIGNMENT', 'Связь баркода с chrt_id повторяется.', rowPath);
      continue;
    }

    if (!sku) {
      indexes.skus.set(row.chrt_id, {
        chrt_id: row.chrt_id, ...Object.fromEntries(IDENTITY_FIELDS.map(field => [field, row[field]])), barcodes: [],
      });
    }
    indexes.skus.get(row.chrt_id).barcodes.push(row.barcode);
    indexes.barcodes.set(row.barcode, row);
    addCandidate(indexes.nmSizes, composite(row.nm_id, row.size_raw), row.chrt_id);
    addCandidate(indexes.sellerSizes, composite(row.seller_article, row.size_raw), row.chrt_id);
  }

  stats.unique_barcodes = observed.barcodes.size;
  stats.unique_chrt_ids = observed.chrtIds.size;
  stats.unique_seller_articles = observed.sellerArticles.size;
  stats.unique_nm_ids = observed.nmIds.size;
  if (!stats.rows) add('incomplete', 'EMPTY_CATALOG', 'Лист каталога не содержит записей.', sheetName);
  for (const index of [indexes.nmSizes, indexes.sellerSizes]) {
    for (const [key, ids] of index) {
      if (ids.size > 1) add('warning', 'AMBIGUOUS_FALLBACK', 'Артикул и размер соответствуют нескольким SKU.', JSON.parse(key).join(' · '));
    }
  }

  return result();
}

const trim = value => typeof value === 'string' ? value.trim() : '';

export function candidatesByBarcode(catalog, barcode) {
  const assignment = catalog?.indexes.barcodes.get(trim(barcode));
  return assignment ? [catalog.indexes.skus.get(assignment.chrt_id)] : [];
}

export function candidatesByChrtId(catalog, chrtId) {
  const sku = catalog?.indexes.skus.get(trim(chrtId));
  return sku ? [sku] : [];
}

function bySize(catalog, index, article, size) {
  const ids = catalog?.indexes[index].get(composite(trim(article), trim(size)));
  return ids ? [...ids].map(id => catalog.indexes.skus.get(id)) : [];
}

export function candidatesByNmSize(catalog, nmId, size) {
  return bySize(catalog, 'nmSizes', nmId, size);
}

export function candidatesBySellerSize(catalog, article, size) {
  return bySize(catalog, 'sellerSizes', article, size);
}

export function matchCatalog(catalog, keys) {
  if (!catalog) return { status: 'UNTRUSTED_CATALOG', candidates: [] };
  const candidates = [];
  const barcode = trim(keys.barcode);
  const size = trim(keys.size_raw);
  if (barcode) candidates.push(candidatesByBarcode(catalog, barcode));
  if (trim(keys.chrt_id)) candidates.push(candidatesByChrtId(catalog, keys.chrt_id));
  if (trim(keys.nm_id)) candidates.push(candidatesByNmSize(catalog, keys.nm_id, size));
  if (trim(keys.seller_article)) candidates.push(candidatesBySellerSize(catalog, keys.seller_article, size));
  if (!candidates.some(set => set.length)) return { status: 'NOT_FOUND', candidates: [] };

  const matchingIds = candidates.slice(1).map(group => new Set(group.map(sku => sku.chrt_id)));
  const matches = candidates[0].filter(sku => matchingIds.every(ids => ids.has(sku.chrt_id))
    && (!size || sku.size_raw === size));
  if (!matches.length) return { status: 'CONFLICT', candidates: [] };
  if (matches.length > 1) return { status: 'AMBIGUOUS', candidates: matches };
  if (!barcode && matches[0].barcodes.length > 1) {
    return { status: 'SKU_MATCHED_BARCODE_AMBIGUOUS', candidates: matches };
  }
  return { status: 'UNIQUE', candidates: matches, barcode: barcode || matches[0].barcodes[0] };
}
