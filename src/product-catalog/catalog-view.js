import { mountReportPreview } from '../data-library/report-preview.js';
import { inspectProductCatalog } from './catalog.js';

const FIELDS = [
  ['barcode', 'Баркод'], ['seller_article', 'Артикул продавца'], ['size_raw', 'Размер'],
  ['chrt_id', 'chrt_id'], ['nm_id', 'Артикул WB'], ['brand', 'Бренд'], ['subject', 'Предмет'],
  ['volume_l', 'Объём, л.'], ['composition', 'Состав'],
];
export function mountCatalogPreview(root, report, registry) {
  return mountReportPreview(root, {
    title: 'Номенклатура', searchLabel: 'Поиск в каталоге', placeholder: 'Баркод, артикул или размер',
    columns: FIELDS, searchFields: ['barcode', 'seller_article', 'nm_id', 'size_raw'],
    async load() {
      const raw = await registry.getOriginal(report);
      return inspectProductCatalog(await raw.arrayBuffer(), report).catalog;
    },
  });
}
