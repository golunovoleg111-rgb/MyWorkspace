import { Unzip, UnzipInflate } from 'fflate';

const MiB = 1024 * 1024;
const PART_LIMIT = 16 * MiB;
const TOTAL_LIMIT = 32 * MiB;
const MAX_ENTRIES = 256;
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml';

function fail(message) {
  throw new Error(message);
}

function unzipParts(bytes, extended) {
  const sizeLimit = extended ? 30_000_000 : 16 * MiB;
  const partLimit = extended ? 48 * MiB : PART_LIMIT;
  const totalLimit = extended ? 96 * MiB : TOTAL_LIMIT;
  if (bytes.length > sizeLimit) fail(extended ? 'Размер XLSX превышает 30 МБ.' : 'Размер XLSX превышает 16 МиБ.');
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b || bytes[2] !== 3 || bytes[3] !== 4) {
    fail('Файл не является архивом XLSX.');
  }
  // An ordinary workbook ZIP ends with an end-of-central-directory record.
  let trailer = bytes.length - 22;
  const minTrailer = Math.max(0, trailer - 65535);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (trailer >= minTrailer) {
    if (view.getUint32(trailer, true) === 0x06054b50 && trailer + 22 + view.getUint16(trailer + 20, true) === bytes.length) break;
    trailer--;
  }
  if (trailer < minTrailer) fail('Архив XLSX повреждён или обрезан.');

  const entries = new Map();
  let total = 0;
  let entryCount = 0;
  const reader = new Unzip(file => {
    if (++entryCount > MAX_ENTRIES) fail('В архиве XLSX слишком много файлов.');
    const relevant = file.name === '[Content_Types].xml'
      || /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|worksheets\/[\w.-]+\.xml)$/.test(file.name);
    if (!relevant) return;
    if (entries.has(file.name)) fail('В архиве XLSX повторяется имя части книги.');
    if (file.originalSize > partLimit) fail('Распакованная часть XLSX слишком велика.');
    const chunks = [];
    let size = 0;
    entries.set(file.name, null);
    const decoder = new TextDecoder('utf-8', { fatal: true });
    file.ondata = (error, data, final) => {
      if (error) fail('Не удалось распаковать часть XLSX.');
      size += data.length;
      total += data.length;
      if (size > partLimit || total > totalLimit) fail('Превышен лимит распакованных данных XLSX.');
      chunks.push(decoder.decode(data, { stream: !final }));
      if (final) {
        if (file.originalSize != null && size !== file.originalSize) fail('Неверный размер части XLSX.');
        entries.set(file.name, chunks.join(''));
      }
    };
    file.start();
  });
  reader.register(UnzipInflate);
  // Limit how much compressed input is handed to the inflater per callback.
  for (let offset = 0; offset < bytes.length; offset += 4096) {
    reader.push(bytes.subarray(offset, offset + 4096), offset + 4096 >= bytes.length);
  }
  if ([...entries.values()].includes(null)) fail('В архиве XLSX остались неполные части.');
  return entries;
}

function xmlValue(text) {
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));|&/g, (entity, hex, decimal, named) => {
    if (named) return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[named];
    if (!hex && !decimal) fail('Неизвестная ссылка на сущность XML.');
    const code = Number.parseInt(hex ?? decimal, hex ? 16 : 10);
    if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail('Некорректный символ XML.');
    return String.fromCodePoint(code);
  });
}

