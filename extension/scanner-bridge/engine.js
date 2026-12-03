export const RATE_LIMIT_PAUSE_MS = 5 * 60 * 1000;

const WORKING = new Set(['office', 'warehouse2']);
const BOX_KEYS = ['id', 'qr_code', 'label', 'zone', 'status', 'is_mix', 'total_added', 'remaining', 'product'];
const needed = box => box.total_added > 0 || box.remaining > 0;
const hintNeeded = box => WORKING.has(box.zone) && box.total_added > 0 && box.remaining === 0;
const qty = value => Number.isSafeInteger(value) && value >= 0;
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]))
  : value;

export class BridgeError extends Error {
  constructor(code, { transient = false, retryAfter = null } = {}) {
    super(code);
    this.code = code;
    this.transient = transient;
    this.retryAfter = retryAfter;
  }
}

export function scannerOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new BridgeError('INVALID_ORIGIN'); }
  if (url.protocol !== 'https:' || url.origin !== value || url.port || !/^[a-z0-9.-]+$/.test(url.hostname)
    || url.hostname.startsWith('.') || url.hostname.endsWith('.')) throw new BridgeError('INVALID_ORIGIN');
  return url.origin;
}

export function createJob(scope, id, now) {
  if (!/^STORAGE:[A-Za-z0-9_-]+:$/.test(scope) || !id) throw new BridgeError('INVALID_SCOPE');
  return {
    id, scope, snapshot: {
      run_id: id, version: '1.2', mode: 'RESUME', status: 'running', started_at: now,
      selected_count: 0, boxes: [], details: [], replenishment: [], errors: [], previous_errors: [], resume_runs: [],
    },
    phase: 'boxes', cursor: 0, requests: 0, checkpoint_at: now, invalidated: false, last_request_at: 0,
  };
}

function checkBoxes(data, scope) {
  if (!Array.isArray(data) || !data.length) throw new BridgeError('BOXES_ENVELOPE_UNVERIFIED');
  const ids = new Set();
  return data.map(box => {
    if (!box || typeof box.qr_code !== 'string' || !box.qr_code.startsWith(scope)) throw new BridgeError('ACCOUNT_MISMATCH');
    if (ids.has(box.qr_code) || !qty(box.id) || !qty(box.remaining) || !qty(box.total_added)
      || box.remaining > box.total_added || typeof box.label !== 'string' || typeof box.status !== 'string'
      || ![0, 1].includes(box.is_mix) || !(box.product === null || typeof box.product === 'string')
      || !['office', 'warehouse2', 'reserve'].includes(box.zone)) throw new BridgeError('INVALID_BOX');
    ids.add(box.qr_code);
    return Object.fromEntries(BOX_KEYS.map(key => [key, box[key]]));
  }).sort((a, b) => a.qr_code.localeCompare(b.qr_code));
}

export async function inspectScanner(transport, scope) {
  const response = await transport('boxes');
  const envelope = Array.isArray(response) ? 'array' : Array.isArray(response?.boxes) ? 'boxes' : null;
  if (!envelope) throw new BridgeError('BOXES_ENVELOPE_UNVERIFIED');
  const boxes = checkBoxes(envelope === 'array' ? response : response.boxes, scope);
  return { envelope, boxes, zones: [...new Set(boxes.map(box => box.zone))].sort() };
}

export async function inspectPoint(transport, summary, scope, qr, withHint, timestamp) {
  const box = summary.boxes.find(entry => entry.qr_code === qr);
  if (!box || !qr.startsWith(scope) || !needed(box)) throw new BridgeError('POINT_NOT_IN_SCOPE');
  const detail = checkDetail(await transport('detail', qr), box, scope);
  const details = [{ ...detail, exported_at: timestamp() }];
  const replenishment = [];
  if (withHint && hintNeeded(box)) {
    const data = await transport('hint', qr);
    checkHint(data, scope, new Map(summary.boxes.map(entry => [entry.qr_code, entry])));
    replenishment.push({ qr_code: qr, label: box.label, data, exported_at: timestamp() });
  }
  return { details, replenishment };
}

export function limitedSnapshot(summary, evidence = {}, now, coverage = 'SUMMARY') {
  return {
    version: '1.2', mode: 'RESUME', status: 'partial',
    coverage,
    started_at: summary.startedAt ?? now,
    finished_at: now,
    selected_count: summary.boxes.filter(needed).length, boxes: summary.boxes,
    details: evidence.details ?? [], replenishment: evidence.replenishment ?? [],
    errors: [], previous_errors: [], resume_runs: [],
  };
}

function checkDetail(detail, box, scope) {
  if (!detail || detail.qr_code !== box.qr_code || !Array.isArray(detail.items)
    || detail.location?.id !== box.id || detail.location?.zone !== box.zone
    || String(detail.location?.company_id) !== scope.split(':')[1] || detail.remaining !== box.remaining
    || detail.total_added !== box.total_added || detail.items.length !== box.total_added
    || detail.items.filter(item => item?.status === 'stored').length !== box.remaining
    || !qty(detail.total_picked) || detail.items.filter(item => item?.status === 'picked').length !== detail.total_picked) {
    throw new BridgeError('DETAIL_CHANGED_OR_INVALID');
  }
  const { exported_at, ...data } = detail;
  return { ...data, items: [...data.items].sort((a, b) => a.id - b.id) };
}

