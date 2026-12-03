import { zipSync, strToU8 } from 'fflate';

export const headings = [
  'Бренд', 'Предмет', 'Код размера (chrt_id)', 'Артикул продавца', 'Артикул WB',
  'Размер', 'Баркод', 'Объем, л.', 'Состав',
];

export function product(index = 1) {
  return [
    { type: 'str', value: 'Синтетический бренд' },
    { type: 's', value: 'Тестовое изделие' },
    { type: 'n', value: String(98000 + index) },
    { type: 'inlineStr', value: 'TEST-' + index },
    { type: 'n', value: String(99000 + index) },
    { type: 'str', value: '42 / рост 164' },
    { type: 'str', value: String(index).padStart(13, '0') },
    { type: 'n', value: '1.5' },
    { type: 'str', value: 'Тестовый состав' },
  ];
}

const escape = value => String(value).replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
})[char]);

export function workbook(sheets = [{ name: 'Синтетика', rows: [headings, product()] }]) {
  const shared = [];
  const xmlns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rels = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const entries = {
    '[Content_Types].xml': '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>',
    'xl/workbook.xml': `<workbook xmlns="${xmlns}" xmlns:r="${rels}"><sheets>${sheets.map((sheet, i) => `<sheet name="${escape(sheet.name)}" sheetId="${i+1}" r:id="rId${i+1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((sheet, i) => `<Relationship Id="rId${i+1}" Type="${rels}/worksheet" Target="worksheets/sheet${i+1}.xml"/>`).join('')}</Relationships>`,
  };
  sheets.forEach(({ rows }, index) => {
    const data = rows.map((row, i) => {
      if (!row) return '';
      const cells = row.map((field, j) => {
        if (field == null) return '';
        const item = typeof field === 'string' ? { type: 'inlineStr', value: field } : field;
        const { type, value, formula } = item;
        let contents;
        if (type === 's') {
          contents = `<v>${shared.length}</v>`;
          shared.push(value);
        } else if (type === 'inlineStr') {
          contents = `<is><t xml:space="preserve">${escape(value)}</t></is>`;
        } else {
          contents = `<v>${escape(value)}</v>`;
        }
        return `<c r="${String.fromCharCode(65+j)}${i+1}" t="${type}">${formula ? `<f>${escape(formula)}</f>` : ''}${contents}</c>`;
      }).join('');
      return `<row r="${i+1}">${cells}</row>`;
    }).join('');
    entries[`xl/worksheets/sheet${index+1}.xml`] = `<worksheet xmlns="${xmlns}"><sheetData>${data}</sheetData></worksheet>`;
  });
  entries['xl/sharedStrings.xml'] = `<sst xmlns="${xmlns}">${shared.map(value => `<si><t>${escape(value)}</t></si>`).join('')}</sst>`;
  return zipSync(Object.fromEntries(Object.entries(entries).map(([name,value]) => [name, strToU8(value)])));
}
