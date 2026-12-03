import { mountReportPreview } from '../data-library/report-preview.js';
import { FBS_ZONE_STOCK, inspectStockReport } from './stock-report.js';

export function mountStockPreview(root, report, registry) {
  const scanner = report.source_type === FBS_ZONE_STOCK;
  const columns = scanner ? [
    ['barcode', 'Баркод'], ['qty', 'Учётное количество'],
  ] : [
    ['barcode', 'Баркод'], ['reported_qty', 'Заявленное количество'], ['seller_article', 'Артикул продавца'],
    ['size_raw', 'Размер'], ['subject', 'Предмет'], ['brand', 'Бренд'], ['product_name', 'Наименование'],
  ];
  return mountReportPreview(root, {
    title: 'Строки отчёта', searchLabel: 'Поиск в отчёте',
    placeholder: scanner ? 'Баркод' : 'Баркод, артикул или размер',
    columns, searchFields: scanner ? ['barcode'] : ['barcode', 'seller_article', 'size_raw'],
    async load() {
      const original = await registry.getOriginal(report);
      return inspectStockReport(await original.arrayBuffer(), report.source_type, report).snapshot;
    },
  });
}
