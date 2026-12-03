export const unusualBarcode = '00042\u001dСИНТЕТИКА';

function box(id, qr_code, total_added, remaining, zone = 'office', is_mix = 0) {
  return { id, qr_code, label: qr_code, status: 'active', zone, is_mix, total_added, remaining, product: null };
}

function item(id, status) {
  return {
    id, status, barcode: unusualBarcode, article: 'TEST', product_name: 'Синтетическое изделие',
    added_at: '2026-01-01 10:00:00',
    removed_at: status === 'picked' ? '2026-01-01 11:00:00' : null,
    removed_reason: null,
  };
}

function detail(source, items, company_id = 1) {
  return {
    qr_code: source.qr_code, label: source.label, status: source.status, location: {
      id: source.id, zone: source.zone, company_id, qr_code: source.qr_code,
    },
    total_added: items.length,
    remaining: items.filter(record => record.status === 'stored').length,
    total_picked: items.filter(record => record.status === 'picked').length,
    recount_active: false, items,
  };
}

export function inventory() {
  const filled = box(1, 'TEST:01', 2, 1);
  const used = box(2, 'TEST:02', 1, 0, 'warehouse2');
  const unused = box(3, 'TEST:03', 0, 0);
  const mix = box(4, 'TEST:04', 1, 0, 'office', 1);
  const reserve = box(5, 'TEST:05', 1, 1, 'reserve');
  return {
    version: '1.2', mode: 'RESUME', status: 'completed',
    started_at: '2026-01-02T08:03:00.000Z',
    finished_at: '2026-01-02T08:19:00.000Z',
    selected_count: 4, boxes: [filled, used, unused, mix, reserve],
    details: [
      detail(filled, [item(101, 'stored'), item(102, 'picked')]),
      detail(used, [item(103, 'picked')]),
      detail(mix, [item(104, 'picked')]),
      detail(reserve, [item(105, 'stored')]),
    ],
    replenishment: [
      {
        qr_code: used.qr_code, label: used.label,
        data: { empty: true, barcode: unusualBarcode, reserves: [{ qr_code: reserve.qr_code, label: reserve.label, qty: 1 }] },
      },
      { qr_code: mix.qr_code, label: mix.label, data: { empty: false } },
    ],
    errors: [], previous_errors: [], resume_runs: [{ missing_details: 0, missing_known_hints: 0 }],
  };
}
