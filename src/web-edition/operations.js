import { matchOrder } from './wb-reports.js';

const plus = (a, b) => BigInt(a) + BigInt(b);
const mapRows = (snapshot, field) => new Map((snapshot?.rows ?? []).map(row => [row.barcode, { ...row, qty: BigInt(row[field]) }]));
const WORK_ZONES = ['office', 'warehouse2'];
const MINUTE_MS = 60_000;

function iso(value) {
  return typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
}

function clockComparable(observed, keys, maxSkewMinutes) {
  const values = keys.map(key => iso(observed[key]));
  return values.every(Number.isFinite) && Number.isFinite(maxSkewMinutes) && maxSkewMinutes > 0
    && Math.max(...values) - Math.min(...values) <= maxSkewMinutes * 60000;
}

function validZones(inputs) {
  const a = inputs.office;
  const b = inputs.warehouse2;
  return Boolean(a && b && a !== b && a.scope?.zone === 'office' && b.scope?.zone === 'warehouse2'
    && !(a.source_hash && a.source_hash === b.source_hash));
}

export function workPoolQuality(inputs, confirmation = {}) {
  const comparable = validZones(inputs)
    && confirmation.sameAccount === true && confirmation.disjoint === true && confirmation.cutoffStable === true
    && clockComparable(confirmation.observed ?? {}, WORK_ZONES, confirmation.maxSkewMinutes);
  const allowMissingZero = comparable && confirmation.coverage === true && confirmation.missingMeansZero === true;
  return { comparable, allowMissingZero };
}

function itemTime(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!match) return null;
  const calendar = new Date(match[1] + 'T00:00:00Z');
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== match[1]) return null;
  const instant = Date.parse(`${match[1]}T${match[2]}${match[3] ?? ''}${match[4] ?? 'Z'}`);
  if (!Number.isFinite(instant) || match[2].startsWith('24:')) return null;
  return { instant, kind: match[4] ? 'offset' : 'civil' };
}

export function emptyCellCandidate(box, detail) {
  const unknown = reason => ({ barcode: null, reason, lastAddedAt: null });
  if (box.remaining !== 0 || !box.total_added) return unknown('NO_EMPTY_HISTORY');
  if (box.is_mix === 1 || detail?.recount_active !== false) return unknown('MIX_OR_RECOUNT_UNKNOWN');
  if (!detail.items?.length) return unknown('MISSING_HISTORY');
  const events = [];
  for (const item of detail.items) {
    const added = itemTime(item.added_at);
    const removed = itemTime(item.removed_at);
    if (!added || !removed || added.kind !== removed.kind || removed.instant <= added.instant || item.status !== 'picked') {
      return unknown('UNORDERED_HISTORY');
    }
    events.push({ ...added, barcode: item.barcode, raw: item.added_at, qty: 1 }, { ...removed, qty: -1 });
  }
  if (new Set(events.map(event => event.kind)).size !== 1) return unknown('MIXED_TIME_BASES');
  events.sort((a, b) => a.instant - b.instant);
  let balance = 0;
  let episode = [];
  let previous;
  for (const event of events) {
    if (previous === event.instant || balance + event.qty < 0) return unknown('UNORDERED_HISTORY');
    if (!balance) episode = [];
    if (event.qty === 1) episode.push(event);
    balance += event.qty;
    previous = event.instant;
  }
  const last = episode.at(-1);
  if (balance || !last || !/^\d{13}$/.test(last.barcode) || new Set(episode.map(event => event.barcode)).size !== 1) {
    return unknown('MIX_OR_UNKNOWN_BARCODE');
  }
  return { barcode: last.barcode, reason: 'LAST_EMPTY_EPISODE', lastAddedAt: last.raw };
}

