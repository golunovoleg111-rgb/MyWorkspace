import { inspectProductCatalog } from './catalog.js';

const FIELDS = [
  ['barcode', 'Баркод'], ['seller_article', 'Артикул продавца'], ['size_raw', 'Размер'],
  ['chrt_id', 'chrt_id'], ['nm_id', 'Артикул WB'], ['brand', 'Бренд'], ['subject', 'Предмет'],
  ['volume_l', 'Объём, л.'], ['composition', 'Состав'],
];
const PREVIEW_SIZE = 25;

export async function mountCatalogPreview(root, report, registry) {
  root.insertAdjacentHTML('beforeend', `
    <h3>Номенклатура</h3>
    <label>Поиск в каталоге<input type="search" placeholder="Баркод, артикул или размер" disabled></label>
    <p class="library-note" role="status">Читаем оригинал каталога…</p>
    <div></div>
  `);
  const query = root.querySelector('input');
  const message = root.querySelector('[role="status"]');
  const contents = root.lastElementChild;
  try {
    const raw = await registry.getOriginal(report);
    const { catalog } = inspectProductCatalog(await raw.arrayBuffer(), report);
    if (!catalog) throw new Error('Оригинал каталога не прошёл повторную проверку.');

    const wrap = document.createElement('div');
    wrap.className = 'library-table-wrap';
    const table = document.createElement('table');
    table.className = 'library-table library-catalog-table';
    const headings = table.createTHead().insertRow();
    for (const [, label] of FIELDS) {
      const heading = document.createElement('th');
      heading.scope = 'col';
      heading.textContent = label;
      headings.append(heading);
    }
    const body = table.createTBody();
    wrap.append(table);
    contents.append(wrap);

    function render() {
      const value = query.value.trim();
      const matches = catalog.rows.filter(row => [row.barcode, row.seller_article, row.nm_id, row.size_raw]
        .some(field => field.includes(value)));
      body.replaceChildren();
      for (const row of matches.slice(0, PREVIEW_SIZE)) {
        const tr = body.insertRow();
        for (const [field] of FIELDS) tr.insertCell().textContent = row[field] ?? '—';
      }
      wrap.hidden = !matches.length;
      message.textContent = matches.length
        ? `Лист ${catalog.sheet} · Показано ${Math.min(matches.length, PREVIEW_SIZE)} из ${matches.length} строк`
        : 'Совпадений нет.';
    }

    query.disabled = false;
    query.addEventListener('input', render);
    render();
  } catch (error) {
    message.textContent = error.message || 'Не удалось прочитать оригинал каталога.';
  }
}
