import { readXlsxWorkbook } from '../product-catalog/xlsx.js';

const assemblyHeaders = ['Наименование', 'Размер', 'Цвет', 'Артикул продавца'];
const assemblyColumns = ['D', 'E', 'F', 'G'];
const splitBrands = ['Beltanee', 'BeltaneMan'];
const cleanBrand = value => String(value ?? '').normalize('NFKC').replace(/[\s_-]/g, '').toLowerCase();
const value = (row, column) => row.get(column)?.value ?? '';

export function groupPickingSheet(bytes, route = []) {
  return groupPickingRows(readXlsxWorkbook(bytes, { extended: true }), route);
}

export function groupPickingRows(sheets, route = []) {
  const layouts = sheets.flatMap(({ rows }) => [...rows].filter(([, row]) =>
    assemblyHeaders.every((name, offset) => value(row, assemblyColumns[offset]).trim() === name)
  ).map(([header]) => ({ rows, header })));
  if (layouts.length !== 1) throw new Error('В XLSX должен быть один сборочный лист с колонками D:G установленного формата.');
  const [{ rows, header }] = layouts;
  const source = [...rows].sort(([a], [b]) => a - b);
  const items = new Map();
  const byBrand = new Map(splitBrands.map(brand => [cleanBrand(brand), new Map()]));
  let total = 0;
  let declared = null;
  function add(target, fields) {
    const key = JSON.stringify(fields);
    if (!target.has(key)) target.set(key, { fields, quantity: 0 });
    target.get(key).quantity++;
  }

  for (const [line, row] of source) {
    if (line < header) {
      for (const cell of row.values()) {
        const match = /Количество товаров:\s*(\d+)/iu.exec(cell.value ?? '');
        if (match) declared = Number(match[1]);
      }
      continue;
    }
    if (line === header) continue;
    const fields = assemblyColumns.map(column => value(row, column));
    if (fields.every(field => !field.trim())) continue;
    if (assemblyColumns.some(column => row.get(column)?.formula || row.get(column)?.type === 'e')
      || !fields[0].trim() || !fields[3].trim()) {
      throw new Error(`Строка ${line}: неполные данные или формула в D:G.`);
    }
    const brand = byBrand.get(cleanBrand(value(row, 'C')));
    add(items, fields);
    if (brand) add(brand, fields);
    total++;
  }
  if (!total) throw new Error('В сборочном листе нет изделий.');
  if (declared !== null && declared !== total) throw new Error('Заявленное количество изделий отличается от числа строк.');

  function rank(article) {
    const trimmed = article.trim();
    const index = route.findIndex(prefix => trimmed === prefix || trimmed.startsWith(prefix + '_'));
    return index === -1 ? route.length : index;
  }
  function ordered(entries) {
    return [...entries.values()].sort((a, b) => rank(a.fields[3]) - rank(b.fields[3]));
  }
  const brands = splitBrands.map(name => {
    const rows = ordered(byBrand.get(cleanBrand(name)));
    return { name, rows, total: rows.reduce((sum, row) => sum + row.quantity, 0) };
  });
  return { rows: ordered(items), brands, total, canSplit: brands.every(item => item.total) && brands.reduce((sum, item) => sum + item.total, 0) === total };
}
