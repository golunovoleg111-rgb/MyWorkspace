import { inspectFbsInventory } from './validate-fbs-inventory.js';
import { WB_FBO_STOCK, WB_FBS_ORDERS, inspectWbWorkbook } from '../web-edition/wb-reports.js';
import { inspectProductCatalog, PRODUCT_CATALOG } from '../product-catalog/catalog.js';
import {
  FBS_ZONE_STOCK, WB_FBS_STOCK, ZONE_NAMES, inspectStockReport, isWorkingZone,
} from '../fbs-stock/stock-report.js';

const FBS_INVENTORY = 'FBS_INVENTORY';
const validators = new Map([
  [FBS_INVENTORY, bytes => {
    const { report, data } = inspectFbsInventory(bytes);
    const scopes = new Set((data?.boxes ?? []).map(box => /^STORAGE:([\w-]+):/.exec(box.qr_code)?.[1] ?? null));
    const [scope] = scopes;
    return scopes.size === 1 && scope ? { ...report, account: scope } : report;
  }],
  [PRODUCT_CATALOG, bytes => inspectProductCatalog(bytes).report],
  [FBS_ZONE_STOCK, (bytes, options) => inspectStockReport(bytes, FBS_ZONE_STOCK, options).report],
  [WB_FBO_STOCK, bytes => inspectWbWorkbook(bytes, WB_FBO_STOCK).report],
  [WB_FBS_ORDERS, bytes => inspectWbWorkbook(bytes, WB_FBS_ORDERS).report],
  [WB_FBS_STOCK, bytes => inspectStockReport(bytes, WB_FBS_STOCK).report],
]);

export function createReportRegistry(storage) {
  return {
    async list() {
      const reports = await storage.listReports();
      return reports.sort((a, b) => b.imported_at.localeCompare(a.imported_at) || a.file_name.localeCompare(b.file_name));
    },
    async importFile(file, sourceType = FBS_INVENTORY, { zone, account, observedAt, requireAccepted = false } = {}) {
      const validate = validators.get(sourceType);
      if (!validate) throw new Error('Этот тип отчёта не поддерживается.');
      if (sourceType === FBS_ZONE_STOCK && !isWorkingZone(zone)) {
        throw new Error('Для импорта выберите рабочую зону офиса или склада №2.');
      }
      if (sourceType !== FBS_INVENTORY && file.size > 32 * 1024 * 1024) {
        throw new Error('Размер файла превышает 32 МиБ. Оригинал не сохранён.');
      }
      if (!globalThis.crypto?.subtle || !globalThis.crypto?.randomUUID) {
        throw new Error('Для импорта с SHA-256 откройте рабочее пространство по HTTPS или на localhost.');
      }
      if (account && (!/^[\p{L}\p{N}_ .-]{1,100}$/u.test(account) || account.trim() !== account)) throw new Error('Некорректное обозначение кабинета.');
      if (observedAt && (!/(?:Z|[+-]\d\d:\d\d)$/.test(observedAt) || !Number.isFinite(Date.parse(observedAt)))) {
        throw new Error('Некорректная дата наблюдения.');
      }
      const bytes = await file.arrayBuffer();
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      const reportId = crypto.randomUUID();
      const report = {
        report_id: reportId,
        source_type: sourceType,
        file_name: file.name,
        size_bytes: bytes.byteLength,
        sha256,
        imported_at: new Date().toISOString(),
        original_ref: reportId,
        ...validate(bytes, { zone }),
        ...(account && sourceType !== FBS_INVENTORY ? { account } : {}),
        ...(observedAt && sourceType !== FBS_INVENTORY ? { as_of: new Date(observedAt).toISOString(), date_provenance: 'operator_confirmed' } : {}),
      };
      if (requireAccepted && report.validation_status !== 'ACCEPTED') throw new Error('Общий оригинал не прошёл повторную проверку.');
      const saved = await storage.save(report, file.slice(0, file.size, file.type));
      // Compare against the result of the atomic IndexedDB deduplication.
      if (sourceType === FBS_ZONE_STOCK && saved.duplicate && saved.report.zone !== zone) {
        const originalZone = ZONE_NAMES[saved.report.zone] ?? 'неизвестная зона';
        throw new Error(`Конфликт назначения зоны. Этот файл уже закреплён за зоной «${originalZone}», выбрана зона «${ZONE_NAMES[zone]}».`);
      }
      if (saved.duplicate && account && sourceType !== FBS_INVENTORY && saved.report.account !== account) {
        throw new Error('Оригинал уже записан с другим кабинетом или без кабинета. Используйте существующую ревизию после проверки.');
      }
      return saved;
    },
    async inspect(report) {
      const file = await this.getOriginal(report);
      const bytes = await file.arrayBuffer();
      const hash = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
        byte => byte.toString(16).padStart(2, '0')).join('');
      if (hash !== report.sha256) throw new Error('Контрольная сумма оригинала изменилась.');
      switch (report.source_type) {
        case FBS_INVENTORY: return inspectFbsInventory(bytes);
        case PRODUCT_CATALOG: return inspectProductCatalog(bytes, report);
        case FBS_ZONE_STOCK:
        case WB_FBS_STOCK: return inspectStockReport(bytes, report.source_type, report);
        case WB_FBS_ORDERS:
        case WB_FBO_STOCK: return inspectWbWorkbook(bytes, report.source_type, report);
        default: throw new Error('Неизвестный тип отчёта.');
      }
    },
    remove(reportId) {
      return storage.remove(reportId);
    },
    async getOriginal(report) {
      const original = await storage.readOriginal(report.original_ref);
      if (!original) throw new Error('Оригинал файла отсутствует в локальном хранилище.');
      return original;
    },
  };
}
