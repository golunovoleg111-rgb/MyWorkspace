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

export function compareRunRows(before, after) {
  if (!before?.confirmation?.scope || !before.confirmation.sellerWarehouse
    || before.confirmation.scope !== after?.confirmation?.scope
    || before.confirmation.sellerWarehouse !== after.confirmation.sellerWarehouse
    || before.rules_version !== after.rules_version
    || before.mode !== after.mode) throw new Error('Для сравнения нужны одинаковые кабинет, склад, версия правил и режим.');
  const selected = run => Object.entries(run.sources).filter(([, source]) => !source.blocked).map(([key, source]) => key + ':' + source.type + ':' + (source.zone ?? '')).sort().join('|');
  if (selected(before) !== selected(after)) throw new Error('Состав и зоны источников не совпадают.');
  const prior = new Map(before.calculation.rows.map(row => [row.barcode, row.signed]));
  const next = new Map(after.calculation.rows.map(row => [row.barcode, row.signed]));
  return [...new Set([...prior.keys(), ...next.keys()])].sort().map(barcode => {
    const earlier = prior.get(barcode) ?? null;
    const later = next.get(barcode) ?? null;
    return { barcode, earlier, later, delta: earlier === null || later === null ? null : BigInt(later) - BigInt(earlier) };
  });
}

export function createRunLibraryLifecycle(registry, history, locks = globalThis.navigator?.locks) {
  function exclusive(task) {
    if (!locks) return Promise.reject(new Error('Браузер не поддерживает блокировку библиотеки между вкладками.'));
    return locks.request('MyWorkspace.run-library-v1', task);
  }
  return {
    add(run) {
      return exclusive(async () => {
        const reports = new Map((await registry.list()).map(report => [report.report_id, report.sha256]));
        if (Object.values(run.sources).some(source => reports.get(source.report_id) !== source.sha256)) {
          throw new Error('Один из исходников удалён или изменился. Повторите выбор и расчёт.');
        }
        await history.add(run);
      });
    },
    remove(reportId) {
      return exclusive(async () => {
        const runs = await history.list();
        if (runs.some(run => Object.values(run.sources).some(source => source.report_id === reportId))) {
          throw new Error('Отчёт используется в истории расчётов. Удаление недоступно.');
        }
        return registry.remove(reportId);
      });
    },
  };
}
