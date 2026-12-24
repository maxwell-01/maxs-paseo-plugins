const PROVIDERS = ['claude', 'codex'];
const MAX_AGE_MS = 300_000;

function singleReport(reports, provider) {
  const matches = reports.filter(report => report.sourceId === provider);
  if (matches.length > 1) throw new Error(`Ambiguous ${provider} usage account`);
  return matches[0];
}

export async function readUsageReports(raw, now = Date.now) {
  const { reports } = await raw.listUsageReports({ forceRefresh: false });
  const selected = PROVIDERS.map(provider => singleReport(reports, provider)).filter(Boolean);
  // The daemon caches Claude for 15 minutes. Refresh an available meter only
  // when the guard would reject its age, and respect provider retry deferrals.
  const stale = selected.filter(entry =>
    entry.report.status === 'available' &&
    !entry.refreshDeferred &&
    now() - Date.parse(entry.fetchedAt) > MAX_AGE_MS);
  const refreshed = stale.length
    ? (await raw.listUsageReports({ forceRefresh: true, reportIds: stale.map(entry => entry.id) })).reports
    : [];
  const current = selected.map(entry => {
    if (!stale.includes(entry)) return entry;
    return refreshed.find(report => report.id === entry.id) ?? entry;
  });
  return {
    providers: current.map(entry => ({
      providerId: entry.sourceId,
      fetchedAt: entry.fetchedAt,
      status: entry.report.status,
      windows: entry.report.status === 'available' ? entry.report.windows : [],
    })),
  };
}
