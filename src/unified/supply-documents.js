import { strToU8, zipSync } from 'fflate';

const sheetNamespace = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const relationNamespace = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
const escape = value => String(value ?? '').replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char]);

function frozenLines(record) {
  if (!['FROZEN', 'VERIFIED'].includes(record?.status) || !record.lines?.length || record.lines.some(row => row.kind !== 'FBO')) {
    throw new Error('Для документов нужен действующий замороженный состав FBO.');
  }
  return record.lines;
}

export function draftWorkbook(record, mode = 'assembly') {
  const planned = frozenLines(record);
  const marker = ['NOT_FOR_WB', record.id, record.source];
  let lines;
  if (mode === 'template') {
    const totals = new Map();
    for (const row of planned) totals.set(row.barcode, (totals.get(row.barcode) ?? 0) + row.quantity);
    lines = [marker, ['Баркод товара', 'Количество'], ...totals];
  } else if (mode === 'shk') {
    const codes = new Map();
    for (const row of planned) {
      if (!row.boxCode || (codes.has(row.boxCode) && codes.get(row.boxCode) !== row.source)) {
        throw new Error('Для файла ШК нужна уникальная подтверждённая маркировка каждого короба.');
      }
      codes.set(row.boxCode, row.source);
    }
    lines = [marker, ['Баркод товара', 'Количество', 'ШК короба'],
      ...planned.map(row => [row.barcode, row.quantity, row.boxCode])];
  } else {
    lines = [marker, ['BOX_ID', 'Адрес', 'Тип', 'Баркод', 'Количество', 'Сверх потребности', 'Строка источника', 'Палета', 'ШК короба'],
      ...planned.map(line => [line.source, line.address, line.boxKind, line.barcode, line.quantity, line.excess, line.sourceRow, line.pallet, line.boxCode])];
  }
  const rows = lines.map((row, index) => {
    const rowNumber = index + 1;
    const cells = row.map((value, col) => {
      const address = String.fromCharCode(65 + col) + rowNumber;
      return typeof value === 'number' ? `<c r="${address}"><v>${value}</v></c>` :
        `<c r="${address}" t="inlineStr"><is><t xml:space="preserve">${escape(value)}</t></is></c>`;
    }).join('');
    return `<row r="${rowNumber}">${cells}</row>`;
  }).join('');
  const files = {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="${mime}sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="${mime}worksheet+xml"/></Types>`,
    '_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationNamespace}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `<workbook xmlns="${sheetNamespace}" xmlns:r="${relationNamespace}"><sheets><sheet name="NOT_FOR_WB" sheetId="1" r:id="rId1"/></sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${relationNamespace}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${sheetNamespace}"><sheetData>${rows}</sheetData></worksheet>`,
  };
  return zipSync(Object.fromEntries(Object.entries(files).map(([path, value]) => [path, strToU8(value)])), {
    mtime: new Date('2025-01-01T00:00:00Z'),
  });
}


export function palletPrint(record) {
  const lines = frozenLines(record);
  const pallets = new Map();
  for (const row of lines) {
    if (!row.pallet) throw new Error('В замороженном составе нет подтверждённой палеты для всех коробов.');
    if (!pallets.has(row.pallet)) pallets.set(row.pallet, []);
    pallets.get(row.pallet).push(row);
  }
  const pages = [...pallets].map(([pallet, rows]) => {
    const count = new Set(rows.map(row => row.source)).size;
    const units = rows.reduce((sum, row) => sum + row.quantity, 0);
    return `<article><h1>Палета ${escape(pallet)}</h1><p>NOT_FOR_WB · ${escape(record.id)}</p>
      <p>Коробов: ${count}. Изделий: ${units}.</p>
      <table><thead><tr><th>BOX_ID</th><th>Адрес</th><th>Баркод товара</th><th>Количество</th></tr></thead><tbody>
      ${rows.map(row => `<tr><td>${escape(row.source)}</td><td>${escape(row.address)}</td><td>${escape(row.barcode)}</td><td>${row.quantity}</td></tr>`).join('')}
      </tbody></table></article>`;
  }).join('');
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><title>NOT_FOR_WB</title>
    <style>@page{size:A4;margin:14mm}body{font:14px system-ui}article+article{break-before:page}
    td,th{border-bottom:1px solid #888;padding:6px;text-align:left}table{width:100%;border-collapse:collapse}</style>${pages}</html>`;
}
