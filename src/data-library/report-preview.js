const PREVIEW_SIZE = 25;

export async function mountReportPreview(root, { title, searchLabel, placeholder, columns, searchFields, load }) {
  root.insertAdjacentHTML('beforeend', `
    <h3></h3>
    <label><span></span><input type="search" disabled></label>
    <p class="library-note" role="status">Читаем оригинал…</p>
    <div></div>
  `);
  root.querySelector('h3').textContent = title;
  root.querySelector('label span').textContent = searchLabel;
  const query = root.querySelector('input');
  query.placeholder = placeholder;
  const message = root.querySelector('[role="status"]');
  const contents = root.lastElementChild;
  try {
    const report = await load();
    if (!report) throw new Error('Оригинал не прошёл повторную проверку.');

    const wrap = document.createElement('div');
    wrap.className = 'library-table-wrap';
    const table = document.createElement('table');
    table.className = 'library-table library-catalog-table';
    const headings = table.createTHead().insertRow();
    for (const [, label] of columns) {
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
      const matches = report.rows.filter(row => searchFields.some(field => row[field]?.includes(value)));
      body.replaceChildren();
      for (const row of matches.slice(0, PREVIEW_SIZE)) {
        const tr = body.insertRow();
        for (const [field] of columns) tr.insertCell().textContent = row[field] ?? '—';
      }
      wrap.hidden = !matches.length;
      message.textContent = matches.length
        ? `Лист ${report.sheet} · Показано ${Math.min(matches.length, PREVIEW_SIZE)} из ${matches.length} строк`
        : 'Совпадений нет.';
    }

    query.disabled = false;
    query.addEventListener('input', render);
    render();
  } catch (error) {
    message.textContent = error.message || 'Не удалось прочитать оригинал.';
  }
}
