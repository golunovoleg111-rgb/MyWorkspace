import { beltaneeSession } from './beltanee-sheet.js';
import { createIndexedDbStorage } from '../data-library/indexeddb-storage.js';
import { createReportRegistry } from '../data-library/report-registry.js';
import { orderFbsReports, selectFbsReport } from '../fbs-snapshot/report-selection.js';

export const registry = createReportRegistry(createIndexedDbStorage());
const cache = new Map();

export function inspect(report) {
  if (cache.has(report.report_id)) return cache.get(report.report_id);
  const reading = registry.inspect(report).catch(error => {
    cache.delete(report.report_id);
    throw error;
  });
  if (cache.size >= 6) cache.delete(cache.keys().next().value);
  cache.set(report.report_id, reading);
  return reading;
}

export async function scannerSnapshot() {
  const reports = await registry.list();
  const ordered = orderFbsReports(reports);
  const scope = beltaneeSession.current.snapshot?.model?.account;
  const known = new Set(ordered.filter(entry => entry.account).map(entry => entry.account));
  const compatible = scope ? ordered.filter(entry => !entry.account || entry.account === scope) : ordered;
  if (!scope && known.size > 1) return null;
  const result = await selectFbsReport(compatible, entry => registry.getOriginal(entry));
  if (!result?.snapshot) return null;
  return result;
}
