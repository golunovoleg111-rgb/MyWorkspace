export const stringify = value => JSON.stringify(value, (_, field) => typeof field === 'bigint' ? field.toString() : field, 2);

export function createLocalRuns(indexedDB = globalThis.indexedDB) {
  async function access(mode, run) {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('MyWorkspace.WebRuns', 1);
      open.onupgradeneeded = () => open.result.createObjectStore('runs', { keyPath: 'id' });
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
      open.onblocked = () => reject(new Error('Хранилище истории занято другой вкладкой.'));
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('runs', mode);
        const store = tx.objectStore('runs');
        const request = run ? store.add(run) : store.getAll();
        tx.oncomplete = () => resolve(request.result);
        tx.onabort = () => reject(tx.error);
        tx.onerror = () => reject(tx.error);
      });
    } finally { db.close(); }
  }
  return {
    add: run => access('readwrite', run),
    list: () => access('readonly'),
  };
}

export async function sha256(bytes) {
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(byte => byte.toString(16).padStart(2, '0')).join('');
}

function publicSummary(value) {
  const keys = ['sources', 'matched', 'diagnosticRows', 'underflowRows'];
  if (!value || Object.keys(value).length !== keys.length
    || keys.some(key => !Number.isSafeInteger(value[key]) || value[key] < 0)) throw new Error('В пакете неподдерживаемые поля.');
  return Object.fromEntries(keys.map(key => [key, value[key]]));
}

export async function exportSummary(summary) {
  const payload = publicSummary(summary);
  const integrity = await sha256(new TextEncoder().encode(JSON.stringify(payload)));
  return { version: 1, type: 'MW_ANONYMOUS_SUMMARY', integrity, payload };
}

export async function verifySummary(bundle) {
  if (!bundle || bundle.version !== 1 || bundle.type !== 'MW_ANONYMOUS_SUMMARY'
    || Object.keys(bundle).length !== 4) throw new Error('Неизвестный формат пакета.');
  const verified = await exportSummary(bundle.payload);
  if (verified.integrity !== bundle.integrity) throw new Error('Неверная контрольная сумма пакета.');
  return verified.payload;
}
