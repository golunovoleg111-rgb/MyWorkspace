import { validateFbsInventory } from './validate-fbs-inventory.js';

const SOURCE = 'FBS_INVENTORY';

export function createReportRegistry(storage) {
  return {
    async list() {
      const reports = await storage.listReports();
      return reports.sort((a, b) => b.imported_at.localeCompare(a.imported_at) || a.file_name.localeCompare(b.file_name));
    },
    async importFile(file) {
      if (!globalThis.crypto?.subtle || !globalThis.crypto?.randomUUID) {
        throw new Error('Для импорта с SHA-256 откройте рабочее пространство по HTTPS или на localhost.');
      }
      const bytes = await file.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      const reportId = crypto.randomUUID();
      const report = {
        report_id: reportId,
        source_type: SOURCE,
        file_name: file.name,
        size_bytes: bytes.byteLength,
        sha256,
        imported_at: new Date().toISOString(),
        original_ref: reportId,
        ...validateFbsInventory(bytes),
      };
      return storage.save(report, file.slice(0, file.size, file.type));
    },
    async getOriginal(report) {
      const original = await storage.readOriginal(report.original_ref);
      if (!original) throw new Error('Оригинал файла отсутствует в локальном хранилище.');
      return original;
    },
  };
}
