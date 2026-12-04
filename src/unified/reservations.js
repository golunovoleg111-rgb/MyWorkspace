export const emptyPlan = () => ({ records: [], journal: [] });
const failure = code => { throw new Error(code); };
const units = count => Number.isSafeInteger(count) && count > 0;
const reference = value => typeof value === 'string' && value.trim().length > 0;
const boxKey = row => JSON.stringify([row.account, row.source]);
const allocationKey = row => JSON.stringify([row.account, row.source, row.barcode]);
const targetKey = row => JSON.stringify([row.account, row.target]);

function normalizeLine(row) {
  if (!reference(row?.source) || !reference(row.address) || !reference(row.account) || !reference(row.barcode)
    || !units(row.quantity) || !units(row.available) || row.quantity > row.available) failure('INVALID_PLAN_LINE');
  if (row.kind === 'FBS' ? !reference(row.target) || !reference(row.targetAddress) || row.source === row.target
    || !units(row.limit) || row.quantity > row.limit
    : row.kind !== 'FBO' || row.quantity !== row.available) failure('INVALID_PLAN_SCOPE');
  return structuredClone(row);
}

function checkStock(line, held) {
  const sameBoxes = held.filter(row => boxKey(row) === boxKey(line));
  if (sameBoxes.some(row => row.kind === 'FBO' || line.kind === 'FBO')) failure('PHYSICAL_BOX_ALREADY_RESERVED');
  const quantity = sameBoxes.filter(row => allocationKey(row) === allocationKey(line)).reduce((sum, row) => sum + row.quantity, 0);
  if (quantity + line.quantity > line.available) failure('RESERVE_ALREADY_ALLOCATED');
  if (line.kind === 'FBS' && held.some(row => row.kind === 'FBS' && targetKey(row) === targetKey(line))) {
    failure('DESTINATION_ALREADY_RESERVED');
  }
}

export function updatePlan(previous, { event, id, revision, actor, at, lines, source, check, note, observed }) {
  if (!reference(id) || !reference(actor) || !Number.isFinite(Date.parse(at))) failure('INVALID_PLAN_EVENT');
  const state = structuredClone(previous);
  const existing = state.records.find(item => item.id === id);
  if (event === 'DRAFT') {
    if (existing || !reference(source) || !lines?.length) failure('INVALID_DRAFT');
    const checked = lines.map(normalizeLine);
    if (new Set(checked.map(row => JSON.stringify([allocationKey(row), row.target]))).size !== checked.length
      || checked.some(row => row.account !== checked[0].account || row.kind !== checked[0].kind)) failure('MIXED_OR_DUPLICATE_DRAFT');
    state.records.push({ id, revision: 1, status: 'DRAFT', source, lines: checked });
  } else {
    if (!existing || revision !== existing.revision) failure('PLAN_REVISION_CONFLICT');
    if (event === 'FREEZE') {
      if (existing.status !== 'DRAFT' || check !== existing.source || !reference(note)) failure('SOURCE_RECHECK_REQUIRED');
      const held = state.records.filter(item => ['FROZEN', 'VERIFIED'].includes(item.status)).flatMap(item => item.lines);
      const uniqueTarget = new Set();
      const allocated = new Map();
      for (const line of existing.lines) {
        checkStock(line, held);
        if (line.kind === 'FBS') {
          const key = allocationKey(line);
          const target = targetKey(line);
          const total = (allocated.get(key) ?? 0) + line.quantity;
          if (total > line.available) failure('RESERVE_ALREADY_ALLOCATED');
          if (uniqueTarget.has(target)) failure('DESTINATION_ALREADY_RESERVED');
          allocated.set(key, total);
          uniqueTarget.add(target);
        }
      }
      existing.status = 'FROZEN';
    } else if (event === 'VERIFY') {
      if (existing.status !== 'FROZEN' || existing.lines[0].kind !== 'FBO' || !reference(note)
        || !Number.isSafeInteger(observed) || observed < 0) failure('INVALID_EXECUTION_EVIDENCE');
      const planned = existing.lines.reduce((sum, line) => sum + line.quantity, 0);
      existing.verification = { planned, observed, difference: observed - planned, actor, at, note };
      existing.status = 'VERIFIED';
    } else if (event === 'RELEASE') {
      if (!['DRAFT', 'FROZEN'].includes(existing.status) || !reference(note)) failure('RELEASE_REASON_REQUIRED');
      existing.status = 'RELEASED';
    } else failure('INVALID_PLAN_EVENT');
    existing.revision++;
  }
  state.journal.push({ event, id, actor, at, note: note ?? null });
  return state;
}

export function openPlanLedger(indexedDB = globalThis.indexedDB) {
  async function access(command) {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('MyWorkspace.Reservations', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('plans');
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = database.transaction('plans', command ? 'readwrite' : 'readonly');
        const store = tx.objectStore('plans');
        const request = store.get('state');
        let result;
        let failure;
        request.onsuccess = () => {
          try {
            const previous = request.result ?? emptyPlan();
            result = command ? updatePlan(previous, command) : previous;
            if (command) store.put(result, 'state');
          } catch (error) { failure = error; tx.abort(); }
        };
        tx.oncomplete = () => resolve(result);
        tx.onabort = () => reject(failure ?? tx.error ?? new Error('LEDGER_ABORTED'));
      });
    } finally { database.close(); }
  }
  return { read: () => access(), write: command => access(command) };
}
