import { matchOrder } from './wb-reports.js';

const plus = (a, b) => BigInt(a) + BigInt(b);
const mapRows = (snapshot, field) => new Map((snapshot?.rows ?? []).map(row => [row.barcode, { qty: BigInt(row[field]), row: row.row }]));

export function makeReconciliation(inputs, { coverage = false, comparable = false, critical = 5, legacyFbs = 10, legacyFbo = 7 } = {}) {
  const office = mapRows(inputs.office, 'qty');
  const warehouse = mapRows(inputs.warehouse2, 'qty');
  const wb = mapRows(inputs.wb, 'reported_qty');
  const fbo = new Map((inputs.fbo?.rows ?? []).map(row => [row.barcode, row]));
  const scanner = new Map();
  const reserve = new Map();
  const cells = [];
  const matches = [];
  const demand = new Map();
  const certifiable = inputs.office && inputs.warehouse2;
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
      mix: box.is_mix === 1 || stored.size > 1, recount: detail?.recount_active ?? null,
    });
  }
  const candidates = [];
  for (const hint of inputs.scanner?.replenishment ?? []) {
    for (const available of hint.data.reserves ?? []) {
      const actual = reserve.get(hint.data.barcode)?.find(record => record.qr === available.qr_code);
      if (!actual) continue;
      candidates.push({
        target: hint.qr_code, source: available.qr_code, barcode: hint.data.barcode,
        reported: available.qty, actual: actual.qty, discrepancy: actual.qty !== available.qty,
      });
    }
  }
  const keys = new Set([...office.keys(), ...warehouse.keys(), ...wb.keys(), ...fbo.keys(),
    ...scanner.keys(), ...reserve.keys(), ...demand.keys(), ...(inputs.catalog?.indexes.barcodes.keys() ?? [])]);
  const rows = [...keys].sort().map(barcode => {
    const a = office.get(barcode);
    const b = warehouse.get(barcode);
    const reported = wb.get(barcode);
    const work = comparable && a && b ? plus(a.qty, b.qty) : comparable && certifiable && coverage && (a || b) ? plus(a?.qty ?? 0n, b?.qty ?? 0n) : null;
    const sku = inputs.catalog?.indexes.barcodes.get(barcode);
    const records = scanner.get(barcode) ?? [];
    const storage = reserve.get(barcode) ?? [];
    const issues = [];
    const declared = fbo.get(barcode);
    if (!sku) issues.push('UNMAPPED');
    if (sku && declared && ['seller_article', 'nm_id', 'size_raw'].some(field => sku[field] !== declared[field])) {
      issues.push('FBO_IDENTITY_CONFLICT');
    }
    if (reported?.qty > 0n && work === 0n) issues.push('WB_POSITIVE_WORK_ZERO');
    if (reported?.qty > 0n && !a && !b) issues.push('WB_POSITIVE_WORK_ABSENT');
    if (work > 0n && (!reported || reported.qty === 0n)) issues.push(reported ? 'WORK_POSITIVE_WB_ZERO' : 'WORK_POSITIVE_WB_ABSENT');
    if (demand.has(barcode) && work === null) issues.push('ORDER_WORK_UNKNOWN');
    if (demand.get(barcode) > work && work !== null) issues.push('ORDER_OVER_WORK');
    for (const [zone, entry] of [['office', a], ['warehouse2', b]]) {
      const known = records.filter(record => record.zone === zone);
      if (entry && known.length && BigInt(known.reduce((sum, record) => sum + record.qty, 0)) !== entry.qty) {
        issues.push(zone.toUpperCase() + '_JSON_XLSX_DIFF');
      }
    }
    return {
      barcode, article: sku?.seller_article ?? null, size: sku?.size_raw ?? null,
      office: a?.qty ?? null, warehouse: b?.qty ?? null, work, wb: reported?.qty ?? null,
      scanner: records, reserve: storage, fbo: declared ?? null, order: demand.get(barcode) ?? null, issues,
      thresholds: [
        work === null ? '—' : work > BigInt(legacyFbs) ? 'выше FBS' : 'в пределах FBS',
        !declared || declared.conditional ? '—' : BigInt(declared.tracked_qty) >= BigInt(legacyFbo) ? 'достигнут FBO' : 'ниже FBO',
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
      work: separated(row => row.work), wb: separated(row => row.wb), rf: separated(row => row.fbo?.rf_qty),
      reserve: separated(row => row.reserve.length ? row.reserve.map(cell => cell.qty).join('+') : null),
      transitCustomer: separated(row => row.fbo?.transit_customer), transitReturn: separated(row => row.fbo?.transit_return),
      tracked: separated(row => row.fbo?.tracked_qty), order: separated(row => row.order),
      quality: 'CATALOG_COVERAGE_UNCONFIRMED',
    };
  });
  const pools = new Map();
  for (const candidate of candidates) pools.set(JSON.stringify([candidate.source, candidate.barcode]), candidate.actual);
  return { rows, matches, cells, candidates, grids, unknownCodes,
    uniqueCandidateReserve: [...pools.values()].reduce((sum, value) => sum + BigInt(value), 0n) };
}

