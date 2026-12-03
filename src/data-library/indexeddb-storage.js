const DATABASE = 'MyWorkspace.DataLibrary';
const REPORTS = 'raw_reports';
const ORIGINALS = 'raw_originals';
const SOURCE_HASH = 'source_hash';

export function createIndexedDbStorage(indexedDB = globalThis.indexedDB) {
  function open() {
    return new Promise((resolve, reject) => {
      if (!indexedDB) {
        reject(new Error('IndexedDB недоступна в этом браузере.'));
        return;
      }

      const request = indexedDB.open(DATABASE, 1);
      let blocked = false;
      request.onblocked = () => {
        blocked = true;
        reject(new Error('Хранилище занято другой вкладкой. Закройте её и попробуйте снова.'));
      };
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore(REPORTS, { keyPath: 'report_id' })
          .createIndex(SOURCE_HASH, ['source_type', 'sha256'], { unique: true });
        db.createObjectStore(ORIGINALS);
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        if (blocked) db.close();
        else resolve(db);
      };
    });
  }

  async function transact(stores, mode, action) {
    const db = await open();
    try {
      return await new Promise((resolve, reject) => {
        const transaction = db.transaction(stores, mode);
        let value;
        let failure;
        transaction.oncomplete = () => resolve(value);
        transaction.onerror = event => { failure ??= event.target.error; };
        transaction.onabort = () => reject(failure ?? transaction.error ?? new Error('Операция хранилища прервана.'));
        const abort = error => {
          failure = error;
          transaction.abort();
        };
        try {
          action(transaction, result => { value = result; }, abort);
        } catch (error) {
          abort(error);
        }
      });
    } finally {
      db.close();
    }
  }

  return {
    listReports() {
      return transact(REPORTS, 'readonly', (tx, done) => {
        const request = tx.objectStore(REPORTS).getAll();
        request.onsuccess = () => done(request.result);
      });
    },
    readOriginal(originalRef) {
      return transact(ORIGINALS, 'readonly', (tx, done) => {
        const request = tx.objectStore(ORIGINALS).get(originalRef);
        request.onsuccess = () => done(request.result);
      });
    },
    remove(reportId) {
      return transact([REPORTS, ORIGINALS], 'readwrite', (tx, done, abort) => {
        const reports = tx.objectStore(REPORTS);
        const found = reports.get(reportId);
        found.onsuccess = () => {
          if (!found.result) { done(false); return; }
          try {
            tx.objectStore(ORIGINALS).delete(found.result.original_ref);
            reports.delete(reportId);
            done(true);
          } catch (error) { abort(error); }
        };
      });
    },
    save(report, original) {
      return transact([REPORTS, ORIGINALS], 'readwrite', (tx, done, abort) => {
        const reports = tx.objectStore(REPORTS);
        const duplicate = reports.index(SOURCE_HASH).get([report.source_type, report.sha256]);
        duplicate.onsuccess = () => {
          if (duplicate.result) {
            done({ report: duplicate.result, duplicate: true });
            return;
          }
          try {
            tx.objectStore(ORIGINALS).add(original, report.original_ref);
            reports.add(report);
            done({ report, duplicate: false });
          } catch (error) {
            abort(error);
          }
        };
      });
    },
  };
}