function checkHint(data, scope, boxes) {
  if (!data || typeof data !== 'object' || Array.isArray(data) || typeof data.empty !== 'boolean') {
    throw new BridgeError('INVALID_HINT');
  }
  if (data.empty || 'barcode' in data || 'reserves' in data) {
    if (typeof data.barcode !== 'string' || !Array.isArray(data.reserves)
      || data.reserves.some(item => !item || typeof item.qr_code !== 'string' || !item.qr_code.startsWith(scope)
        || boxes.get(item.qr_code)?.zone !== 'reserve' || !qty(item.qty))) throw new BridgeError('INVALID_HINT');
  }
  return data;
}

export async function collectBatch(job, transport, { save, sleep, now = Date.now, stopped = () => false, limit = 300, validate = () => false }) {
  if (job.invalidated || job.phase === 'done') return job;
  const snapshot = job.snapshot;
  const batchStart = job.requests;
  const iso = () => new Date(now()).toISOString();
  snapshot.previous_errors.push(...snapshot.errors);
  snapshot.errors = [];
  snapshot.status = 'running';

  async function checkpoint() {
    job.checkpoint_at = iso();
    await save(job);
  }

  async function read(kind, qr) {
    for (let attempt = 0; attempt < 3; attempt++) {
      if (stopped()) throw new BridgeError('STOPPED');
      if (job.requests - batchStart >= Math.min(limit, 300)) throw new BridgeError('BATCH_LIMIT');
      const delay = Math.max(0, job.last_request_at + 1000 - now(), [0, 5000, 15000][attempt]);
      if (delay) await sleep(delay);
      if (stopped()) throw new BridgeError('STOPPED');
      job.requests++;
      job.last_request_at = now();
      await checkpoint();
      try {
        return await transport(kind, qr);
      } catch (error) {
        if (!error.transient || attempt === 2) throw error;
      }
    }
  }

  let pending = null;
  try {
    if (job.phase === 'boxes') {
      snapshot.boxes = checkBoxes(await read('boxes'), job.scope);
      snapshot.selected_count = snapshot.boxes.filter(needed).length;
      job.phase = 'details';
      await checkpoint();
    }
    if (job.checkScopeOnResume && !(job.phase === 'recheck' && job.cursor === snapshot.selected_count)) {
      const current = checkBoxes(await read('boxes'), job.scope);
      if (!same(current, snapshot.boxes)) throw new BridgeError('BOXES_CHANGED');
      job.checkScopeOnResume = false;
      await checkpoint();
    }
    const selected = snapshot.boxes.filter(needed);
    const allBoxes = new Map(snapshot.boxes.map(box => [box.qr_code, box]));
    const details = new Map(snapshot.details.map(detail => [detail.qr_code, detail]));
    const hints = new Map(snapshot.replenishment.map(hint => [hint.qr_code, hint]));
    while (job.cursor < selected.length) {
      const box = selected[job.cursor];
      pending = box.qr_code;
      if (job.phase === 'recheck' || !details.has(pending)) {
        const data = checkDetail(await read('detail', pending), box, job.scope);
        if (job.phase === 'recheck') {
          const { exported_at, ...original } = details.get(pending);
          if (!same(original, data)) throw new BridgeError('DETAIL_CHANGED');
        } else {
          const detail = { ...data, exported_at: iso() };
          details.set(pending, detail);
          snapshot.details.push(detail);
          await checkpoint();
        }
      }
      if (hintNeeded(box) && (job.phase === 'recheck' || !hints.has(pending))) {
        const data = checkHint(await read('hint', pending), job.scope, allBoxes);
        if (job.phase === 'recheck') {
          if (!same(hints.get(pending).data, data)) throw new BridgeError('HINT_CHANGED');
        } else {
          const hint = { qr_code: pending, label: box.label, data, exported_at: iso() };
          hints.set(pending, hint);
          snapshot.replenishment.push(hint);
        }
      }
      job.cursor++;
      await checkpoint();
    }
    if (job.phase === 'details') {
      job.phase = 'recheck';
      job.cursor = 0;
      await checkpoint();
    } else {
      const current = checkBoxes(await read('boxes'), job.scope);
      if (!same(current, snapshot.boxes)) throw new BridgeError('BOXES_CHANGED');
      const finishedAt = iso();
      const completed = { ...snapshot, status: 'completed', finished_at: finishedAt };
      let valid;
      try { valid = await validate(completed); } catch { valid = false; }
      if (valid !== true) throw new BridgeError('VALIDATION_FAILED');
      snapshot.status = 'completed';
      snapshot.finished_at = finishedAt;
      job.checkScopeOnResume = false;
      job.phase = 'done';
    }
  } catch (error) {
    const code = error instanceof BridgeError ? error.code : 'COLLECTION_ERROR';
    if (!['BATCH_LIMIT', 'STOPPED'].includes(code)) {
      snapshot.errors.push({ code, ...(pending ? { qr_code: pending } : {}) });
      if (code === 'HTTP_429') {
        job.retry_not_before = now() + (Number.isFinite(error.retryAfter) && error.retryAfter > 0
          ? error.retryAfter : RATE_LIMIT_PAUSE_MS);
      }
    }
    job.invalidated = ['ACCOUNT_MISMATCH', 'DETAIL_CHANGED', 'HINT_CHANGED', 'BOXES_CHANGED', 'DETAIL_CHANGED_OR_INVALID'].includes(code);
  }

  if (job.phase !== 'done') snapshot.status = 'partial';
  snapshot.finished_at = iso();
  snapshot.resume_runs.push({
    finished_at: snapshot.finished_at, requests: job.requests - batchStart,
    missing_details: Math.max(0, snapshot.selected_count - snapshot.details.length),
    missing_known_hints: Math.max(0, snapshot.boxes.filter(hintNeeded).length - snapshot.replenishment.length),
  });
  await checkpoint();
  return job;
}