export function makeReconciliation(inputs, { pool = {}, critical = 5, legacyFbs = 10, legacyFbo = 7, withdrawal = {} } = {}) {
  const { comparable, allowMissingZero } = workPoolQuality(inputs, pool);
  const office = mapRows(inputs.office, 'qty');
  const warehouse = mapRows(inputs.warehouse2, 'qty');
  const wb = mapRows(inputs.wb, 'reported_qty');
  const fbo = new Map((inputs.fbo?.rows ?? []).map(row => [row.barcode, row]));
  const scanner = new Map();
  const reserve = new Map();
  const cells = [];
  const matches = [];
  const demand = new Map();
  for (const order of inputs.orders?.rows ?? []) {
    const matched = matchOrder(order, inputs.catalog);
    matches.push({ row: order.row, status: matched.status, barcode: matched.barcode, orderStatus: order.status_raw });
    if (matched.barcode && order.status_raw === 'Новое' && order.scanned_at === null) {
      demand.set(matched.barcode, (demand.get(matched.barcode) ?? 0n) + 1n);
    }
  }

  const evidence = new Map((inputs.scanner?.details ?? []).map(detail => [detail.qr_code, detail]));
  const rawBox = new Map((inputs.scanner?.boxes ?? []).map(box => [box.qr_code, box]));
  const unknownCodes = new Map();
  for (const box of rawBox.values()) {
    const detail = evidence.get(box.qr_code);
    const stored = new Set();
    for (const item of detail?.items ?? []) {
      if (item.status !== 'stored') continue;
      stored.add(item.barcode);
      if (!/^\d{13}$/.test(item.barcode)) {
        unknownCodes.set(item.barcode, (unknownCodes.get(item.barcode) ?? 0n) + 1n);
        continue;
      }
      const target = box.zone === 'reserve' ? reserve : scanner;
      if (!target.has(item.barcode)) target.set(item.barcode, []);
      const records = target.get(item.barcode);
      const last = records.at(-1);
      if (last?.qr === box.qr_code) last.qty++;
      else records.push({ qr: box.qr_code, zone: box.zone, qty: 1 });
    }
    cells.push({
      qr: box.qr_code, zone: box.zone, remaining: String(box.remaining),
      state: box.remaining > 0 ? 'FILLED' : box.total_added > 0 ? 'EMPTY_WITH_HISTORY' : 'EMPTY_NO_RECORDED_HISTORY',
      mix: box.is_mix === 1 || stored.size > 1, mixDeclared: box.is_mix === 1, mixObserved: stored.size > 1,
      recount: detail?.recount_active ?? null, candidate: emptyCellCandidate(box, detail),
    });
  }
  const candidates = [];
  for (const hint of inputs.scanner?.replenishment ?? []) {
    if (withdrawal[hint.data.barcode]?.state === 'WITHDRAWAL' || evidence.get(hint.qr_code)?.recount_active !== false) continue;
    for (const available of hint.data.reserves ?? []) {
      const actual = reserve.get(hint.data.barcode)?.find(record => record.qr === available.qr_code);
      if (!actual) continue;
      candidates.push({
        target: hint.qr_code, source: available.qr_code, barcode: hint.data.barcode,
        reported: available.qty, actual: actual.qty, discrepancy: actual.qty !== available.qty,
        withdrawal: withdrawal[hint.data.barcode]?.state ?? 'UNKNOWN',
      });
    }
  }
  const keys = new Set([...office.keys(), ...warehouse.keys(), ...wb.keys(), ...fbo.keys(),
    ...scanner.keys(), ...reserve.keys(), ...demand.keys(), ...(inputs.catalog?.indexes.barcodes.keys() ?? [])]);
  const scannerZones = new Set([...rawBox.values()].map(box => box.zone));
  const rows = [...keys].sort().map(barcode => {
    const a = office.get(barcode);
    const b = warehouse.get(barcode);
    const reported = wb.get(barcode);
    const work = comparable && (allowMissingZero || (a && b)) ? plus(a?.qty ?? 0n, b?.qty ?? 0n) : null;
    const workQuality = work === null ? 'UNKNOWN' : a && b ? 'OBSERVED' : 'INFERRED_COMPLETE_COVERAGE';
    const sku = inputs.catalog?.indexes.barcodes.get(barcode);
    const records = scanner.get(barcode) ?? [];
    const storage = reserve.get(barcode) ?? [];
    const issues = [];
    const declared = fbo.get(barcode);
    if (!sku) issues.push('UNMAPPED');
    if (sku && declared && ['seller_article', 'nm_id', 'size_raw'].some(field => sku[field] !== declared[field])) {
      issues.push('FBO_IDENTITY_CONFLICT');
    }
    if (reported?.qty > 0n && work === 0n && (a || b)) issues.push('WB_POSITIVE_WORK_ZERO');
    if (sku && reported && ['seller_article', 'size_raw'].some(field => reported[field] && reported[field] !== sku[field])) {
      issues.push('WB_FBS_IDENTITY_CONFLICT');
    }
    if (reported?.qty > 0n && !a && !b) issues.push('WB_POSITIVE_WORK_ABSENT');
    if (work > 0n && (!reported || reported.qty === 0n)) issues.push(reported ? 'WORK_POSITIVE_WB_ZERO' : 'WORK_POSITIVE_WB_ABSENT');
    if (demand.has(barcode) && work === null) issues.push('ORDER_WORK_UNKNOWN');
    if (demand.get(barcode) > work && work !== null) issues.push('ORDER_OVER_WORK');
    const zoneComparison = {};
    for (const [zone, entry] of [['office', a], ['warehouse2', b]]) {
      const known = records.filter(record => record.zone === zone);
      const json = known.length ? known.reduce((sum, record) => sum + BigInt(record.qty), 0n) : null;
      const excelSelected = inputs[zone];
      const difference = !excelSelected || !scannerZones.has(zone) ? 'SOURCE_UNKNOWN'
        : entry && json !== null ? entry.qty === json ? 'MATCH' : 'QUANTITY_DIFF'
          : entry ? 'XLSX_ONLY' : json !== null ? 'JSON_ONLY' : 'BOTH_ABSENT';
      if (['QUANTITY_DIFF', 'XLSX_ONLY', 'JSON_ONLY'].includes(difference)) {
        issues.push(zone.toUpperCase() + '_' + difference);
      }
      zoneComparison[zone] = { json, excel: entry?.qty ?? null, difference,
        jsonAt: inputs.scanner?.finished_at ?? null, excelAt: pool.observed?.[zone] ?? excelSelected?.as_of ?? null };
    }
    return {
      barcode, article: sku?.seller_article ?? null, size: sku?.size_raw ?? null,
      office: a?.qty ?? null, warehouse: b?.qty ?? null, work, workQuality, zoneComparison, wb: reported?.qty ?? null,
      scanner: records, reserve: storage, fbo: declared ?? null, order: demand.get(barcode) ?? null, issues,
      thresholds: [
        work === null ? '—' : work > BigInt(legacyFbs) ? 'выше FBS' : 'в пределах FBS',
        declared?.fbo_total_qty == null ? '—' : BigInt(declared.fbo_total_qty) >= BigInt(legacyFbo) ? 'достигнут FBO' : 'ниже FBO',
      ].join(' / '),
      condition: work === null ? 'UNKNOWN' : work === 0n ? 'ZERO' : work <= BigInt(critical) ? 'CRITICAL' : 'POSITIVE',
      evidence: { office: a?.row ?? null, warehouse: b?.row ?? null, wb: reported?.row ?? null },
    };
  });
  const catalogSkus = inputs.catalog ? [...inputs.catalog.indexes.skus.values()] : [];
  const byBarcode = new Map(rows.map(row => [row.barcode, row]));
  const grids = catalogSkus.map(sku => {
    const evidence = sku.barcodes.map(barcode => byBarcode.get(barcode)).filter(Boolean);
    const separated = get => evidence.map(row => get(row) ?? '—').join(' / ');
    return {
      article: sku.seller_article, size: sku.size_raw, barcodes: [...sku.barcodes],
      work: separated(row => row.work), wb: separated(row => row.wb), stock: separated(row => row.fbo?.all_warehouses_qty),
      reserve: separated(row => row.reserve.length ? row.reserve.map(cell => cell.qty).join('+') : null),
      transitCustomer: separated(row => row.fbo?.transit_customer), transitReturn: separated(row => row.fbo?.transit_return),
      tracked: separated(row => row.fbo?.fbo_total_qty), order: separated(row => row.order),
      quality: 'CATALOG_COVERAGE_UNCONFIRMED',
    };
  });
  const pools = new Map();
  for (const candidate of candidates) pools.set(JSON.stringify([candidate.source, candidate.barcode]), candidate.actual);
  return { rows, matches, cells, candidates, grids, unknownCodes, fboSummary: inputs.fbo?.summary ?? null, comparable, allowMissingZero,
    uniqueCandidateReserve: [...pools.values()].reduce((sum, value) => sum + BigInt(value), 0n) };
}

