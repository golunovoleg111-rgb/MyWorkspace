import { CHANNEL_VERSION, WORKSPACE_URL, RAW_CHUNK, RAW_LIMIT, verifyWorkspaceUrl } from '../../extension/scanner-bridge/channel.js';
import { validateFbsInventory } from '../data-library/validate-fbs-inventory.js';
import { sha256 } from '../web-edition/run-storage.js';

export const workspaceUrl = verifyWorkspaceUrl(import.meta.env?.VITE_MW_WORKSPACE_URL || WORKSPACE_URL);

export function localScannerAvailable(location) {
  return location?.origin + location?.pathname === workspaceUrl.href && !location.search;
}

export function scannerClient(runtime, extensionId, callbacks) {
  if (!runtime?.connect || !/^[a-p]{32}$/.test(extensionId)) throw new Error('Проверьте ID установленного расширения.');
  const port = runtime.connect(extensionId, { name: 'mw-scanner-local' });
  let active = false;
  let id = 0;
  const pending = new Map();
  port.onMessage.addListener(message => {
    if (message?.version !== CHANNEL_VERSION) return;
    if (message.paired === true && !active) {
      active = true;
      callbacks.approved();
      return;
    }
    const waiting = pending.get(message.id);
    if (!waiting) return;
    pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.error) waiting.reject(new Error(message.error));
    else waiting.resolve(message.data);
  });
  const disconnect = () => {
    active = false;
    for (const waiting of pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(new Error('Связь с расширением закрыта.'));
    }
    pending.clear();
    callbacks.closed();
  };
  port.onDisconnect.addListener(disconnect);
  return {
    close() { port.disconnect(); disconnect(); },
    send(action, args = {}) {
      if (!active) return Promise.reject(new Error('Подтвердите сопряжение в расширении.'));
      const request = ++id;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(request);
          reject(new Error('Расширение не ответило.'));
        }, 240_000);
        pending.set(request, { timer, resolve, reject });
        try { port.postMessage({ ...args, version: CHANNEL_VERSION, id: request, action }); }
        catch (error) {
          clearTimeout(timer);
          pending.delete(request);
          reject(error);
        }
      });
    },
  };
}

export async function receiveScannerRaw(client, registry, limited, jobId) {
  const descriptor = await client.send('RAW_INFO', { limited, jobId });
  if (!descriptor || !/^[0-9a-f-]{36}$/i.test(descriptor.id) || !/^[a-f0-9]{64}$/.test(descriptor.sha256)
    || !Number.isSafeInteger(descriptor.size) || descriptor.size < 1 || descriptor.size > RAW_LIMIT
    || descriptor.limited !== limited || !/^STORAGE:[\w-]+:$/.test(descriptor.scope)) throw new Error('Некорректный заголовок передачи.');
  const storage = new Uint8Array(descriptor.size);
  try {
    for (let offset = 0; offset < storage.length; offset += RAW_CHUNK) {
      const result = await client.send('RAW_CHUNK', { offset, transfer: descriptor.id });
      if (result?.offset !== offset || !Array.isArray(result.bytes)
        || result.bytes.length !== Math.min(RAW_CHUNK, storage.length - offset)
        || result.bytes.some(byte => !Number.isInteger(byte) || byte < 0 || byte > 255)) {
        throw new Error('Повреждён фрагмент передачи.');
      }
      storage.set(result.bytes, offset);
    }
    if (await sha256(storage) !== descriptor.sha256) throw new Error('Контрольная сумма JSON не совпадает.');
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(storage));
    const validation = validateFbsInventory(storage);
    if (validation.validation_status === 'QUARANTINE' || (jobId && validation.validation_status !== 'ACCEPTED') || (limited && validation.validation_status === 'ACCEPTED')
      || !Array.isArray(payload.boxes) || !payload.boxes.length || payload.boxes.some(box =>
        typeof box.qr_code !== 'string' || !box.qr_code.startsWith(descriptor.scope))) throw new Error('Снимок не соответствует согласованной организации или полноте.');
    const name = `scanner-${limited ? 'point-' : ''}${descriptor.sha256.slice(0, 12)}.json`;
    const original = new File([storage], name, { type: 'application/json' });
    return await registry.importFile(original);
  } finally {
    await client.send('RAW_DONE', { transfer: descriptor.id }).catch(() => {});
  }
}
