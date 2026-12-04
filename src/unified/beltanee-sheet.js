import { sha256 } from '../web-edition/run-storage.js';

export const beltaneeRanges = [
  ['overview', "'Обзор'!A1:L35", 35, 12],
  ['catalog', "'Сводная'!A2:Y5002", 5001, 25],
  ['sizes', "'Размерные сетки'!A4:AD5004", 5001, 30],
  ['history', "'История показателей'!A3:N5003", 5001, 14],
];
const sheetError = /^#(?:N\/A|REF!|VALUE!|DIV\/0!|NAME\?|NUM!|NULL!|ERROR!|SPILL!|CALC!)$/;

export function createBeltaneeSession(now = () => new Date()) {
  let snapshot = null;
  let revision = 0;
  let status = 'NOT_CONFIGURED';
  let failure = null;
  return {
    get current() { return { snapshot, status, failure }; },
    clear() {
      revision++;
      snapshot = null;
      status = 'NOT_CONFIGURED';
      failure = null;
    },
    async refresh(reader, resource) {
      const current = ++revision;
      status = 'READING';
      failure = null;
      try {
        const payload = await reader.readSheets(resource, beltaneeRanges.map(([, range]) => range));
        if (payload.spreadsheetId !== resource || payload.valueRanges?.length !== beltaneeRanges.length) {
          throw new Error('GOOGLE_PROFILE_INCOMPLETE');
        }
        const datasets = {};
        for (const [index, [name, range, maxRows, width]] of beltaneeRanges.entries()) {
          const result = payload.valueRanges[index];
          const normalizeRange = value => String(value ?? '').replaceAll("'", '');
          if (!result || normalizeRange(result.range) !== normalizeRange(range)
            || (result.majorDimension && result.majorDimension !== 'ROWS')
            || !Array.isArray(result.values) || !result.values.length || result.values.length > maxRows) {
            throw new Error('GOOGLE_PROFILE_INCOMPLETE');
          }
          const faults = [];
          const rows = result.values.map((row, rowIndex) => {
            if (!Array.isArray(row) || row.length > width) throw new Error('GOOGLE_PROFILE_SCHEMA');
            return Array.from({ length: width }, (_, column) => {
              const value = row[column];
              if (value == null || value === '') return null;
              if (typeof value === 'string' && sheetError.test(value)) {
                faults.push({ row: rowIndex + Number(range.match(/![A-Z]+(\d+)/)[1]), column: column + 1, code: value });
                return null;
              }
              if (['string', 'number', 'boolean'].includes(typeof value)) return value;
              throw new Error('GOOGLE_PROFILE_SCHEMA');
            });
          });
          datasets[name] = { range, rows, faults };
        }
        const bytes = new TextEncoder().encode(JSON.stringify(datasets));
        const fingerprint = await sha256(bytes);
        if (revision !== current) return this.current;
        snapshot = { fingerprint, revision: current, readAt: now().toISOString(), observedAt: null, datasets };
        status = Object.values(datasets).some(item => item.faults.length) ? 'PARTIAL' : 'READ';
      } catch (error) {
        if (revision !== current) return this.current;
        status = snapshot ? 'STALE' : 'UNAVAILABLE';
        failure = error.message;
      }
      return this.current;
    },
  };
}

export const beltaneeSession = createBeltaneeSession();
