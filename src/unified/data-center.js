const MAX_ROWS = 5000;
export const fields = Object.freeze({
  coverage: ['dataset', 'account', 'as_of', 'expected_rows', 'complete'],
  assortment: ['account', 'sku', 'barcode', 'article', 'size', 'packing', 'withdrawal', 'replenishment', 'new_order', 'fbs_connected'],
  boxes: ['account', 'box_id', 'address', 'zone', 'kind', 'barcode', 'quantity', 'note', 'color', 'pallet', 'box_code'],
  assignments: ['account', 'qr', 'box_id', 'barcode', 'capacity', 'verified'],
  history: ['account', 'as_of', 'metric', 'quantity'],
});
export const flagFields = [
  ['packing', 'Ожидают упаковки'], ['withdrawal', 'Вывод из оборота'],
  ['replenishment', 'Ожидают пополнения'], ['new_order', 'Новый заказ'],
];
export const dataCenterRanges = Object.entries(fields).map(([name, columns]) =>
  [name, `'${name}'!A1:${String.fromCharCode(64 + columns.length)}${MAX_ROWS + 2}`, MAX_ROWS + 2, columns.length]);

const plain = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const identifier = value => plain(value) && value.length <= 160 && !/[\x00-\x1f]/.test(value);
const barcode = value => typeof value === 'string' && /^\d{13}$/.test(value);
const quantity = value => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d{1,15}$/.test(value))) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
};
const bool = value => [true, 'TRUE'].includes(value) ? true : [false, 'FALSE'].includes(value) ? false : null;
const date = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)
  && Number.isFinite(Date.parse(value))
  && new Date(value).toISOString().replace('.000Z', 'Z') === value.replace('.000Z', 'Z');

function rowsFor(dataset, name) {
  const columns = fields[name];
  if (!dataset?.rows.length || !columns.every((key, index) => dataset.rows[0][index] === key)) {
    throw new Error('DATA_CENTER_HEADER_' + name.toUpperCase());
  }
  const faultRows = new Set(dataset.faults.map(item => item.row));
  return dataset.rows.slice(1).flatMap((values, index) => values.some(value => value !== null) ||
    faultRows.has(index + 2)
    ? [{ row: index + 2, ...Object.fromEntries(columns.map((key, field) => [key, values[field]])) }]
    : []);
}

export function normalizeDataCenter(datasets) {
  const accounts = new Set();
  const coverage = new Map();
  for (const row of rowsFor(datasets.coverage, 'coverage')) {
    if (!Object.hasOwn(fields, row.dataset) || row.dataset === 'coverage'
      || !identifier(row.account) || !date(row.as_of) || quantity(row.expected_rows) === null
      || bool(row.complete) === null || coverage.has(row.dataset)) throw new Error('DATA_CENTER_COVERAGE');
    accounts.add(row.account);
    coverage.set(row.dataset, { ...row, expected_rows: quantity(row.expected_rows), complete: bool(row.complete) });
  }
  if (accounts.size !== 1 || datasets.coverage.faults.length) throw new Error('DATA_CENTER_COVERAGE');
  const [account] = accounts;
  const output = {};
  const validate = {
    assortment(row) {
      if (![row.sku, row.article, row.size].every(identifier) || !barcode(row.barcode)) return null;
      return { ...row, fbs_connected: bool(row.fbs_connected), ...Object.fromEntries(flagFields.map(([key]) => [key, bool(row[key])])) };
    },
    boxes(row) {
      const units = quantity(row.quantity);
      if (![row.box_id, row.address, row.zone].every(identifier) || !['MONO', 'MIX'].includes(row.kind)
        || !barcode(row.barcode) || units === null) return null;
      if (![row.pallet, row.box_code].every(value => value === null || identifier(value))) return null;
      return { ...row, quantity: units };
    },
    assignments(row) {
      const capacity = quantity(row.capacity);
      if (![row.qr, row.box_id].every(identifier) || !barcode(row.barcode) || capacity === null || bool(row.verified) === null) return null;
      return { ...row, capacity, verified: bool(row.verified) };
    },
    history(row) {
      const units = quantity(row.quantity);
      if (!identifier(row.metric) || !date(row.as_of) || units === null) return null;
      return { ...row, quantity: units };
    },
  };
  const keys = {
    assortment: row => row.barcode,
    boxes: row => JSON.stringify([row.box_id, row.barcode]),
    assignments: row => row.qr,
    history: row => JSON.stringify([row.metric, row.as_of]),
  };
  for (const [name, parse] of Object.entries(validate)) {
    const source = datasets[name];
    const raw = rowsFor(source, name);
    const contract = coverage.get(name);
    if (!contract) throw new Error('DATA_CENTER_MISSING_COVERAGE');
    const seen = new Map();
    const conflicts = new Set();
    const issues = source.faults.map(fault => ({ row: fault.row, code: fault.code }));
    const failed = new Set(issues.map(issue => issue.row));
    for (const row of raw) {
      if (failed.has(row.row)) continue;
      const record = row.account === account ? parse(row) : null;
      if (!record || (name === 'history' && record.as_of > contract.as_of)) {
        issues.push({ row: row.row, code: 'INVALID_ROW' });
        continue;
      }
      const key = keys[name](record);
      if (seen.has(key)) {
        conflicts.add(key);
        issues.push({ row: row.row, code: 'DUPLICATE_KEY' });
      } else seen.set(key, record);
    }
    const rows = [...seen].filter(([key]) => !conflicts.has(key)).map(([, row]) => row);
    if (name === 'assortment' && rows.some(row => flagFields.some(([key]) => row[key] === null))) issues.push({ code: 'UNKNOWN_FLAGS' });
    if (name === 'boxes') {
      const boxes = new Map();
      for (const row of rows) {
        const previous = boxes.get(row.box_id);
        if (previous && (row.address !== previous.address || row.zone !== previous.zone || row.kind !== previous.kind || row.pallet !== previous.pallet || row.box_code !== previous.box_code || row.kind === 'MONO')) {
          issues.push({ row: row.row, code: 'AMBIGUOUS_PHYSICAL_BOX' });
        }
        boxes.set(row.box_id, row);
      }
    }
    if (!contract.complete || raw.length !== contract.expected_rows || raw.length > MAX_ROWS) issues.push({ code: 'COVERAGE_UNVERIFIED' });
    output[name] = { rows, complete: issues.length === 0, asOf: contract.as_of, issues };
  }
  return { account, ...output };
}
