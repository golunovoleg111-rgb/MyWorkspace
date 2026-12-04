import { readXlsxWorkbook } from '../product-catalog/xlsx.js';
import { text } from '../product-catalog/xlsx-values.js';
import { FBO_HEADERS, ORDER_HEADERS } from '../web-edition/wb-reports.js';

const profiles = [
  ['FBS_ZONE_STOCK', ['Баркод', 'Количество']],
  ['WB_FBS_STOCK', ['Баркод', 'Количество', 'Предмет', 'Бренд', 'Наименование', 'Размер', 'Артикул продавца']],
  ['PRODUCT_CATALOG', ['Бренд', 'Предмет', 'Код размера (chrt_id)', 'Артикул продавца', 'Артикул WB', 'Размер', 'Баркод']],
  ['WB_FBO_STOCK', FBO_HEADERS],
  ['WB_FBS_ORDERS', ORDER_HEADERS],
];
export const sourceTitles = {
  FBS_INVENTORY: 'Снимок ячеек Scanner', PRODUCT_CATALOG: 'Номенклатура',
  FBS_ZONE_STOCK: 'Рабочий остаток Scanner', WB_FBS_STOCK: 'Заявленный остаток WB FBS',
  WB_FBO_STOCK: 'Остатки WB FBO', WB_FBS_ORDERS: 'Задания WB FBS',
};

export async function detectSourceFile(file) {
  if (file.size > 32 * 1024 * 1024) throw new Error('Файл превышает 32 МиБ.');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    try {
      const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      return data && Array.isArray(data.boxes) && Object.hasOwn(data, 'version') ? 'FBS_INVENTORY' : null;
    } catch { return null; }
  }
  const matches = new Set();
  for (const sheet of readXlsxWorkbook(bytes)) {
    const headers = [...(sheet.rows.get(1)?.values() ?? [])].map(text).filter(Boolean);
    for (const [type, required] of profiles) {
      if ((type !== 'FBS_ZONE_STOCK' || headers.length === required.length) && required.every(title => headers.includes(title))) matches.add(type);
    }
  }
  return matches.size === 1 ? [...matches][0] : null;
}
