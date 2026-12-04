import { read } from '@e965/xlsx';
import { groupPickingRows } from './picking-sheet.js';

export function groupLegacyPickingSheet(bytes, route) {
  if (bytes.length > 30_000_000 || bytes[0] !== 0xd0 || bytes[1] !== 0xcf
    || bytes[2] !== 0x11 || bytes[3] !== 0xe0) throw new Error('Ожидается книга XLS в формате OLE2, до 30 МБ.');
  const source = read(bytes, { type: 'array', cellFormula: true, cellText: true, bookVBA: false, sheetRows: 30001 });
  if (source.SheetNames.length > 32) throw new Error('Превышен лимит листов XLS.');
  const sheets = source.SheetNames.map(name => {
    const sheet = source.Sheets[name];
    const rows = new Map();
    for (const [address, cell] of Object.entries(sheet)) {
      const match = /^([A-G])([1-9]\d{0,5})$/.exec(address);
      if (!match) continue;
      const number = Number(match[2]);
      if (number > 30000) throw new Error('Превышен лимит строк XLS.');
      if (!rows.has(number)) rows.set(number, new Map());
      rows.get(number).set(match[1], { type: cell.t, formula: Boolean(cell.f), value: String(cell.w ?? cell.v ?? '') });
    }
    return { rows };
  });
  return groupPickingRows(sheets, route);
}
