import { emptyCellCandidate } from '../web-edition/operations.js';

const WORK = new Set(['office', 'warehouse2']);
const keyFor = (...parts) => JSON.stringify(parts);

export function replenishmentDecisions(model, scanner, evidence) {
  const details = new Map((scanner.details ?? []).map(row => [row.qr_code, row]));
  const hints = new Map((scanner.replenishment ?? []).map(row => [row.qr_code, row.data]));
  const skuByBarcode = new Map(model.assortment.rows.map(row => [row.barcode, row]));
  const assignments = new Map(model.assignments.rows.map(row => [row.qr, row]));
  const boxesByBarcode = new Map();
  for (const row of model.boxes.rows) {
    if (!boxesByBarcode.has(row.barcode)) boxesByBarcode.set(row.barcode, []);
    boxesByBarcode.get(row.barcode).push(row);
  }
  const eligible = scanner.boxes.filter(box => WORK.has(box.zone) && box.remaining === 0);
  return eligible.map(box => {
    const target = assignments.get(box.qr_code);
    const detail = details.get(box.qr_code);
    const historical = emptyCellCandidate(box, detail);
    const hasHistory = box.total_added > 0;
    const hint = hints.get(box.qr_code);
    const reserves = new Map((hint?.reserves ?? []).map(row => [row.qr_code, row.qty]));
    const matchingHint = historical.barcode && hint?.barcode === historical.barcode && reserves.size > 0;
    const scenario = !hasHistory ? 'C' : matchingHint ? 'A' : 'B';
    const barcode = hasHistory ? historical.barcode : target?.barcode;
    const sku = skuByBarcode.get(barcode);
    const blockers = [];
    if (!evidence.comparable) blockers.push('SOURCES_NOT_COMPARABLE');
    if (!model.assortment.complete || !model.boxes.complete || !model.assignments.complete) blockers.push('COVERAGE_UNVERIFIED');
    if (!target?.verified || target.barcode !== barcode || !target.capacity) blockers.push('TARGET_NOT_VERIFIED');
    if (box.is_mix === 1 || detail?.recount_active !== false) blockers.push('MIX_OR_RECOUNT');
    if (!sku || sku.withdrawal !== false) blockers.push('ASSORTMENT_UNKNOWN_OR_WITHDRAWAL');
    // A verified assignment is required for a never-used cell. Connection to WB
    // remains an independent fact and cannot be inferred from stock.
    if (scenario === 'C' && (sku?.fbs_connected !== true || model.assignments.rows.some(row =>
      row.verified && row.barcode === barcode && row.qr !== box.qr_code
      && scanner.boxes.some(cell => cell.qr_code === row.qr && WORK.has(cell.zone))))) {
      blockers.push('WB_CONNECTION_NOT_VERIFIED');
    }
    const targetBox = model.boxes.rows.find(row => row.box_id === target?.box_id && row.zone === box.zone
      && row.barcode === barcode && row.kind === 'MONO' && row.quantity === 0);
    if (!targetBox) blockers.push('TARGET_LOCATION_UNKNOWN');
    const sources = (boxesByBarcode.get(barcode) ?? []).filter(source => source.zone === 'reserve' && source.quantity > 0
      && source.kind === 'MONO' && source.box_id !== target?.box_id);
    const reserveByBox = new Map();
    for (const [qr, qty] of reserves) {
      const assignment = assignments.get(qr);
      const record = details.get(qr);
      if (assignment?.verified && assignment.barcode === barcode && record?.recount_active === false) {
        const observed = record.items.filter(item => item.barcode === barcode && item.status === 'stored').length;
        if (observed > 0 && !reserveByBox.has(assignment.box_id)) reserveByBox.set(assignment.box_id, { qr, qty: Math.min(qty, observed) });
        else if (reserveByBox.has(assignment.box_id)) reserveByBox.set(assignment.box_id, { qr, qty: 0 });
      }
    }
    const selected = scenario === 'A' ? sources.filter(source => reserveByBox.get(source.box_id)?.qty > 0) : sources;
    if (!selected.length) blockers.push('EXACT_SOURCE_NOT_FOUND');
    return {
      scenario, action: selected.length ? 'Проверить перемещение по адресу' : sku?.packing === true ? 'Проверить наличие на упаковке' : 'Найти адресованный короб', qr: box.qr_code, barcode, sku: sku?.sku ?? null, article: sku?.article ?? null,
      size: sku?.size ?? null, cause: historical.reason, target: targetBox?.box_id ?? null,
      targetAddress: targetBox?.address ?? null, blockers, evidence,
      candidates: selected.map(source => ({
        account: model.account, kind: 'FBS', source: source.box_id, address: source.address,
        target: targetBox?.box_id ?? null, targetAddress: targetBox?.address ?? null, barcode,
        limit: Math.min(source.quantity, target?.capacity ?? 0, scenario === 'A' ? reserveByBox.get(source.box_id).qty : Infinity),
        available: source.quantity, evidence, before: { targetRemaining: 0, targetCapacity: target?.capacity ?? null },
        sourceRows: [source.row, targetBox?.row ?? null], reference: keyFor(box.qr_code, source.box_id, barcode),
      })),
    };
  });
}

