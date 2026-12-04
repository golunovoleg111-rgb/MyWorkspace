import { readXlsxWorkbook } from '../product-catalog/xlsx.js';
import { sha256 } from '../web-edition/run-storage.js';

const TYPES = new Set(['FBS_INVENTORY', 'PRODUCT_CATALOG', 'FBS_ZONE_STOCK', 'WB_FBS_STOCK', 'WB_FBO_STOCK']);
const bytesFor = value => new TextEncoder().encode(value);
const hashPattern = /^[a-f0-9]{64}$/;
export const SHARED_RAW_LIMIT = 2_900_000;

function encode(bytes) {
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 16384) binary += String.fromCharCode(...bytes.subarray(offset, offset + 16384));
  return btoa(binary);
}

async function integrity(record) {
  return sha256(bytesFor(JSON.stringify([record.version, record.operation, record.as_of, record.bytes])));
}

async function operation(record) {
  return sha256(bytesFor(JSON.stringify([record.source_type, record.zone, record.account, record.sha256])));
}

export async function makeSharedRecord(entry, original) {
  if (!TYPES.has(entry.source_type) || entry.validation_status !== 'ACCEPTED') throw new Error('Доступны только проверенные складские снимки и каталоги. WB New остаётся локальным.');
  if (original.size > SHARED_RAW_LIMIT) throw new Error('Этот файл превышает лимит общей публикации. Оригинал остаётся в локальной библиотеке.');
  const bytes = new Uint8Array(await original.arrayBuffer());
  if (entry.source_type !== 'FBS_INVENTORY') {
    const personalHeaders = /^(?:ФИО покупателя|телефон покупателя|адрес доставки|трек-номер кроссбордер заказа|№ задания)$/iu;
    if (readXlsxWorkbook(bytes).some(sheet => [...sheet.rows.values()].slice(0, 20)
      .some(row => [...row.values()].some(cell => personalHeaders.test(cell.value?.trim() ?? ''))))) {
      throw new Error('В исходной книге есть лист с персональными полями WB. Оригинал остаётся локальным.');
    }
  }
  const digest = await sha256(bytes);
  if (digest !== entry.sha256) throw new Error('Оригинал не прошёл контрольную сумму.');
  const record = {
    version: 1, source_type: entry.source_type, zone: entry.zone ?? null, account: entry.account ?? null,
    as_of: entry.as_of ?? entry.finished_at ?? null, sha256: digest, bytes: bytes.length, original: encode(bytes),
  };
  record.operation = await operation(record);
  return { ...record, integrity: await integrity(record) };
}

export async function verifySharedRecord(value, expected) {
  if (value?.version !== 1 || !TYPES.has(value.source_type) || !hashPattern.test(value.sha256 ?? '')
    || !hashPattern.test(value.integrity ?? '') || !hashPattern.test(value.operation ?? '') || value.operation !== expected
    || !Number.isSafeInteger(value.bytes) || value.bytes < 1 || value.bytes > SHARED_RAW_LIMIT
    || typeof value.original !== 'string' || value.original.length > 4 * Math.ceil(value.bytes / 3)
    || (value.source_type === 'FBS_ZONE_STOCK' ? !['office', 'warehouse2'].includes(value.zone) : value.zone !== null)
    || (value.account !== null && (typeof value.account !== 'string' || !/^[\p{L}\p{N}_ .-]{1,100}$/u.test(value.account)))
    || (value.as_of !== null && (typeof value.as_of !== 'string' || !Number.isFinite(Date.parse(value.as_of))))) {
    throw new Error('Непроверенный формат общего оригинала.');
  }
  const bytes = Uint8Array.from(atob(value.original), char => char.charCodeAt(0));
  if (bytes.length !== value.bytes || await sha256(bytes) !== value.sha256 || await operation(value) !== expected || await integrity(value) !== value.integrity) {
    throw new Error('Контрольная сумма общего оригинала не совпадает.');
  }
  return bytes;
}

export async function publishSharedRecord(drive, folder, record, pending) {
  await verifySharedRecord(record, record.operation);
  const items = await drive.listLibrary(folder);
  const existing = items.filter(item => item.appProperties?.mwOperation === record.operation);
  if (existing.length > 1) throw new Error('Найдены конфликтующие публикации. Требуется проверка администратора.');
  if (existing.length) {
    const saved = await drive.readPrivateBundle(existing[0].id);
    await verifySharedRecord(saved, record.operation);
    pending.remove(record.operation);
    return { file: existing[0], duplicate: true };
  }
  const fileId = pending.read(record.operation) ?? await drive.newLibraryId();
  pending.save(record.operation, fileId);
  let file;
  try { file = await drive.libraryFile(fileId); }
  catch (error) {
    if (error.message !== 'GOOGLE_NOT_FOUND') throw error;
    try { file = await drive.stageLibraryFile(folder, fileId, record.operation, JSON.stringify(record)); }
    catch (publishError) {
      if (publishError.message !== 'GOOGLE_CONFLICT') throw publishError;
      file = await drive.libraryFile(fileId);
    }
  }
  if (file.id !== fileId || file.trashed || file.parents?.length !== 1 || file.parents[0] !== folder
    || file.appProperties?.mwOperation !== record.operation || !['staging', 'committed'].includes(file.appProperties.mwState)) {
    throw new Error('Ревизия Drive не соответствует выбранной папке и операции.');
  }
  await verifySharedRecord(await drive.readPrivateBundle(fileId), record.operation);
  if (file.appProperties.mwState === 'staging') {
    file = await drive.commitLibraryFile(folder, fileId, record.operation);
    if (file.appProperties?.mwState !== 'committed' || file.appProperties?.mwOperation !== record.operation) throw new Error('Публикация не подтверждена.');
  }
  pending.remove(record.operation);
  return { file, duplicate: false };
}

export async function readSharedRecord(drive, registry, folder, fileId, authorize = () => {}) {
  const file = await drive.libraryFile(fileId);
  if (file.trashed || file.parents?.length !== 1 || file.parents[0] !== folder || file.appProperties?.mwState !== 'committed') {
    throw new Error('Оригинал не входит в подтверждённый реестр этой папки.');
  }
  const envelope = await drive.readPrivateBundle(fileId);
  const bytes = await verifySharedRecord(envelope, file.appProperties.mwOperation);
  const ext = envelope.source_type === 'FBS_INVENTORY' ? 'json' : 'xlsx';
  authorize();
  return registry.importFile(new File([bytes], `Drive-${envelope.sha256.slice(0, 12)}.${ext}`), envelope.source_type, {
    zone: envelope.zone, account: envelope.account, observedAt: envelope.as_of, requireAccepted: true,
  });
}
