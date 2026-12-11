/**
 * Whether a sweep run's report is final: the run has finished and none of
 * the removes it queued is still pending. `deleted` counts a remove only
 * once it lands, a few seconds after `finishedAt`, and the report doesn't
 * carry `pending`, so it is read from the run's own row (`runRows`: the
 * component's `sweepRuns` as `convex data --format jsonLines` lists them).
 * Returns the report once final, else `false` (also when the run's row
 * isn't in the listing).
 */
export function sweepSettled<R extends { runId: string; finishedAt?: number }>(
  report: R | null,
  runRows: string,
): R | false {
  if (report?.finishedAt === undefined) return false;
  for (const line of runRows.split("\n")) {
    if (line.trim() === "") continue;
    const row = JSON.parse(line) as { _id: string; pending?: number };
    if (row._id === report.runId)
      return (row.pending ?? 0) > 0 ? false : report;
  }
  return false;
}

/**
 * One poll of a sweep run: the component's `sweepRuns` listing
 * (`readRuns`), then its report (`readReport`), then `sweepSettled`. In
 * that order: a remove's `deleted` is counted before its `pending` drops,
 * so a report read after `pending` was seen at 0 counts every remove.
 */
export function readSweep<R extends { runId: string; finishedAt?: number }>(
  readReport: () => R | null,
  readRuns: () => string,
): R | false {
  const runs = readRuns();
  return sweepSettled(readReport(), runs);
}
