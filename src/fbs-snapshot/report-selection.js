import { analyzeFbsSnapshot } from './snapshot.js';

export function orderFbsReports(reports) {
  const endedAt = report => Number.isFinite(Date.parse(report.finished_at)) ? Date.parse(report.finished_at) : -Infinity;
  return reports.filter(report => report.source_type === 'FBS_INVENTORY').sort((a, b) => {
    const first = endedAt(a);
    const second = endedAt(b);
    if (first !== second) return second - first;
    return a.report_id.localeCompare(b.report_id);
  });
}

export async function selectFbsReport(orderedReports, getOriginal, reportId) {
  async function load(entry) {
    try {
      const file = await getOriginal(entry);
      return { entry, ...analyzeFbsSnapshot(entry, await file.arrayBuffer()) };
    } catch (error) {
      return { entry, error, snapshot: null, metrics: null };
    }
  }

  if (reportId) {
    const entry = orderedReports.find(report => report.report_id === reportId);
    return entry ? load(entry) : null;
  }

  let fallback = null;
  for (const entry of orderedReports) {
    const selection = await load(entry);
    if (selection.snapshot) return { ...selection, skippedNewer: Boolean(fallback) };
    fallback ??= selection;
  }
  return fallback;
}