export function previewDemand(row, { days, currentWeight, maximum }) {
  const inputs = [row.currentOrders, row.previousOrders, row.currentBuyouts, row.previousBuyouts, row.available];
  if (!inputs.every(value => Number.isSafeInteger(value) && value >= 0)
    || row.currentBuyouts > row.currentOrders || row.previousBuyouts > row.previousOrders
    || !Number.isSafeInteger(days) || days < 1 || days > 90 || !Number.isFinite(currentWeight) || currentWeight < 0 || currentWeight > 1
    || !Number.isSafeInteger(maximum) || maximum < 0) return null;
  const total = row.currentOrders + row.previousOrders;
  if (!total) return null;
  const buyout = (row.currentBuyouts + row.previousBuyouts) / total;
  const dailyDemand = (row.currentOrders * currentWeight + row.previousOrders * (1 - currentWeight)) / 7 * buyout;
  const target = Math.min(maximum, Math.ceil(dailyDemand * days));
  return { buyout, dailyDemand, target, need: Math.max(0, target - row.available) };
}

export function pickWholeBoxes(boxRows, demand, { boxLimit, quantityLimit, allowMix = false, excluded = [] }) {
  const requested = new Map(Object.entries(demand));
  const pending = new Map(requested);
  const boxes = new Map();
  const skipped = [];
  if (!Number.isSafeInteger(boxLimit) || boxLimit < 1 || !Number.isSafeInteger(quantityLimit) || quantityLimit < 1
    || [...requested.values()].some(value => !Number.isSafeInteger(value) || value < 0)) throw new Error('INVALID_SUPPLY_LIMITS');
  const held = new Set(excluded);
  for (const row of boxRows) {
    if (!boxes.has(row.box_id)) boxes.set(row.box_id, []);
    boxes.get(row.box_id).push(row);
  }
  const selected = [];
  let units = 0;
  for (const [id, rows] of boxes) {
    const first = rows[0];
    const valid = first.zone === 'reserve' && ['MONO', 'MIX'].includes(first.kind)
      && (first.kind === 'MIX' ? allowMix : rows.length === 1)
      && rows.every(row => row.zone === first.zone && row.kind === first.kind && row.address === first.address
        && Number.isSafeInteger(row.quantity) && row.quantity > 0)
      && new Set(rows.map(row => row.barcode)).size === rows.length;
    const count = rows.reduce((sum, row) => sum + row.quantity, 0);
    const matches = rows.some(row => (pending.get(row.barcode) ?? 0) > 0);
    if (held.has(id) || !valid || !matches || selected.length >= boxLimit || units + count > quantityLimit) {
      skipped.push(id);
      continue;
    }
    units += count;
    const lines = rows.map(row => {
      const balance = pending.get(row.barcode) ?? 0;
      const used = Math.min(balance, row.quantity);
      pending.set(row.barcode, balance - used);
      return { barcode: row.barcode, quantity: row.quantity, excess: row.quantity - used, row: row.row };
    });
    selected.push({ boxId: id, address: first.address, kind: first.kind, pallet: first.pallet, boxCode: first.box_code, lines });
  }
  return { selected, units, skipped, pending: Object.fromEntries([...pending].filter(([, qty]) => qty > 0)) };
}