export function evening(inputs, confirmation = {}, now = Date.now()) {
  const checks = new Set();
  for (const key of ['office', 'warehouse2', 'orders', 'catalog', 'wb']) {
    if (!inputs[key]) checks.add('MISSING_' + key.toUpperCase());
  }
  if (inputs.office && (inputs.office.scope?.zone !== 'office' || inputs.office === inputs.warehouse2)) checks.add('ZONE_MISMATCH');
  if (inputs.warehouse2 && inputs.warehouse2.scope?.zone !== 'warehouse2') checks.add('ZONE_MISMATCH');
  for (const key of ['morning', 'sorting', 'coverage', 'noPending', 'cutoffStable', 'catalog', 'zeros']) {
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
  const times = ['office', 'warehouse2', 'orders', 'wb', 'catalog'].map(key => {
    const value = observed[key];
    return typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) ? Date.parse(value) : NaN;
  });
  const maxSkew = confirmation.maxSkewMinutes;
  const maxAge = confirmation.maxAgeMinutes;
  if (!times.every(Number.isFinite) || !(maxSkew > 0) || !(maxAge > 0)
    || Math.max(...times) - Math.min(...times) > maxSkew * 60000
    || now - Math.min(...times) > maxAge * 60000 || Math.max(...times) > now) checks.add('CUTOFF_UNCONFIRMED_OR_STALE');
  if (!confirmation.templateHash || !/^[a-f0-9]{64}$/.test(confirmation.templateHash)
    || confirmation.approvedTemplate !== true || !['patch', 'replace'].includes(confirmation.mode)) checks.add('WB_TEMPLATE_OR_MODE');
  if (!confirmation.actor?.trim() || !confirmation.reason?.trim()) checks.add('ATTESTATION_MISSING');

  const coverage = Boolean(confirmation.coverage && !checks.has('SCOPE_UNCONFIRMED') && !checks.has('ZONE_MISMATCH'));
  const comparable = !checks.has('SCOPE_UNCONFIRMED') && !checks.has('ZONE_MISMATCH');
  const result = makeReconciliation(inputs, { coverage, comparable });
  const report = [];
  if (result.matches.some(order => order.status !== 'UNIQUE')) checks.add('UNMATCHED_ORDERS');
  if (inputs.orders?.rows.some(order => order.status_raw !== 'Новое' || order.scanned_at !== null)) checks.add('ORDER_EXCEPTIONS');
  for (const row of result.rows) {
    if (row.office === null && row.warehouse === null && row.order === null && !(row.wb > 0n) && !(confirmation.mode === 'replace' && row.wb !== null)) continue;
    const work = row.work ?? (coverage && inputs.office && inputs.warehouse2 ? 0n : null);
    const demand = row.order ?? (inputs.orders && confirmation.coverage && !checks.has('UNMATCHED_ORDERS')
      && !checks.has('ORDER_EXCEPTIONS') ? 0n : null);
    if (!row.article) checks.add('UNMAPPED_KEYS');
    if (work === null || demand === null) checks.add('UNKNOWN_QUANTITY');
    const signed = work === null || demand === null ? null : work - demand;
    if (signed < 0n) checks.add('UNDERFLOW');
    if (signed !== null && signed > BigInt(Number.MAX_SAFE_INTEGER)) checks.add('XLSX_QUANTITY_RANGE');
    const covered = signed === null ? null : signed < 0n ? work : demand;
    const uncovered = signed === null ? null : signed < 0n ? -signed : 0n;
    report.push({ barcode: row.barcode, article: row.article, work, demand, signed, covered, uncovered,
      remaining: signed === null ? null : work - covered, evidence: row.evidence });
  }
  if (!report.length) checks.add('NO_OUTPUT_ROWS');
  return { ready: !checks.size, checks: [...checks], rows: report };
}