export function evening(inputs, confirmation = {}, now = Date.now()) {
  const checks = new Set();
  for (const key of ['office', 'warehouse2', 'orders', 'catalog', 'wb']) {
    if (!inputs[key]) checks.add('MISSING_' + key.toUpperCase());
  }
  if (inputs.office && (inputs.office.scope?.zone !== 'office' || inputs.office === inputs.warehouse2)) checks.add('ZONE_MISMATCH');
  if (inputs.warehouse2 && inputs.warehouse2.scope?.zone !== 'warehouse2') checks.add('ZONE_MISMATCH');
  for (const key of ['morning', 'sorting', 'coverage', 'missingMeansZero', 'disjoint', 'sameAccount', 'noPending', 'cutoffStable', 'catalog', 'zeros']) {
    if (confirmation[key] !== true) checks.add('CONFIRM_' + key.toUpperCase());
  }
  const scope = typeof confirmation.scope === 'string' ? confirmation.scope.trim() : '';
  const scopes = confirmation.sourceScopes ?? {};
  if (!scope || ['office', 'warehouse2', 'orders', 'catalog', 'wb'].some(key => scopes[key]?.trim() !== scope)) {
    checks.add('SCOPE_UNCONFIRMED');
  }
  if (inputs.orders && (!confirmation.sellerWarehouse || inputs.orders.rows.some(order => order.seller_warehouse !== confirmation.sellerWarehouse))) {
    checks.add('WAREHOUSE_UNCONFIRMED');
  }
  const observed = confirmation.observed ?? {};
  const currentSources = ['office', 'warehouse2', 'orders', 'wb'];
  const times = currentSources.map(key => iso(observed[key]));
  const maxSkew = confirmation.maxSkewMinutes;
  const maxAge = confirmation.maxAgeMinutes;
  if (!clockComparable(observed, currentSources, maxSkew) || !Number.isFinite(maxAge) || !(maxAge > 0)
    || now - Math.min(...times) > maxAge * MINUTE_MS || Math.max(...times) > now
    || times[2] < Math.max(times[0], times[1])) checks.add('CUTOFF_UNCONFIRMED_OR_STALE');
  if (!confirmation.templateHash || !/^[a-f0-9]{64}$/.test(confirmation.templateHash)
    || confirmation.approvedTemplate !== true || !['patch', 'replace'].includes(confirmation.mode)) checks.add('WB_TEMPLATE_OR_MODE');
  if (!confirmation.actor?.trim() || !confirmation.reason?.trim()) checks.add('ATTESTATION_MISSING');

  const result = makeReconciliation(inputs, {
    pool: { ...confirmation, sameAccount: confirmation.sameAccount && !checks.has('SCOPE_UNCONFIRMED') },
  });
  const targets = new Set(confirmation.replaceBarcodes ?? []);
  if (confirmation.mode === 'replace' && (!confirmation.replaceCoverage
    || !/^[a-f0-9]{64}$/.test(confirmation.replaceHash ?? '') || !targets.size
    || targets.size !== confirmation.replaceBarcodes.length || [...targets].some(barcode => !/^\d{13}$/.test(barcode)))) {
    checks.add('REPLACE_TARGET_UNCONFIRMED');
  }
  const report = [];
  if (result.matches.some(order => order.status !== 'UNIQUE')) checks.add('UNMATCHED_ORDERS');
  if (inputs.orders?.rows.some(order => order.status_raw !== 'Новое' || order.scanned_at !== null)) checks.add('ORDER_EXCEPTIONS');
  for (const row of result.rows) {
    const relevant = row.office !== null || row.warehouse !== null || row.order !== null || row.wb > 0n;
    if (confirmation.mode === 'replace' && relevant && !targets.has(row.barcode)) checks.add('REPLACE_TARGET_MISMATCH');
    if (!relevant && !(confirmation.mode === 'replace' && targets.has(row.barcode))) continue;
    const work = row.work;
    const demand = row.order ?? (inputs.orders && confirmation.coverage && !checks.has('UNMATCHED_ORDERS')
      && !checks.has('ORDER_EXCEPTIONS') ? 0n : null);
    if (!row.article) checks.add('UNMAPPED_KEYS');
    if (row.issues.includes('WB_FBS_IDENTITY_CONFLICT')) checks.add('WB_FBS_IDENTITY_CONFLICT');
    if (work === null || demand === null) checks.add('UNKNOWN_QUANTITY');
    const signed = work === null || demand === null ? null : work - demand;
    if (signed < 0n) checks.add('UNDERFLOW');
    if (signed !== null && signed > BigInt(Number.MAX_SAFE_INTEGER)) checks.add('XLSX_QUANTITY_RANGE');
    const covered = signed === null ? null : signed < 0n ? work : demand;
    const uncovered = signed === null ? null : signed < 0n ? -signed : 0n;
    report.push({ barcode: row.barcode, article: row.article, work, demand, signed, covered, uncovered,
      remaining: signed === null ? null : work - covered, evidence: row.evidence });
  }
  if (confirmation.mode === 'replace' && report.length !== targets.size) checks.add('REPLACE_TARGET_MISMATCH');
  if (!report.length) checks.add('NO_OUTPUT_ROWS');
  return { ready: !checks.size, checks: [...checks], rows: report };
}