function parsePart(source, rootName) {
  if (typeof source !== 'string') fail('Отсутствует обязательная часть книги XLSX.');
  const document = { children: [] };
  const stack = [document];
  const tokens = /<!--[^]*?-->|<\?[^]*?\?>|<!\[CDATA\[[^]*?\]\]>|<\/?[A-Za-z_](?:[^"'<>]|"[^"]*"|'[^']*')*>|[^<]+/gy;
  let cursor = 0;
  let elementCount = 0;
  while (cursor < source.length) {
    const match = tokens.exec(source);
    if (!match) fail('Неподдерживаемая или повреждённая разметка XLSX (XML).');
    const token = match[0];
    cursor = tokens.lastIndex;
    const parent = stack.at(-1);
    if (token.startsWith('<!--') || token.startsWith('<?')) continue;
    if (token.startsWith('</')) {
      if (stack.length === 1 || parent.name !== token.slice(2, -1).trim()) fail('Нарушена вложенность XML.');
      stack.pop();
    } else if (token.startsWith('<') && !token.startsWith('<![')) {
      if (++elementCount > 350_000 || stack.length > 40 || token.length > 65_536) fail('Слишком сложная структура XML в XLSX.');
      const open = /^<([\w.:-]+)/.exec(token);
      const name = open[1];
      const tail = token.slice(open[0].length, token.endsWith('/>') ? -2 : -1);
      const attribute = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gy;
      const attrs = Object.create(null);
      let offset = 0;
      while (offset < tail.length && tail.slice(offset).trim()) {
        const part = attribute.exec(tail);
        if (!part || Object.hasOwn(attrs, part[1])) fail('Некорректные атрибуты XML.');
        attrs[part[1]] = xmlValue(part[2] ?? part[3]);
        offset = attribute.lastIndex;
      }
      const next = { name, local: name.split(':').at(-1), attrs, children: [], text: '' };
      parent.children.push(next);
      if (!token.endsWith('/>')) stack.push(next);
    } else {
      const content = token.startsWith('<![') ? token.slice(9, -3) : xmlValue(token);
      if (stack.length > 1) parent.text += content;
      else if (content.trim()) fail('Некорректный документ XML.');
    }
  }
  if (stack.length !== 1 || document.children.length !== 1 || document.children[0].local !== rootName) {
    fail('Неожиданная структура части книги XLSX.');
  }
  return document.children[0];
}

const children = (node, name) => node.children.filter(child => child.local === name);
const child = (node, name) => node.children.find(item => item.local === name);

function unescapeSpreadsheetText(value) {
  return value.replace(/_x([0-9A-Fa-f]{4})_/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function richText(node) {
  return unescapeSpreadsheetText(node.children.map(part => {
    if (part.local === 't') return part.text;
    return part.local === 'r' ? child(part, 't')?.text ?? '' : '';
  }).join(''));
}

function worksheet(text, name, shared) {
  const root = parsePart(text, 'worksheet');
  const tables = children(root, 'sheetData');
  if (tables.length !== 1) fail('На листе XLSX должна быть одна таблица ячеек.');
  const [data] = tables;
  const rows = new Map();
  let cells = 0;
  for (const row of children(data, 'row')) {
    if (!/^[1-9]\d{0,6}$/.test(row.attrs.r) || Number(row.attrs.r) > 1048576) fail('Некорректный номер строки XLSX.');
    const number = Number(row.attrs.r);
    if (rows.has(number) || rows.size >= 30000) fail('Повторяющийся номер строки или превышен лимит строк.');
    const columns = new Map();
    for (const cell of children(row, 'c')) {
      if (++cells > 200000) fail('Превышен лимит ячеек листа XLSX.');
      const address = cell.attrs.r;
      const ref = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(address);
      if (!ref || Number(ref[2]) !== number || columns.has(ref[1])) fail('Некорректный или повторяющийся адрес ячейки XLSX.');
      const type = cell.attrs.t ?? 'n';
      const formula = Boolean(child(cell, 'f'));
      let value = child(cell, 'v')?.text ?? null;
      if (type === 'str' && !formula && value !== null) value = unescapeSpreadsheetText(value);
      if (type === 's' && !formula && value !== null) {
        if (!/^\d+$/.test(value) || shared[Number(value)] === undefined) fail('Неверная ссылка на общую строку XLSX.');
        value = shared[Number(value)];
      }
      if (type === 'inlineStr' && !formula) {
        const inline = child(cell, 'is');
        value = inline ? richText(inline) : null;
      }
      columns.set(ref[1], { address, type, value, formula });
    }
    rows.set(number, columns);
  }
  const merges = (child(root, 'mergeCells')?.children ?? []).map(item => item.attrs.ref ?? '');
  return { name, rows, merges, merged: merges.length > 0 };
}

export function readXlsxWorkbook(input, { extended = false } = {}) {
  const parts = unzipParts(input instanceof Uint8Array ? input : new Uint8Array(input), extended);
  const types = parsePart(parts.get('[Content_Types].xml'), 'Types');
  if (!children(types, 'Override').some(node => node.attrs.PartName === '/xl/workbook.xml' && node.attrs.ContentType === XLSX_TYPE)) {
    fail('Поддерживается обычная книга XLSX.');
  }
  const book = parsePart(parts.get('xl/workbook.xml'), 'workbook');
  const relations = parsePart(parts.get('xl/_rels/workbook.xml.rels'), 'Relationships');
  const links = new Map();
  for (const relation of children(relations, 'Relationship')) {
    const { Id, Target, Type, TargetMode } = relation.attrs;
    if (!Id || links.has(Id)) fail('Неоднозначная связь частей книги XLSX.');
    links.set(Id, { Target, Type, TargetMode });
  }

  const sharedPart = parts.get('xl/sharedStrings.xml');
  const shared = sharedPart ? children(parsePart(sharedPart, 'sst'), 'si').map(richText) : [];
  const sheets = child(book, 'sheets');
  if (!sheets || sheets.children.length > 32) fail('Отсутствуют листы книги или превышен лимит листов.');
  const parsed = [];
  for (const sheet of children(sheets, 'sheet')) {
    const relationId = Object.keys(sheet.attrs).find(attribute => attribute.endsWith(':id'));
    const relation = links.get(sheet.attrs[relationId]);
    if (!relation || relation.TargetMode === 'External') fail('Не удалось определить источник листа XLSX.');
    if (!relation.Type?.endsWith('/worksheet')) continue;
    const path = relation.Target?.startsWith('/') ? relation.Target.slice(1) : 'xl/' + relation.Target;
    if (!/^xl\/worksheets\/[\w.-]+\.xml$/.test(path) || !sheet.attrs.name) fail('Неподдерживаемый путь листа XLSX.');
    parsed.push({ ...worksheet(parts.get(path), sheet.attrs.name, shared), visible: !sheet.attrs.state || sheet.attrs.state === 'visible' });
  }
  if (!parsed.length) fail('В книге XLSX нет листов данных.');
  return parsed;
}

export { readXlsxWorkbook as readCatalogWorkbook };
