const DATABASE = 'MyWorkspace.ScannerBridge';
const STATE = 'state';
const EVIDENCE = 'evidence';
const FIELDS = ['boxes', 'details', 'replenishment'];

export function createCheckpointStore(indexedDB, keyRange) {
  const opening = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 2);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STATE)) db.createObjectStore(STATE);
      if (!db.objectStoreNames.contains(EVIDENCE)) db.createObjectStore(EVIDENCE);
    };
    request.onblocked = () => reject(new Error('Закройте старые вкладки Scanner Bridge и откройте расширение заново.'));
    request.onsuccess = () => {
      request.result.onversionchange = () => request.result.close();
      resolve(request.result);
    };
    request.onerror = () => reject(request.error);
  });

  async function transact(mode, operation) {
    const db = await opening;
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STATE, EVIDENCE], mode);
      let result;
      let error;
      const accept = value => { result = value; };
      const callback = fn => () => {
        try { fn(); } catch (caught) { error = caught; tx.abort(); }
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(error ?? tx.error ?? new Error('Checkpoint не сохранён.'));
      callback(() => operation(tx.objectStore(STATE), tx.objectStore(EVIDENCE), accept, callback))();
    });
  }

  return {
    state(key, value) {
      return transact(value === undefined ? 'readonly' : 'readwrite', (state, _, accept) => {
        const request = value === undefined ? state.get(key) : state.put(value, key);
        request.onsuccess = () => accept(request.result);
      });
    },
    readJob() {
      return transact('readonly', (state, evidence, accept, callback) => {
        const read = state.get('job');
        read.onsuccess = callback(() => {
          const record = read.result;
          if (!record?.evidenceVersion) { accept(record); return; }
          const { evidenceVersion, counts, ...job } = record;
          accept(job);
          for (const field of FIELDS) {
            const rows = evidence.getAll(keyRange.bound([job.id, field, 0], [job.id, field, Number.MAX_SAFE_INTEGER]));
            rows.onsuccess = callback(() => {
              if (rows.result.length !== counts[field]) throw new Error('Данные checkpoint неполны.');
              job.snapshot[field] = rows.result;
            });
          }
        });
      });
    },
    readCompleted(scope, origin, metadataOnly = false) {
      return transact('readonly', (state, _, accept) => {
        const key = [metadataOnly ? 'completed-meta' : 'completed-raw', origin, scope].join('|');
        const request = state.get(key);
        request.onsuccess = () => accept(request.result);
      });
    },
    saveJob(job, clearCompleted) {
      return transact('readwrite', (state, evidence, accept, callback) => {
        const read = state.get('job');
        read.onsuccess = callback(() => {
          const previous = read.result;
          if (previous?.id && previous.id !== job?.id && previous.evidenceVersion) {
            evidence.delete(keyRange.bound([previous.id], [previous.id, []], false, true));
          }
          if (!job) {
            state.delete('job');
            if (clearCompleted) {
              const suffix = [clearCompleted.origin, clearCompleted.scope].join('|');
              state.delete('completed-meta|' + suffix);
              state.delete('completed-raw|' + suffix);
            }
            return;
          }
          const counts = {};
          const snapshot = { ...job.snapshot };
          for (const field of FIELDS) {
            const rows = snapshot[field];
            const offset = previous?.id === job.id ? previous.counts?.[field] ?? 0 : 0;
            if (offset > rows.length) throw new Error('Checkpoint не может потерять ранее сохранённые записи.');
            for (let index = offset; index < rows.length; index++) evidence.add(rows[index], [job.id, field, index]);
            counts[field] = rows.length;
            delete snapshot[field];
          }
          state.put({ ...job, snapshot, counts, evidenceVersion: 1 }, 'job');
          if (job.phase === 'done' && job.snapshot.status === 'completed' && job.origin && job.scope) {
            const suffix = [job.origin, job.scope].join('|');
            const metadata = { id: job.id, finishedAt: job.snapshot.finished_at };
            const previousComplete = state.get('completed-meta|' + suffix);
            previousComplete.onsuccess = callback(() => {
              if (previousComplete.result?.finishedAt >= metadata.finishedAt) return;
              state.put(metadata, 'completed-meta|' + suffix);
              state.put({ id: job.id, snapshot: job.snapshot }, 'completed-raw|' + suffix);
            });
          }
        });
      });
    },
  };
}
