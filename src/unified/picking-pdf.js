export async function makePickingPdf(result) {
  const [{ default: pdfMake }, { default: fonts }] = await Promise.all([
    import('pdfmake/build/pdfmake.js'), import('pdfmake/build/vfs_fonts.js'),
  ]);
  pdfMake.addVirtualFileSystem(fonts);
  const title = 'Сборочное задание FBS' + (result.name ? ' · ' + result.name : '');
  const totals = `Изделий: ${result.total}. Позиций: ${result.rows.length}.`;
  const headers = ['Наименование', 'Размер', 'Цвет', 'Артикул продавца', 'Количество'].map(text => ({ text, bold: true }));
  const document = pdfMake.createPdf({
    pageSize: 'A4',
    pageMargins: [30, 32, 30, 32],
    defaultStyle: { font: 'Roboto', fontSize: 10 },
    footer: (page, pages) => ({ text: `${page} / ${pages}`, alignment: 'right', margin: [0, 8, 30, 0] }),
    content: [
      { text: title, fontSize: 16, bold: true },
      { text: totals, margin: [0, 8, 0, 10] },
      { layout: 'lightHorizontalLines', table: { headerRows: 1, dontBreakRows: true,
        widths: ['*', 55, 85, 130, 60], body: [headers, ...result.rows.map(row => [...row.fields, String(row.quantity)])] } },
    ],
  });
  return new Promise(resolve => document.getBlob(resolve));
}
