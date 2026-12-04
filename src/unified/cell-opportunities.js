const WORKING_ZONES = new Set(['office', 'warehouse2']);
const scopeOrder = new Intl.Collator('ru', { numeric: true });

export function parseScannerAddress(value) {
  const match = /^(Л|П)-Р(\d{1,4})-([А-ЯЁ])-Я(\d{1,4})-П(\d{1,4})$/u.exec(value);
  return match && { side: match[1], row: Number(match[2]), section: match[3], level: Number(match[4]), slot: Number(match[5]) };
}

const sameRow = (a, b) => a.side === b.side && a.row === b.row;
const sameSection = (a, b) => sameRow(a, b) && a.section === b.section;
const sizeNumber = value => /^\d{1,4}$/.test(value) ? Number(value) : null;

function physicalDistance(candidate, reference, size) {
  const a = candidate.address;
  const b = reference.address;
  const neighborSize = sizeNumber(reference.product.size);
  return [
    candidate.cell.zone === reference.cell.zone ? 0 : 1,
    sameRow(a, b) ? 0 : 1,
    sameSection(a, b) ? 0 : 1,
    sameSection(a, b) && a.level === b.level ? 0 : 1,
    size === null || neighborSize === null ? Infinity : Math.abs(size - neighborSize),
    a.side === b.side ? 0 : 1,
    Math.abs(a.row - b.row),
    Math.abs(a.level - b.level),
    Math.abs(a.slot - b.slot),
  ];
}

function compareScores(a, b) {
  for (const [index, value] of a.entries()) {
    if (value !== b[index]) return value < b[index] ? -1 : 1;
  }
  return 0;
}

export function cellOpportunities(model, scanner, activeLines) {
  if (![model.assortment, model.boxes, model.assignments].every(dataset => dataset.complete)) return [];

  const catalog = new Map(model.assortment.rows.map(row => [row.barcode, row]));
  const assignments = new Map(model.assignments.rows.map(row => [row.qr, row]));
  const details = new Map(scanner.details.map(row => [row.qr_code, row]));
  const physicalBoxes = new Map();
  for (const row of model.boxes.rows) {
    if (!physicalBoxes.has(row.box_id)) physicalBoxes.set(row.box_id, []);
    physicalBoxes.get(row.box_id).push(row);
  }

  const held = activeLines.filter(row => row.account === model.account);
  const heldTargets = new Set(held.filter(row => row.kind === 'FBS' && row.target).map(row => row.target));
  const heldBoxes = new Set(held.filter(row => row.kind === 'FBO').map(row => row.source));
  const allocated = new Map();
  for (const line of held.filter(row => row.kind === 'FBS')) {
    const key = JSON.stringify([line.source, line.barcode]);
    allocated.set(key, (allocated.get(key) ?? 0) + line.quantity);
  }
  const sources = new Map();
  for (const row of model.boxes.rows) {
    if (row.zone !== 'reserve' || row.kind !== 'MONO' || heldBoxes.has(row.box_id)) continue;
    const available = row.quantity - (allocated.get(JSON.stringify([row.box_id, row.barcode])) ?? 0);
    if (available < 1) continue;
    if (!sources.has(row.barcode)) sources.set(row.barcode, []);
    sources.get(row.barcode).push({ boxId: row.box_id, address: row.address, available });
  }

  const addressCounts = new Map();
  for (const cell of scanner.boxes) {
    const key = JSON.stringify([cell.zone, cell.label]);
    addressCounts.set(key, (addressCounts.get(key) ?? 0) + 1);
  }
  const present = new Set();
  const neighbors = new Map();
  const vacant = [];
  for (const cell of scanner.boxes) {
    if (!WORKING_ZONES.has(cell.zone)) continue;
    const detail = details.get(cell.qr_code);
    const address = parseScannerAddress(cell.label);
    const assignment = assignments.get(cell.qr_code);
    for (const item of detail?.items ?? []) if (item.status === 'stored') present.add(item.barcode);
    if (cell.is_mix !== 0 || !address || detail?.recount_active === true
      || addressCounts.get(JSON.stringify([cell.zone, cell.label])) !== 1) continue;

    if (cell.remaining > 0) {
      const barcodes = new Set(detail?.items?.filter(item => item.status === 'stored').map(item => item.barcode));
      if (barcodes.size !== 1) continue;
      const product = catalog.get([...barcodes][0]);
      if (!product) continue;
      if (!neighbors.has(product.article)) neighbors.set(product.article, []);
      neighbors.get(product.article).push({ cell, address, product });
    } else if (!heldTargets.has(assignment?.box_id)) {
      const matching = physicalBoxes.get(assignment?.box_id);
      const physical = matching?.length === 1 && matching[0];
      if (assignment && (!assignment.verified || physical?.kind !== 'MONO' || physical.zone !== cell.zone
          || physical.quantity !== 0 || physical.address !== cell.label || physical.barcode !== assignment.barcode)) continue;
      if (!assignment && cell.total_added !== 0) continue;
      vacant.push({ cell, address, assignment, boxId: physical?.box_id ?? null });
    }
  }

  const activeProducts = model.assortment.rows.filter(row => row.withdrawal === false && !present.has(row.barcode) && sources.has(row.barcode))
    .sort((a, b) => scopeOrder.compare(a.article, b.article) || scopeOrder.compare(a.size, b.size) || a.barcode.localeCompare(b.barcode));
  const used = new Set();
  const proposals = [];
  for (const product of activeProducts) {
    const size = sizeNumber(product.size);
    const references = neighbors.get(product.article) ?? [];
    const candidates = [];
    for (const candidate of vacant) {
      if (used.has(candidate.cell.qr_code) || (candidate.assignment && candidate.assignment.barcode !== product.barcode)) continue;
      const prior = candidate.assignment?.verified === true && candidate.assignment.capacity > 0;
      if (!prior && !references.length) continue;
      let nearest = null;
      let distance = [];
      for (const reference of references) {
        const score = physicalDistance(candidate, reference, size);
        if (!nearest || compareScores(score, distance) < 0
          || (compareScores(score, distance) === 0 && reference.cell.qr_code < nearest.cell.qr_code)) {
          nearest = reference;
          distance = score;
        }
      }
      candidates.push({ ...candidate, prior, nearest, distance });
    }
    const match = candidates.sort((a, b) => Number(b.prior) - Number(a.prior)
      || compareScores(a.distance, b.distance) || a.cell.qr_code.localeCompare(b.cell.qr_code))[0];
    if (match) used.add(match.cell.qr_code);
    proposals.push({
      barcode: product.barcode, article: product.article, size: product.size,
      qr: match?.cell.qr_code ?? null, address: match?.cell.label ?? null, boxId: match?.boxId ?? null,
      neighbor: match?.nearest?.cell.label ?? null, neighborSize: match?.nearest?.product.size ?? null,
      reason: match?.prior ? 'ASSIGNMENT' : match ? 'NEIGHBOR' : 'REVIEW',
      capacity: match?.assignment?.capacity ?? null,
      sources: sources.get(product.barcode),
    });
  }
  return proposals;
}
