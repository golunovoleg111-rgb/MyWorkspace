import { inspectFbsInventory } from '../data-library/validate-fbs-inventory.js';

export const ZONES = [
  { id: 'office', label: 'Офис', working: true },
  { id: 'warehouse2', label: 'Склад №2', working: true },
  { id: 'reserve', label: 'Резерв', working: false },
];

function cellState(box) {
  if (box.remaining > 0) return 'FILLED';
  if (box.total_added > 0) return 'EMPTY_WITH_HISTORY';
  return 'EMPTY_NO_RECORDED_HISTORY';
}

export function analyzeFbsSnapshot(entry, bytes) {
  const { report, data } = inspectFbsInventory(bytes);
  if (!data) return { report, snapshot: null, metrics: null };

  const details = new Map(data.details.map(detail => [detail.qr_code, detail]));
  const cells = data.boxes.map(box => {
    const detail = details.get(box.qr_code);
    return {
      id: box.id,
      qr_code: box.qr_code,
      label: box.label,
      zone: box.zone,
      total_added: box.total_added,
      total_picked: detail?.total_picked ?? null,
      remaining: box.remaining,
      stored_count: detail?.remaining ?? null,
      picked_count: detail?.total_picked ?? null,
      has_detail: Boolean(detail),
      is_mix: Boolean(box.is_mix),
      state: cellState(box),
    };
  });

  const zoneIndex = new Map(ZONES.map(({ id }) => [id, {
    id, cell_count: 0, filled: 0, empty_with_history: 0, no_recorded_history: 0, remaining: null,
  }]));
  for (const cell of cells) {
    const zone = zoneIndex.get(cell.zone);
    zone.cell_count++;
    zone.remaining = (zone.remaining ?? 0) + cell.remaining;
    switch (cell.state) {
      case 'FILLED': zone.filled++; break;
      case 'EMPTY_WITH_HISTORY': zone.empty_with_history++; break;
      case 'EMPTY_NO_RECORDED_HISTORY': zone.no_recorded_history++; break;
    }
  }

  const zones = [...zoneIndex.values()];
  const workingZones = ZONES.filter(zone => zone.working).map(zone => zoneIndex.get(zone.id));
  const reserve = zoneIndex.get('reserve');
  const office = zoneIndex.get('office');
  const warehouse = zoneIndex.get('warehouse2');
  const workingCells = sum(workingZones, 'cell_count');
  const filledWorkingCells = sum(workingZones, 'filled');
  const workingRemaining = knownSum(workingZones.map(zone => zone.remaining));
  const stats = report.validation.stats;
  const snapshot = {
    report_id: entry.report_id,
    source_type: entry.source_type,
    source_hash: entry.sha256,
    started_at: report.started_at,
    finished_at: report.finished_at,
    validation_status: report.validation_status,
    normalized_schema_version: 1,
    zones,
    cells,
    warnings: report.validation.diagnostics.filter(issue => issue.severity === 'warning'),
  };
  if (zones.some(zone => zone.remaining === null)) {
    snapshot.warnings.push({
      code: 'ZONE_NOT_REPRESENTED',
      message: 'Некоторые зоны отсутствуют в исходной выгрузке. Их остатки и зависимые итоги неизвестны.',
    });
  }
  return {
    report,
    snapshot,
    metrics: {
      cells: cells.length,
      working_cells: workingCells,
      reserve_cells: reserve.cell_count,
      filled_cells: sum(zones, 'filled'),
      empty_with_history: sum(zones, 'empty_with_history'),
      no_recorded_history: sum(zones, 'no_recorded_history'),
      office_remaining: office.remaining,
      warehouse2_remaining: warehouse.remaining,
      working_remaining: workingRemaining,
      reserve_remaining: reserve.remaining,
      total_remaining: knownSum([workingRemaining, reserve.remaining]),
      item_records: stats.items,
      stored: stats.stored,
      picked: stats.picked,
      filled_working_cells: filledWorkingCells,
      working_fill_percent: workingCells ? filledWorkingCells / workingCells * 100 : null,
    },
  };
}

function sum(rows, field) {
  return rows.reduce((total, row) => total + row[field], 0);
}

function knownSum(values) {
  return values.some(value => value === null) ? null : values.reduce((total, value) => total + value, 0);
}
