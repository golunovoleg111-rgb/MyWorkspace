const timestamp = value => {
  if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
};

export function selectSourceRevision(reports, { type, zone, account, allowUndated = false } = {}) {
  const relevant = reports.filter(item => item.source_type === type && (!zone || item.zone === zone)
    && (!account || item.account === account));
  if (!account && new Set(relevant.map(item => item.account ?? null)).size > 1) {
    return { entry: null, skipped: false, confidence: 'AMBIGUOUS_SCOPE' };
  }
  const dated = relevant.map(item => ({
    item, date: timestamp(item.as_of) ?? (type === 'FBS_INVENTORY' ? timestamp(item.finished_at) : null),
  })).filter(item => item.date !== null).sort((a, b) => b.date - a.date
    || b.item.imported_at.localeCompare(a.item.imported_at));
  const winner = dated.find(item => item.item.validation_status === 'ACCEPTED');
  if (winner) return { entry: winner.item, skipped: dated.some(item => item.date >= winner.date && item.item.validation_status !== 'ACCEPTED'), confidence: 'DATED' };
  const accepted = relevant.filter(report => report.validation_status === 'ACCEPTED');
  if (allowUndated && accepted.length === 1) return { entry: accepted[0], skipped: false, confidence: 'UNDATED' };
  return { entry: null, skipped: relevant.some(report => report.validation_status !== 'ACCEPTED'), confidence: 'UNAVAILABLE' };
}
